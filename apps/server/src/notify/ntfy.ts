// Minimal ntfy publisher: POST <ntfy_url>/<topic> with the message as the body and Title,
// Priority and Tags headers (https://docs.ntfy.sh/publish/). Nothing here logs: the caller
// records a short, redacted error on the outbox row.

export interface NtfyTarget {
  /** Server base URL, e.g. http://127.0.0.1:2586 (validated by the server config). */
  url: string;
  topic: string;
  /** DOGGODASH_NTFY_TOKEN, sent as `Authorization: Bearer`; null for an open server. */
  token: string | null;
}

export interface NtfyMessage {
  title: string;
  body: string;
  /** 1 (min) to 5 (urgent). */
  priority: number;
  tags: readonly string[];
}

export interface NtfyRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** A non-2xx answer from ntfy. */
export class NtfyHttpError extends Error {
  readonly status: number;

  constructor(status: number, detail: string | null) {
    super(detail ? `ntfy answered HTTP ${status}: ${detail}` : `ntfy answered HTTP ${status}`);
    this.name = "NtfyHttpError";
    this.status = status;
  }
}

/**
 * Header values must be ISO-8859-1 for fetch. Plain ASCII goes as is; anything else (a camera
 * named "Gärten") as an RFC 2047 encoded word, which ntfy decodes.
 */
export function encodeHeaderValue(value: string): string {
  const flat = value.replace(/[\r\n\t]+/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(flat)) return flat;
  return `=?UTF-8?B?${Buffer.from(flat, "utf8").toString("base64")}?=`;
}

export function clampPriority(priority: number): number {
  if (!Number.isFinite(priority)) return 3;
  return Math.min(5, Math.max(1, Math.round(priority)));
}

export function buildNtfyRequest(target: NtfyTarget, message: NtfyMessage): NtfyRequest {
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    Title: encodeHeaderValue(message.title),
    Priority: String(clampPriority(message.priority)),
  };
  const tags = message.tags.map((t) => t.replace(/[^A-Za-z0-9_+-]/g, "")).filter(Boolean);
  if (tags.length > 0) headers["Tags"] = tags.join(",");
  if (target.token) headers["Authorization"] = `Bearer ${target.token}`;
  return {
    url: `${target.url.replace(/\/+$/, "")}/${encodeURIComponent(target.topic)}`,
    headers,
    body: message.body,
  };
}

/** Publish one message; resolves on 2xx, throws NtfyHttpError or the fetch error otherwise. */
export async function publishNtfy(
  fetchImpl: FetchLike,
  request: NtfyRequest,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetchImpl(request.url, {
    method: "POST",
    headers: request.headers,
    body: request.body,
    signal,
    redirect: "error",
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new NtfyHttpError(res.status, ntfyErrorDetail(text));
}

/** ntfy errors are JSON like {"code":40101,"http":401,"error":"unauthorized"}. */
function ntfyErrorDetail(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      const error = (parsed as { error: unknown }).error;
      if (typeof error === "string") return error.slice(0, 120);
    }
  } catch {
    // not JSON
  }
  return null;
}

/**
 * A short reason for the outbox row: never the URL, headers or token. Fetch failures carry the
 * socket error code in `cause` (ECONNREFUSED, ENOTFOUND...).
 */
export function describeSendError(err: unknown): string {
  if (err instanceof NtfyHttpError) return err.message;
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError")
      return "ntfy did not answer in time";
    const cause = (err as { cause?: unknown }).cause;
    const code =
      cause && typeof cause === "object" && "code" in cause
        ? (cause as { code: unknown }).code
        : null;
    if (typeof code === "string" && /^[A-Z0-9_]+$/.test(code)) return `ntfy unreachable (${code})`;
    return "ntfy unreachable";
  }
  return "ntfy unreachable";
}

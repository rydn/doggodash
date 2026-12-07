// The only code that talks to Google (docs/summaries-design.md 8.3, 8.4). Every URL is built from
// one constant origin (no configurable base URL, no proxy; tests inject a fetch), the model id is
// validated before it enters the path, redirects are refused, TLS is Node's default, the key
// travels only in the x-goog-api-key header, and bodies over MAX_BODY_BYTES are refused before
// anything is sent. Nothing here logs; callers get the status, the parsed JSON and Retry-After.
import { geminiModelSchema } from "@doggodash/shared";
import type { FetchLike } from "../client.js";

export const GEMINI_ORIGIN = "https://generativelanguage.googleapis.com";
/** Our requests are a few hundred KB; Google's inline limit is 20 MB. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Longest answer body read (a caption answer is a few KB). */
const MAX_RESPONSE_BYTES = 1024 * 1024;

export class GeminiRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiRequestError";
  }
}

/** POST URL of generateContent for a validated model id. */
export function generateContentUrl(model: string): string {
  if (!geminiModelSchema.safeParse(model).success) {
    throw new GeminiRequestError("invalid Gemini model id");
  }
  return `${GEMINI_ORIGIN}/v1beta/models/${model}:generateContent`;
}

export interface GeminiHttpResponse {
  status: number;
  /** Parsed JSON body, or null (not JSON, too long, or not read). */
  json: unknown;
  /** Retry-After (seconds or a date) or google.rpc.RetryInfo, in ms; null when absent. */
  retryAfterMs: number | null;
}

/** Retry-After header: delta seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null || value.trim() === "") return null;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - nowMs) : null;
}

/** google.rpc.RetryInfo.retryDelay ("12s", "1.5s") in an error body. */
export function retryInfoMs(json: unknown): number | null {
  const details = (json as { error?: { details?: unknown } })?.error?.details;
  if (!Array.isArray(details)) return null;
  for (const d of details) {
    const delay = (d as { retryDelay?: unknown })?.retryDelay;
    if (typeof delay === "string") {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(delay);
      if (m) return Number(m[1]) * 1000;
    }
  }
  return null;
}

async function readJson(res: Response): Promise<unknown> {
  const len = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > MAX_RESPONSE_BYTES) {
    await res.body?.cancel();
    return null;
  }
  try {
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * One POST of generateContent. Throws GeminiRequestError before sending for a bad model id or an
 * oversized body; network errors, timeouts and aborts propagate from fetch.
 */
export async function postGenerateContent(
  fetchFn: FetchLike,
  args: { model: string; key: string; body: string; signal: AbortSignal; nowMs: number },
): Promise<GeminiHttpResponse> {
  const url = generateContentUrl(args.model);
  if (Buffer.byteLength(args.body) > MAX_BODY_BYTES) {
    throw new GeminiRequestError("the Gemini request is too large");
  }
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "x-goog-api-key": args.key, "content-type": "application/json" },
    body: args.body,
    signal: args.signal,
    redirect: "error",
  });
  const json = await readJson(res);
  return {
    status: res.status,
    json,
    retryAfterMs: parseRetryAfter(res.headers.get("retry-after"), args.nowMs) ?? retryInfoMs(json),
  };
}

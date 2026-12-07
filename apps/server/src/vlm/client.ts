// HTTP client of the local llama-server. It refuses any base URL whose host is not 127.0.0.1:
// frames never leave the machine. The key is per start and travels only in the Authorization
// header (never in a URL or a log line).

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class VlmBusyError extends Error {
  constructor() {
    super("the VLM server is busy or still loading");
    this.name = "VlmBusyError";
  }
}

export class VlmHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`the VLM server answered HTTP ${status}`);
    this.name = "VlmHttpError";
    this.status = status;
  }
}

/** http://127.0.0.1:<port>; throws for anything else (another host, https, a path, userinfo). */
export function loopbackBaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("the VLM base URL is not a URL");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.port === ""
  ) {
    throw new Error("the VLM base URL must be http://127.0.0.1:<port>");
  }
  return `http://127.0.0.1:${parsed.port}`;
}

export class LlamaClient {
  readonly baseUrl: string;
  readonly #key: string;
  readonly #fetch: FetchLike;

  constructor(baseUrl: string, key: string, fetchFn: FetchLike = fetch) {
    this.baseUrl = loopbackBaseUrl(baseUrl);
    this.#key = key;
    this.#fetch = fetchFn;
  }

  /** True once the model is loaded (llama-server answers 503 while loading). */
  async health(signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await this.#fetch(`${this.baseUrl}/health`, {
        headers: { authorization: `Bearer ${this.#key}` },
        signal: signal ?? AbortSignal.timeout(3000),
      });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  /** POST /v1/chat/completions; 503 is VlmBusyError, other non-2xx VlmHttpError. */
  async chat(body: unknown, signal: AbortSignal): Promise<unknown> {
    const res = await this.#fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.#key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
      redirect: "error",
    });
    if (res.status === 503) {
      await res.body?.cancel();
      throw new VlmBusyError();
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new VlmHttpError(res.status);
    }
    return res.json();
  }
}

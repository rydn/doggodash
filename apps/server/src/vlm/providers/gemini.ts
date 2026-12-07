// Google Gemini as a caption provider (docs/summaries-design.md 8.3, 8.4). Opt-in only: the queue
// calls it only when the settings name it (after the privacy notice), the host allows it
// (vlm.gemini.allow) and the key file is there. Each call is one generateContent POST through
// gemini-http.ts with up to 2 in-call retries on transient errors; after that the job goes back
// to the queue and the provider backs off (5 min, doubling to 60 min). A refused key or billing
// (401, 402, 403) pauses it as auth_failed with one notification until a passing test or a
// provider change. Every call writes one egress audit row (ids, counts, bytes, tokens only), and
// those rows give the rolling 24 h count the daily cap is checked against. The cap counts HTTP
// requests (retries included), and each request reserves its slot in memory before it is sent and
// keeps it until its row is written, so captions and digest prose running at once never pass it.
import type { Db } from "@doggodash/db";
import type { GeminiSettings, VlmTestResult } from "@doggodash/shared";
import type { Logger } from "../../log.js";
import type { FetchLike } from "../client.js";
import {
  EGRESS_ACTIONS,
  type EgressOutcome,
  type EgressUsage,
  egressUsageSince,
  writeEgressAudit,
} from "../egress.js";
import {
  type Answer,
  geminiProseRequest,
  geminiRequest,
  parseAnswerText,
  parseProseText,
} from "../prompt.js";
import type { VlmConfig } from "../server.js";
import {
  ProviderAnswerError,
  ProviderAuthError,
  ProviderBlockedError,
  ProviderBusyError,
  ProviderRejectedError,
  ProviderUnavailableError,
} from "./errors.js";
import {
  GeminiRequestError,
  generateContentUrl,
  MAX_BODY_BYTES,
  postGenerateContent,
} from "./gemini-http.js";
import { TEST_JPEG } from "./local.js";
import type {
  CaptionJobRef,
  CaptionProvider,
  CaptionRequest,
  ProseAnswer,
  ProviderAnswer,
  ProviderState,
  ProviderUsage,
} from "./types.js";

/** In-call retries after the first attempt (transient errors only). */
export const GEMINI_MAX_RETRIES = 2;
export const RETRY_BASE_MS = 2000;
/** Retry-After / RetryInfo is honoured up to this long. */
export const RETRY_MAX_WAIT_MS = 30_000;
export const BACKOFF_INITIAL_MS = 5 * 60_000;
export const BACKOFF_MAX_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const DAILY_CAP_REASON = "the daily Gemini call limit is reached";

/** Network error, 408, 429 and these 5xx are worth another try. */
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504]);
/** Bad, leaked or blocked key, project denied (401, 403) or billing (402). */
const AUTH = new Set([401, 402, 403]);
/** finishReason values that mean the content was blocked. */
const BLOCKED_FINISH = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "SPII",
  "BLOCKLIST",
  "OTHER",
  "RECITATION",
  "IMAGE_SAFETY",
]);

/** What the key file holds, as the provider needs it (SecretFile in secrets.ts). */
export interface GeminiKeySource {
  read(): { kind: "missing" | "bad_mode" | "unreadable" } | { kind: "ok"; value: string };
}

export interface GeminiProviderOptions {
  cfg: VlmConfig["gemini"];
  settings: () => GeminiSettings;
  key: GeminiKeySource;
  db: Db;
  log: Logger;
  now: () => number;
  fetch?: FetchLike;
  /** Abortable wait between retries (tests make it instant). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Per HTTP call; defaults to vlm.gemini.timeout_s. */
  timeoutMs?: number;
  /** Called once when the key is refused (the queue sends the vlm_failed notification). */
  onAuthFailed?: () => void;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type Extracted =
  | { kind: "ok"; text: string }
  | { kind: "blocked" }
  | { kind: "truncated" }
  | { kind: "empty" };

/** The first candidate's answer text (parts without thought: true, joined). */
export function candidateText(json: unknown): Extracted {
  const body = json as {
    promptFeedback?: { blockReason?: unknown };
    candidates?: {
      finishReason?: unknown;
      content?: { parts?: { text?: unknown; thought?: unknown }[] };
    }[];
  } | null;
  if (body?.promptFeedback?.blockReason) return { kind: "blocked" };
  const candidate = body?.candidates?.[0];
  if (!candidate) return { kind: "empty" };
  const finish = candidate.finishReason;
  if (typeof finish === "string" && BLOCKED_FINISH.has(finish)) return { kind: "blocked" };
  if (finish === "MAX_TOKENS") return { kind: "truncated" };
  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  const text = parts
    .filter((p) => p?.thought !== true && typeof p?.text === "string")
    .map((p) => p.text as string)
    .join("");
  return text.trim() === "" ? { kind: "empty" } : { kind: "ok", text };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function usageOf(json: unknown): ProviderUsage | null {
  const u = (json as { usageMetadata?: Record<string, unknown> } | null)?.usageMetadata;
  if (!u || typeof u !== "object") return null;
  return {
    inputTokens: count(u["promptTokenCount"]),
    outputTokens: count(u["candidatesTokenCount"]) + count(u["thoughtsTokenCount"]),
  };
}

function modelVersionOf(json: unknown): string | null {
  const v = (json as { modelVersion?: unknown } | null)?.modelVersion;
  return typeof v === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(v) ? v : null;
}

interface CallResult {
  json: unknown;
  usage: ProviderUsage | null;
  modelVersion: string | null;
  latencyMs: number;
  bytesSent: number;
  httpStatus: number;
}

interface CallOptions {
  /** Audit action; null: no egress row (the test route writes its own). */
  action: (typeof EGRESS_ACTIONS)[keyof typeof EGRESS_ACTIONS] | null;
  job: CaptionJobRef | null;
  frames: number;
  retries: number;
  /** Transient failures put the provider in backoff (not for the connection test). */
  backoff: boolean;
  /** The connection test only: ignore the daily cap and backoff (auth is cleared by it). */
  test: boolean;
  /**
   * Checks a 2xx answer before the audit row is written, so a blocked or unusable answer is
   * recorded as such (throws ProviderBlockedError / ProviderAnswerError).
   */
  check: (json: unknown) => void;
}

/** Transient failure after the retries: the job goes back to the queue. */
export class GeminiTransientError extends ProviderBusyError {
  readonly httpStatus: number | null;
  readonly timedOut: boolean;
  constructor(httpStatus: number | null, timedOut: boolean) {
    super("Gemini is unavailable; trying again later");
    this.name = "GeminiTransientError";
    this.httpStatus = httpStatus;
    this.timedOut = timedOut;
  }
}

export class GeminiProvider implements CaptionProvider {
  readonly id = "gemini" as const;
  readonly #o: GeminiProviderOptions;
  readonly #fetch: FetchLike;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #random: () => number;
  #authFailed = false;
  #backoffMs = 0;
  #backoffUntilMs: number | null = null;
  #lastOk = false;
  /** Requests sent (or about to be) whose egress row is not written yet. */
  #reserved = 0;

  constructor(o: GeminiProviderOptions) {
    this.#o = o;
    this.#fetch = o.fetch ?? fetch;
    this.#sleep = o.sleep ?? abortableSleep;
    this.#random = o.random ?? Math.random;
  }

  /** While backing off after transient errors; null otherwise. */
  backoffUntilMs(): number | null {
    const until = this.#backoffUntilMs;
    return until !== null && until > this.#o.now() ? until : null;
  }

  keySet(): boolean {
    return this.#o.key.read().kind === "ok";
  }

  usage24h(): EgressUsage {
    return egressUsageSince(this.#o.db, this.#o.now() - DAY_MS);
  }

  /** Every request the daily cap still allows is taken (sent, or reserved by a call in flight). */
  #atDailyCap(): boolean {
    return this.usage24h().calls + this.#reserved >= this.#o.settings().maxCallsPerDay;
  }

  /** Why nothing may be sent now, or null. Checked before every call. */
  #blocker(test = false): ProviderState | null {
    if (!this.#o.cfg.allow) {
      return {
        state: "cloud_disabled",
        reason: "Gemini is turned off on this host (vlm.gemini.allow)",
      };
    }
    if (this.#authFailed && !test) {
      return { state: "auth_failed", reason: "Gemini refused the API key or billing" };
    }
    const key = this.#o.key.read();
    if (key.kind === "missing") return { state: "no_key", reason: "no Gemini API key set" };
    if (key.kind === "bad_mode") {
      return { state: "no_key", reason: "the Gemini key file must be mode 0600" };
    }
    if (key.kind === "unreadable") {
      return { state: "no_key", reason: "the Gemini key file could not be read" };
    }
    if (test) return null;
    if (this.backoffUntilMs() !== null) {
      return { state: "backoff", reason: "waiting after errors from Gemini" };
    }
    if (this.#atDailyCap()) {
      return { state: "daily_cap", reason: DAILY_CAP_REASON };
    }
    return null;
  }

  state(): ProviderState {
    return this.#blocker() ?? { state: this.#lastOk ? "ready" : "idle", reason: null };
  }

  model(): { name: string; sha256: null } {
    return { name: this.#o.settings().model, sha256: null };
  }

  async check(): Promise<boolean> {
    return this.#blocker() === null;
  }

  async prepare(): Promise<"ready" | "unavailable"> {
    return this.#blocker() === null ? "ready" : "unavailable";
  }

  #enterBackoff(): void {
    this.#backoffMs =
      this.#backoffMs === 0 ? BACKOFF_INITIAL_MS : Math.min(BACKOFF_MAX_MS, this.#backoffMs * 2);
    this.#backoffUntilMs = this.#o.now() + this.#backoffMs;
    this.#lastOk = false;
    this.#o.log.warn({ backoffMs: this.#backoffMs }, "Gemini unavailable; backing off");
  }

  #authFailure(): void {
    this.#lastOk = false;
    if (this.#authFailed) return;
    this.#authFailed = true;
    this.#o.log.warn("Gemini refused the API key or billing; captions paused");
    this.#o.onAuthFailed?.();
  }

  #succeeded(): void {
    this.#lastOk = true;
    this.#backoffMs = 0;
    this.#backoffUntilMs = null;
  }

  #retryDelay(attempt: number, retryAfterMs: number | null): number {
    const base = RETRY_BASE_MS * 2 ** attempt + Math.floor(this.#random() * 1000);
    return Math.min(RETRY_MAX_WAIT_MS, Math.max(base, retryAfterMs ?? 0));
  }

  /**
   * One logical call: the blockers are checked right before it (daily cap, key, auth), then up
   * to `retries` more attempts on transient errors. Throws the errors.ts errors; writes one
   * egress row when anything was sent.
   */
  async #call(payload: unknown, signal: AbortSignal, opts: CallOptions): Promise<CallResult> {
    const blocker = this.#blocker(opts.test);
    const keyRead = this.#o.key.read();
    if (blocker !== null || keyRead.kind !== "ok") {
      throw new ProviderUnavailableError(blocker?.reason ?? "no Gemini API key set");
    }
    const key = keyRead.value;
    const model = this.#o.settings().model;
    try {
      generateContentUrl(model);
    } catch {
      throw new ProviderRejectedError(null);
    }
    const body = JSON.stringify(payload);
    const bytes = Buffer.byteLength(body);
    if (bytes > MAX_BODY_BYTES) throw new ProviderRejectedError(null);
    const timeoutMs = this.#o.timeoutMs ?? this.#o.cfg.timeout_s * 1000;
    const started = Date.now();
    let attempts = 0;
    /** Slots this call holds against the daily cap (the connection test takes none). */
    let reserved = 0;
    let httpStatus: number | null = null;
    let outcome: EgressOutcome = "transient";
    let json: unknown = null;
    try {
      for (let i = 0; ; i++) {
        if (!opts.test) {
          // Checked and reserved with no await in between: a concurrent call sees this slot.
          if (this.#atDailyCap()) throw new ProviderUnavailableError(DAILY_CAP_REASON);
          this.#reserved += 1;
          reserved += 1;
        }
        attempts += 1;
        const callSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        let retryAfterMs: number | null = null;
        let timedOut = false;
        try {
          const res = await postGenerateContent(this.#fetch, {
            model,
            key,
            body,
            signal: callSignal,
            nowMs: this.#o.now(),
          });
          httpStatus = res.status;
          json = res.json;
          retryAfterMs = res.retryAfterMs;
        } catch (err) {
          if (err instanceof GeminiRequestError) {
            outcome = "rejected";
            throw new ProviderRejectedError(null);
          }
          if (signal.aborted) {
            outcome = "aborted";
            throw err;
          }
          timedOut = callSignal.aborted;
          httpStatus = null;
        }
        if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) break;
        if (httpStatus !== null && AUTH.has(httpStatus)) {
          outcome = "auth_failed";
          this.#authFailure();
          throw new ProviderAuthError(httpStatus);
        }
        if (httpStatus !== null && !TRANSIENT.has(httpStatus) && httpStatus < 500) {
          outcome = "rejected";
          throw new ProviderRejectedError(httpStatus);
        }
        outcome = timedOut ? "timeout" : "transient";
        if (i >= opts.retries) {
          if (opts.backoff) this.#enterBackoff();
          throw new GeminiTransientError(httpStatus, timedOut);
        }
        try {
          await this.#sleep(this.#retryDelay(i, retryAfterMs), signal);
        } catch (err) {
          outcome = "aborted";
          throw err;
        }
      }
      try {
        opts.check(json);
      } catch (err) {
        outcome = err instanceof ProviderBlockedError ? "blocked" : "bad_answer";
        throw err;
      }
      outcome = "ok";
      return {
        json,
        usage: usageOf(json),
        modelVersion: modelVersionOf(json),
        latencyMs: Math.max(0, Date.now() - started),
        bytesSent: bytes * attempts,
        httpStatus: httpStatus ?? 200,
      };
    } finally {
      if (opts.action !== null && attempts > 0) {
        const usage = usageOf(json);
        writeEgressAudit(this.#o.db, this.#o.now(), opts.action, {
          provider: "gemini",
          model,
          modelVersion: modelVersionOf(json),
          jobId: opts.job?.jobId ?? null,
          subjectKind: opts.job?.subjectKind ?? null,
          subjectId: opts.job?.subjectId ?? null,
          frames: opts.frames,
          attempts,
          bytesSent: bytes * attempts,
          httpStatus,
          outcome,
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
          latencyMs: Math.max(0, Date.now() - started),
        });
      }
      // The row now counts these requests: the reservation goes (same tick as the write).
      this.#reserved -= reserved;
    }
  }

  /** The answer text of a 2xx body (blocked / empty / truncated throw). */
  #answerText(json: unknown): string {
    const extracted = candidateText(json);
    if (extracted.kind === "blocked") throw new ProviderBlockedError();
    if (extracted.kind !== "ok") throw new ProviderAnswerError();
    return extracted.text;
  }

  async caption(req: CaptionRequest): Promise<ProviderAnswer> {
    const settings = this.#o.settings();
    let answer: Answer | null = null;
    const result = await this.#call(
      geminiRequest(req.kind, req.frames, settings.mediaResolution),
      req.signal,
      {
        action: EGRESS_ACTIONS.caption,
        job: req.job,
        frames: req.frames.length,
        retries: GEMINI_MAX_RETRIES,
        backoff: true,
        test: false,
        check: (json) => {
          answer = parseAnswerText(this.#answerText(json));
          if (answer === null) throw new ProviderAnswerError();
        },
      },
    );
    this.#succeeded();
    return {
      answer: answer as unknown as Answer,
      model: settings.model,
      modelSha256: null,
      latencyMs: result.latencyMs,
      usage: result.usage,
      bytesSent: result.bytesSent,
    };
  }

  async prose(input: string, signal: AbortSignal): Promise<ProseAnswer> {
    let text: string | null = null;
    const result = await this.#call(geminiProseRequest(input), signal, {
      action: EGRESS_ACTIONS.prose,
      job: null,
      frames: 0,
      retries: GEMINI_MAX_RETRIES,
      backoff: true,
      test: false,
      check: (json) => {
        text = parseProseText(this.#answerText(json));
        if (text === null) throw new ProviderAnswerError();
      },
    });
    this.#succeeded();
    return {
      text: text as unknown as string,
      model: this.#o.settings().model,
      usage: result.usage,
      bytesSent: result.bytesSent,
    };
  }

  /**
   * One call with the synthetic grey image, no retries, no backoff, not counted against the cap
   * (the route limits tests to 10 an hour). A pass clears auth_failed; a refused key sets it.
   */
  async test(signal: AbortSignal): Promise<VlmTestResult> {
    const model = this.#o.settings().model;
    const result = (reason: VlmTestResult["reason"], latencyMs: number | null): VlmTestResult => ({
      ok: reason === "ok",
      provider: "gemini",
      model,
      latencyMs,
      reason,
    });
    if (!this.#o.cfg.allow) return result("cloud_disabled", null);
    if (this.#o.key.read().kind !== "ok") return result("no_key", null);
    let answered = false;
    try {
      const res = await this.#call(geminiRequest("track", [TEST_JPEG], "low"), signal, {
        action: null,
        job: null,
        frames: 1,
        retries: 0,
        backoff: false,
        test: true,
        check: (json) => {
          answered = candidateText(json).kind === "ok";
        },
      });
      if (!answered) return result("bad_answer", res.latencyMs);
      this.#authFailed = false;
      this.#lastOk = true;
      return result("ok", res.latencyMs);
    } catch (err) {
      if (err instanceof ProviderAuthError) return result("auth_failed", null);
      if (err instanceof GeminiTransientError) {
        if (err.timedOut) return result("timeout", null);
        return result(err.httpStatus === 429 ? "rate_limited" : "unavailable", null);
      }
      if (signal.aborted) return result("timeout", null);
      return result("unavailable", null);
    }
  }

  reset(): void {
    this.#authFailed = false;
    this.#backoffMs = 0;
    this.#backoffUntilMs = null;
  }

  async stop(): Promise<void> {
    // Nothing runs between calls.
  }
}

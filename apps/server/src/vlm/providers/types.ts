// The caption provider interface (docs/summaries-design.md 8.2). vlm/index.ts keeps the queue
// (one job at a time, vlm_jobs, retries, footage wait, frames, prune) and hands the frames of one
// job to the provider the settings name. No code path moves a job from one provider to another.
import type {
  CaptionProvider as ProviderId,
  VlmState,
  VlmSubjectKind,
  VlmTestResult,
} from "@doggodash/shared";
import type { Answer } from "../prompt.js";

export type { ProviderId };

/** Which job a cloud call belongs to (ids only: written to its audit row). */
export interface CaptionJobRef {
  jobId: number;
  subjectKind: VlmSubjectKind;
  subjectId: number;
}

export interface CaptionRequest {
  kind: VlmSubjectKind;
  /** 4-6 JPEGs (cropped around the dog unless the caller allowed whole frames). */
  frames: readonly Buffer[];
  signal: AbortSignal;
  job: CaptionJobRef;
}

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ProviderAnswer {
  /** prompt.ts parse result (text, behaviours, dogsVisible). */
  answer: Answer;
  /** Stored in captions.model. */
  model: string;
  /** local: the GGUF hash; gemini: null. */
  modelSha256: string | null;
  latencyMs: number;
  /** Gemini usageMetadata; null for local. */
  usage: ProviderUsage | null;
  /** Request body bytes (0 for local: loopback). */
  bytesSent: number;
}

export interface ProseAnswer {
  text: string;
  model: string;
  usage: ProviderUsage | null;
  bytesSent: number;
}

export interface ProviderState {
  state: VlmState;
  /** Fixed text (never a path, port, key or response body). */
  reason: string | null;
}

export interface CaptionProvider {
  readonly id: ProviderId;
  /** off is never returned here (the queue decides that from the settings). */
  state(): ProviderState;
  /** The model for status: name and (local only) sha256; null when none is configured. */
  model(): { name: string; sha256: string | null } | null;
  /** A cheap check before the queue is worked: false leaves every job queued. */
  check(): Promise<boolean>;
  /** ready: run now; busy: defer (attempts restored); unavailable: leave queued, no attempt used. */
  prepare(signal: AbortSignal): Promise<"ready" | "busy" | "unavailable">;
  caption(req: CaptionRequest): Promise<ProviderAnswer>;
  /**
   * Text-only completion for digest prose (8.6): `input` is the whole prompt (placeholder text,
   * never names); the answer is JSON {prose}. Throws the errors.ts errors.
   */
  prose(input: string, signal: AbortSignal): Promise<ProseAnswer>;
  /** Connection test with a synthetic 64x64 grey JPEG (never footage). */
  test(signal: AbortSignal): Promise<VlmTestResult>;
  /** A settings change or a provider switch: clear failed / auth_failed / backoff. */
  reset(): void;
  stop(): Promise<void>;
}

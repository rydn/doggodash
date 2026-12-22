// Auto captions (phase 6, docs/phase6-design.md section 4; providers: docs/summaries-design.md
// section 8). The provider is the local VLM (llama.cpp's llama-server supervised by Node on
// 127.0.0.1 only, started lazily and stopped when idle), Google Gemini (opt-in, key in a secrets
// file) or off. Off by default. The web app never talks to a provider, only to these routes.
// Browser safe: zod only.
import { z } from "zod";
import { CAPTION_PROVIDERS, captionProviderSchema } from "./captions.js";
import { countSchema, defineRoutes, msSchema } from "./common.js";

/**
 * off: captions are off (enabled false or provider off); no_model: model or server binary missing
 * (or wrong sha256); idle: enabled, process stopped; starting / ready: process up (or Gemini
 * reachable); backoff: restarting or waiting after a failure; failed: 3 consecutive failed starts
 * (one vlm_failed notification); no_key: Gemini without a key file; auth_failed: Gemini refused
 * the key or billing (queue paused); daily_cap: gemini.maxCallsPerDay reached; cloud_disabled:
 * the host config forbids Gemini (vlm.gemini.allow false).
 */
export const VLM_STATES = [
  "off",
  "no_model",
  "idle",
  "starting",
  "ready",
  "backoff",
  "failed",
  "no_key",
  "auth_failed",
  "daily_cap",
  "cloud_disabled",
] as const;

export const vlmStateSchema = z.enum(VLM_STATES);

/** Who captions: the local VLM, Google Gemini or nobody. */
export const VLM_PROVIDERS = ["local", "gemini", "off"] as const;
export const vlmProviderSchema = z.enum(VLM_PROVIDERS);

/** The stable default Gemini model (docs/summaries-design.md 8.3). */
export const GEMINI_DEFAULT_MODEL = "gemini-3.5-flash-lite";
/** A Gemini model id; validated before it enters the request path. */
export const geminiModelSchema = z
  .string()
  .regex(
    /^gemini-[a-z0-9][a-z0-9.-]{0,62}$/,
    "must be a Gemini model id such as gemini-3.5-flash-lite",
  );
/** Gemini image detail: low (64 tokens per image) or medium (256). */
export const GEMINI_MEDIA_RESOLUTIONS = ["low", "medium"] as const;
export const geminiMediaResolutionSchema = z.enum(GEMINI_MEDIA_RESOLUTIONS);
export const GEMINI_MAX_CALLS_PER_DAY_DEFAULT = 200;
export const GEMINI_MAX_CALLS_PER_DAY_MAX = 2000;

/** The Gemini block of the VLM settings (acknowledgedMs is stamped by the server only). */
export const geminiSettingsSchema = z.object({
  model: geminiModelSchema,
  /** Rolling 24 h cap of Gemini calls (captions and digest prose). */
  maxCallsPerDay: z.number().int().min(1).max(GEMINI_MAX_CALLS_PER_DAY_MAX),
  mediaResolution: geminiMediaResolutionSchema,
  /** Send whole frames for barks without a dog box (they may show people or the street). */
  sendWholeFrames: z.boolean(),
  /** When an admin accepted the Gemini privacy notice; null: never (gemini is refused). */
  acknowledgedMs: msSchema.nullable(),
});

export function defaultGeminiSettings(): GeminiSettings {
  return {
    model: GEMINI_DEFAULT_MODEL,
    maxCallsPerDay: GEMINI_MAX_CALLS_PER_DAY_DEFAULT,
    mediaResolution: "medium",
    sendWholeFrames: false,
    acknowledgedMs: null,
  };
}

/** Runtime settings (Settings.vlm, also GET/PATCH /api/vlm/settings). */
export const vlmSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Dog tracks shorter than this are not captioned. */
  minEventSeconds: z.number().int().min(1).max(600),
  /** Hourly cap of jobs started. */
  maxJobsPerHour: z.number().int().min(1).max(120),
  /** The server stops after this long with an empty queue. */
  idleStopMinutes: z.number().int().min(1).max(240),
  captionTracks: z.boolean(),
  captionBarks: z.boolean(),
  /** Behaviour scores at or above this become weak labels for the behaviour export. */
  weakLabelMinScore: z.number().min(0.5).max(1),
  /**
   * Who captions. Stored settings from before providers have none: the server fills it with the
   * platform default (withVlmProvider) before parsing.
   */
  provider: vlmProviderSchema,
  /** Rewrite the daily digest as prose with the active provider (text only). */
  digestProse: z.boolean().default(false),
  gemini: geminiSettingsSchema.prefault(defaultGeminiSettings),
});

export const vlmSettingsPatchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    minEventSeconds: vlmSettingsSchema.shape.minEventSeconds.optional(),
    maxJobsPerHour: vlmSettingsSchema.shape.maxJobsPerHour.optional(),
    idleStopMinutes: vlmSettingsSchema.shape.idleStopMinutes.optional(),
    captionTracks: z.boolean().optional(),
    captionBarks: z.boolean().optional(),
    weakLabelMinScore: vlmSettingsSchema.shape.weakLabelMinScore.optional(),
    provider: vlmProviderSchema.optional(),
    digestProse: z.boolean().optional(),
    /**
     * Sent with provider "gemini" after the privacy notice; the server stamps
     * gemini.acknowledgedMs. Choosing gemini without a stamp is refused (409
     * gemini_not_acknowledged).
     */
    geminiAcknowledge: z.literal(true).optional(),
    gemini: z
      .strictObject({
        model: geminiModelSchema,
        maxCallsPerDay: geminiSettingsSchema.shape.maxCallsPerDay,
        mediaResolution: geminiMediaResolutionSchema,
        sendWholeFrames: z.boolean(),
      })
      .partial()
      .optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one VLM setting");

export type VlmProvider = z.infer<typeof vlmProviderSchema>;
export type GeminiMediaResolution = z.infer<typeof geminiMediaResolutionSchema>;
export type GeminiSettings = z.infer<typeof geminiSettingsSchema>;
export type VlmSettings = z.infer<typeof vlmSettingsSchema>;
export type VlmSettingsPatch = z.infer<typeof vlmSettingsPatchSchema>;

/** Where this host can run the local VLM (macOS arm64, Linux x64); picks the default provider. */
export interface VlmPlatform {
  localSupported: boolean;
}

/** The provider a fresh install (or stored settings without one) gets: never gemini. */
export function defaultVlmProvider({ localSupported }: VlmPlatform): VlmProvider {
  return localSupported ? "local" : "off";
}

/**
 * Built-in VLM settings (a fresh object each call): captions off (enabled false); the provider is
 * local where the local VLM is supported, off elsewhere. Without an argument (schema defaults,
 * tests) the platform counts as unsupported.
 */
export function defaultVlmSettings(platform: VlmPlatform = { localSupported: false }): VlmSettings {
  return {
    enabled: false,
    minEventSeconds: 5,
    maxJobsPerHour: 20,
    idleStopMinutes: 10,
    captionTracks: true,
    captionBarks: true,
    weakLabelMinScore: 0.8,
    provider: defaultVlmProvider(platform),
    digestProse: false,
    gemini: defaultGeminiSettings(),
  };
}

/**
 * Stored VLM settings from before providers have no `provider`: fill it with the platform default
 * (never gemini) before parsing. Anything else is returned as is.
 */
export function withVlmProvider(stored: unknown, platform: VlmPlatform): unknown {
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return stored;
  if ("provider" in stored) return stored;
  return { ...stored, provider: defaultVlmProvider(platform) };
}

/** Captions run only when they are enabled and a provider is chosen. */
export function captionsOn(settings: Pick<VlmSettings, "enabled" | "provider">): boolean {
  return settings.enabled && settings.provider !== "off";
}

/**
 * Applies a patch: `gemini` merges one level deep, `geminiAcknowledge` is not a setting (the
 * server stamps gemini.acknowledgedMs when it sees it), everything else replaces.
 */
export function mergeVlmSettings(current: VlmSettings, patch: VlmSettingsPatch): VlmSettings {
  const next: VlmSettings = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || key === "geminiAcknowledge") continue;
    if (key === "gemini") {
      // A new object only when gemini changes, so callers can diff by reference.
      const gemini: Record<string, unknown> = { ...current.gemini };
      for (const [gKey, gValue] of Object.entries(value as object)) {
        if (gValue !== undefined) gemini[gKey] = gValue;
      }
      next.gemini = gemini as GeminiSettings;
      continue;
    }
    (next as Record<string, unknown>)[key] = value;
  }
  return next;
}

export const vlmStatusSchema = z.object({
  state: vlmStateSchema,
  /** Why the state is what it is (fixed text, never paths, ports or keys). */
  reason: z.string().nullable(),
  sinceMs: msSchema,
  /** The active provider (off when captions are off by provider). */
  provider: vlmProviderSchema,
  /** Whether this host can run the local VLM (macOS arm64, Linux x64); a hint for the picker. */
  localSupported: z.boolean(),
  /**
   * The active provider's model; null when none is configured. sha256 is the GGUF hash for local
   * and null for gemini.
   */
  model: z
    .object({
      name: z.string(),
      sha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable(),
    })
    .nullable(),
  /** Jobs queued now. */
  queued: countSchema,
  done24h: countSchema,
  failed24h: countSchema,
  skipped24h: countSchema,
  latencyP50Ms: z.number().min(0).nullable(),
  /** The server process's resident memory; null while it is not running. */
  rssBytes: countSchema.nullable(),
  lastJobMs: msSchema.nullable(),
  /** Gemini, whatever the active provider (calls and tokens summed from the audit rows). */
  gemini: z.object({
    /** false: the host config forbids Gemini (vlm.gemini.allow). */
    allowed: z.boolean(),
    /** Whether the key file exists; the key itself is never returned. */
    keySet: z.boolean(),
    calls24h: countSchema,
    /** gemini.maxCallsPerDay. */
    cap: countSchema,
    inputTokens24h: countSchema,
    outputTokens24h: countSchema,
    /** While Gemini is backing off after transient errors; null otherwise. */
    backoffUntilMs: msSchema.nullable(),
  }),
});

export type VlmState = z.infer<typeof vlmStateSchema>;
export type VlmStatus = z.infer<typeof vlmStatusSchema>;

/** Why a connection test passed or failed (fixed values, never a response body). */
export const VLM_TEST_REASONS = [
  "ok",
  "no_key",
  "auth_failed",
  "rate_limited",
  "unavailable",
  "bad_answer",
  "cloud_disabled",
  "no_model",
  "timeout",
] as const;

/** POST /api/vlm/test: test a provider (default: the active one) with a synthetic image. */
export const vlmTestBodySchema = z.strictObject({
  provider: z.enum(CAPTION_PROVIDERS).optional(),
});

export const vlmTestResultSchema = z.object({
  ok: z.boolean(),
  provider: captionProviderSchema,
  model: z.string(),
  /** null when no call was made (no key, no model, disabled). */
  latencyMs: countSchema.nullable(),
  reason: z.enum(VLM_TEST_REASONS),
});

export type VlmTestBody = z.infer<typeof vlmTestBodySchema>;
export type VlmTestResult = z.infer<typeof vlmTestResultSchema>;
export type VlmTestReason = (typeof VLM_TEST_REASONS)[number];

/** Longest Gemini API key accepted (Google keys are 39 characters today). */
export const GEMINI_KEY_MAX_LENGTH = 200;

/**
 * PUT /api/vlm/gemini-key: write-only. The server stores the key in the secrets file (0600) and
 * never returns, logs or audits it; GET /api/vlm/status reports gemini.keySet only. Printable
 * ASCII without spaces, so it cannot smuggle a newline into the file or a header.
 */
export const geminiKeyBodySchema = z.strictObject({
  key: z
    .string()
    .min(1)
    .max(GEMINI_KEY_MAX_LENGTH)
    .regex(/^[\x21-\x7e]+$/, "must be printable ASCII without spaces"),
});

export type GeminiKeyBody = z.infer<typeof geminiKeyBodySchema>;

/** The most a backfill queues in one call (the server's queue cap). */
export const VLM_BACKFILL_MAX = 300;

/**
 * Caption past events: closed dog tracks (at least minEventSeconds) and bark episodes that start
 * in [from, to) (ms) and have no job yet, newest first, at most `limit` and never past the queue
 * cap. They run under the usual hourly limit.
 */
export const vlmBackfillBodySchema = z
  .strictObject({
    from: msSchema,
    to: msSchema,
    limit: z.number().int().min(1).max(VLM_BACKFILL_MAX).default(50),
  })
  .refine((b) => b.from < b.to, { message: "from must be before to", path: ["to"] });

export const vlmBackfillResultSchema = z.object({
  /** Jobs added. */
  queued: countSchema,
  /** Matching events whose footage is gone (not queued: they could only be skipped). */
  noFootage: countSchema,
  /** Matching events left out by the limit or the queue cap. */
  remaining: countSchema,
  /** Jobs queued now (after the backfill). */
  queuedTotal: countSchema,
});

export type VlmBackfillBody = z.infer<typeof vlmBackfillBodySchema>;
export type VlmBackfillResult = z.infer<typeof vlmBackfillResultSchema>;

export const vlmRoutes = defineRoutes({
  status: { method: "GET", path: "/api/vlm/status", response: vlmStatusSchema },
  /** Admin only; audit row vlm.backfill (counts and range only). 409 while captions are off. */
  backfill: {
    method: "POST",
    path: "/api/vlm/backfill",
    body: vlmBackfillBodySchema,
    response: vlmBackfillResultSchema,
  },
  settings: { method: "GET", path: "/api/vlm/settings", response: vlmSettingsSchema },
  /**
   * Admin only; audit row vlm.update. 409 gemini_not_acknowledged when the result has provider
   * gemini and no acknowledgement.
   */
  patchSettings: {
    method: "PATCH",
    path: "/api/vlm/settings",
    body: vlmSettingsPatchSchema,
    response: vlmSettingsSchema,
  },
  /** Admin only; audited vlm.test; at most 10 per hour. Uses a synthetic image, never footage. */
  test: {
    method: "POST",
    path: "/api/vlm/test",
    body: vlmTestBodySchema,
    response: vlmTestResultSchema,
  },
  /**
   * Admin only; 204. Write-only: the key goes to the secrets file and is never returned; the
   * request body is excluded from logs and the audit row (vlm.gemini_key, no detail).
   */
  putGeminiKey: {
    method: "PUT",
    path: "/api/vlm/gemini-key",
    body: geminiKeyBodySchema,
    status: 204,
  },
  /** Admin only; 204 (also when no key was set). Audit row vlm.gemini_key_delete. */
  deleteGeminiKey: {
    method: "DELETE",
    path: "/api/vlm/gemini-key",
    status: 204,
  },
});

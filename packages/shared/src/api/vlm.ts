// The local VLM (phase 6, docs/phase6-design.md section 4): llama.cpp's llama-server supervised
// by Node on 127.0.0.1 only, started lazily and stopped when idle. Off by default. The web app
// never talks to it, only to these routes. Browser safe: zod only.
import { z } from "zod";
import { countSchema, defineRoutes, msSchema } from "./common.js";

/**
 * off: vlm.enabled is false; no_model: model or server binary missing (or wrong sha256);
 * idle: enabled, process stopped; starting / ready: process up; backoff: restarting after a
 * failure; failed: 3 consecutive failed starts (one vlm_failed notification).
 */
export const VLM_STATES = [
  "off",
  "no_model",
  "idle",
  "starting",
  "ready",
  "backoff",
  "failed",
] as const;

export const vlmStateSchema = z.enum(VLM_STATES);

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
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one VLM setting");

export type VlmSettings = z.infer<typeof vlmSettingsSchema>;
export type VlmSettingsPatch = z.infer<typeof vlmSettingsPatchSchema>;

/** Built-in VLM settings (a fresh object each call): off. */
export function defaultVlmSettings(): VlmSettings {
  return {
    enabled: false,
    minEventSeconds: 5,
    maxJobsPerHour: 20,
    idleStopMinutes: 10,
    captionTracks: true,
    captionBarks: true,
    weakLabelMinScore: 0.8,
  };
}

export function mergeVlmSettings(current: VlmSettings, patch: VlmSettingsPatch): VlmSettings {
  const next: VlmSettings = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) (next as Record<string, unknown>)[key] = value;
  }
  return next;
}

export const vlmStatusSchema = z.object({
  state: vlmStateSchema,
  /** Why the state is what it is (fixed text, never paths, ports or keys). */
  reason: z.string().nullable(),
  sinceMs: msSchema,
  /** The configured model; null when none is configured. */
  model: z.object({ name: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).nullable(),
  /** Jobs queued now. */
  queued: countSchema,
  done24h: countSchema,
  failed24h: countSchema,
  skipped24h: countSchema,
  latencyP50Ms: z.number().min(0).nullable(),
  /** The server process's resident memory; null while it is not running. */
  rssBytes: countSchema.nullable(),
  lastJobMs: msSchema.nullable(),
});

export type VlmState = z.infer<typeof vlmStateSchema>;
export type VlmStatus = z.infer<typeof vlmStatusSchema>;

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
  /** Admin only; audit row vlm.update. */
  patchSettings: {
    method: "PATCH",
    path: "/api/vlm/settings",
    body: vlmSettingsPatchSchema,
    response: vlmSettingsSchema,
  },
});

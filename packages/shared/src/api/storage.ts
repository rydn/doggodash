import { z } from "zod";
import { detectionClassSchema } from "./analytics.js";
import {
  cameraIdSchema,
  countSchema,
  daySchema,
  defineRoutes,
  fromText,
  msSchema,
} from "./common.js";

/** Which segments a camera keeps beyond continuousDays. */
export const RETENTION_MODES = ["all", "motion", "active_objects"] as const;
/** Tier of a segment by rank (index): higher is kept longer and deleted later by the guard. */
export const RETENTION_TIERS = ["quiet", "motion", "active", "dog", "pinned"] as const;
export const RETENTION_MAX_DAYS = 3650;
/** Classes whose moving tracks make a segment "active" by default. */
export const DEFAULT_ACTIVE_CLASSES = ["person", "dog", "cat"] as const;
/** Upper bounds (days) of the tiers report's age buckets; the last bucket is open. */
export const RETENTION_AGE_BUCKETS_DAYS = [1, 7, 30, 90, 365] as const;

export const retentionModeSchema = z.enum(RETENTION_MODES);
export const retentionTierSchema = z.enum(RETENTION_TIERS);

export const storageSchema = z.object({
  volume: z.object({
    path: z.string(),
    mounted: z.boolean(),
    /** null when the volume is missing. */
    totalBytes: countSchema.nullable(),
    freeBytes: countSchema.nullable(),
  }),
  /** The free-space guard deletes the oldest footage below this. */
  thresholdBytes: countSchema,
  retentionDays: z.number().int().min(1),
  cameras: z.array(
    z.object({
      cameraId: cameraIdSchema,
      bytes: countSchema,
      oldestMs: msSchema.nullable(),
      /** Mean of the last 7 complete UTC days. */
      gbPerDay7d: z.number().min(0),
    }),
  ),
  /** Days of footage the volume holds at the current rate; null until there is a rate. */
  projectedDaysLeft: z.number().min(0).nullable(),
  lastRetentionRun: z
    .object({
      atMs: msSchema,
      deletedSegments: countSchema,
      freedBytes: countSchema,
      /** The highest tier the free-space guard deleted from in that pass (phase 6). */
      guardTier: retentionTierSchema.nullish(),
    })
    .nullable(),
  /** Closed segments the retention summariser has not described yet (phase 6). */
  summariserBacklog: countSchema.nullish(),
});

export const storageDailyQuerySchema = z.object({
  days: fromText(z.number().int().min(1).max(366)).default(30),
});

export const storageDailyEntrySchema = z.object({
  day: daySchema,
  cameraId: cameraIdSchema,
  bytes: countSchema,
});

export const storageDailySchema = z.array(storageDailyEntrySchema);

// ---------------------------------------------------------------------------------------------
// Smarter retention (phase 6, docs/phase6-design.md section 1)

const retentionDays = z.number().int().min(1).max(RETENTION_MAX_DAYS);

/** Per camera (or the global default). mode "all" with modeDays = continuousDays is pre-phase-6. */
export const retentionProfileSchema = z
  .object({
    /** Every segment is kept at least this long. */
    continuousDays: retentionDays,
    mode: retentionModeSchema,
    /** Segments matching the mode are kept this long. */
    modeDays: retentionDays,
  })
  .refine((p) => p.modeDays >= p.continuousDays, {
    path: ["modeDays"],
    message: "modeDays must be at least continuousDays",
  });

export const retentionSettingsSchema = z.object({
  default: retentionProfileSchema,
  /** Per-camera profiles that replace the default. */
  cameras: z.record(cameraIdSchema, retentionProfileSchema),
  /** Classes whose moving tracks make a segment "active". */
  activeClasses: z
    .array(detectionClassSchema)
    .refine((v) => new Set(v).size === v.length, "must not repeat classes"),
});

/** default and activeClasses replace; cameras merges per camera (null removes an override). */
export const retentionSettingsPatchSchema = z
  .strictObject({
    default: retentionProfileSchema.optional(),
    cameras: z.record(cameraIdSchema, retentionProfileSchema.nullable()).optional(),
    activeClasses: retentionSettingsSchema.shape.activeClasses.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one retention setting");

/** GET /api/storage/retention: the effective settings and the values they are bounded by. */
export const retentionResponseSchema = z.object({
  settings: retentionSettingsSchema,
  /** false while nothing was saved: the defaults follow retentionDays. */
  custom: z.boolean(),
  retentionDays: z.number().int().min(1),
  /** Dog footage (and bark footage when protectBarkFootage) is kept this long; modeDays <= it. */
  eventRetentionDays: z.number().int().min(1),
  protectBarkFootage: z.boolean(),
});

export const storageTiersQuerySchema = z.object({ cameraId: cameraIdSchema.optional() });

export const tierUsageSchema = z.object({
  tier: retentionTierSchema,
  bytes: countSchema,
  segments: countSchema,
});

export const storageTiersSchema = z.object({
  computedMs: msSchema,
  cameras: z.array(
    z.object({
      cameraId: cameraIdSchema,
      /** The camera's effective profile. */
      profile: retentionProfileSchema,
      /** One entry per tier, in RETENTION_TIERS order. Unsummarised segments count as motion. */
      tiers: z.array(tierUsageSchema),
      /** Usage by segment age: [fromDays, toDays) (toDays null: open), one entry per bucket. */
      byAge: z.array(
        z.object({
          fromDays: countSchema,
          toDays: countSchema.nullable(),
          tiers: z.array(tierUsageSchema),
        }),
      ),
      /** Segments without activity facts yet (included in the motion tier). */
      unsummarised: z.object({ bytes: countSchema, segments: countSchema }),
      /** Mean bytes per day of the last 7 days; null without a full day. */
      bytesPerDay7d: z.number().min(0).nullable(),
      /** Days of footage the camera keeps at that rate under its profile; null without a rate. */
      projectedDays: z.number().min(0).nullable(),
    }),
  ),
  /** The free-space guard's last deletion. */
  guard: z.object({
    reachedTier: retentionTierSchema.nullable(),
    atMs: msSchema.nullable(),
  }),
});

export type RetentionMode = z.infer<typeof retentionModeSchema>;
export type RetentionTier = z.infer<typeof retentionTierSchema>;
export type RetentionProfile = z.infer<typeof retentionProfileSchema>;
export type RetentionSettings = z.infer<typeof retentionSettingsSchema>;
export type RetentionSettingsPatch = z.infer<typeof retentionSettingsPatchSchema>;
export type RetentionResponse = z.infer<typeof retentionResponseSchema>;
export type TierUsage = z.infer<typeof tierUsageSchema>;
export type StorageTiers = z.infer<typeof storageTiersSchema>;

/** Rank of a tier (its index in RETENTION_TIERS). */
export function retentionTierRank(tier: RetentionTier): number {
  return RETENTION_TIERS.indexOf(tier);
}

/** The lowest tier a mode keeps for modeDays: all 0 (quiet), motion 1, active_objects 2. */
export function retentionModeRank(mode: RetentionMode): number {
  return RETENTION_MODES.indexOf(mode);
}

/**
 * Built-in retention settings: every camera keeps everything retentionDays (pre-phase-6
 * behaviour). A fresh object each call.
 */
export function defaultRetentionSettings(retentionDays: number): RetentionSettings {
  return {
    default: { continuousDays: retentionDays, mode: "all", modeDays: retentionDays },
    cameras: {},
    activeClasses: [...DEFAULT_ACTIVE_CLASSES],
  };
}

/** Settings.retention, or the defaults from retentionDays while none were saved (null). */
export function resolveRetentionSettings(settings: {
  retentionDays: number;
  retention: RetentionSettings | null;
}): RetentionSettings {
  return settings.retention ?? defaultRetentionSettings(settings.retentionDays);
}

/** The profile of one camera. */
export function retentionProfileFor(
  settings: RetentionSettings,
  cameraId: string,
): RetentionProfile {
  return settings.cameras[cameraId] ?? settings.default;
}

/**
 * How many days a segment of `tier` is kept under `profile`: the largest of continuousDays,
 * modeDays (when the tier reaches the mode's rank), eventRetentionDays (dog) and Infinity
 * (pinned). With the defaults this is exactly the pre-phase-6 rule: retentionDays for
 * everything, max(retentionDays, eventRetentionDays) for dog footage.
 */
export function retentionDaysForTier(
  tier: RetentionTier,
  profile: RetentionProfile,
  eventRetentionDays: number,
): number {
  const rank = retentionTierRank(tier);
  if (rank >= retentionTierRank("pinned")) return Number.POSITIVE_INFINITY;
  let days = profile.continuousDays;
  if (rank >= retentionModeRank(profile.mode)) days = Math.max(days, profile.modeDays);
  if (rank >= retentionTierRank("dog")) days = Math.max(days, eventRetentionDays);
  return days;
}

/** `current` with `patch` applied; validate the result with checkRetentionSettings. */
export function mergeRetentionSettings(
  current: RetentionSettings,
  patch: RetentionSettingsPatch,
): RetentionSettings {
  const cameras = { ...current.cameras };
  for (const [cameraId, profile] of Object.entries(patch.cameras ?? {})) {
    if (profile === null) delete cameras[cameraId];
    else cameras[cameraId] = profile;
  }
  return {
    default: patch.default ?? current.default,
    cameras,
    activeClasses: patch.activeClasses ?? current.activeClasses,
  };
}

/**
 * The cross-field rule a saved profile must meet: modeDays <= eventRetentionDays (dog footage is
 * never kept shorter than a mode tier). Returns zod-style issues; empty when valid. Stored
 * defaults (retention null) are not checked: they reproduce the pre-phase-6 behaviour.
 */
export function checkRetentionSettings(
  settings: RetentionSettings,
  eventRetentionDays: number,
): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  const check = (path: (string | number)[], profile: RetentionProfile) => {
    if (profile.modeDays > eventRetentionDays) {
      issues.push({
        path: [...path, "modeDays"],
        message: "modeDays must not be above eventRetentionDays",
      });
    }
  };
  check(["default"], settings.default);
  for (const [cameraId, profile] of Object.entries(settings.cameras)) {
    check(["cameras", cameraId], profile);
  }
  return issues;
}

export type Storage = z.infer<typeof storageSchema>;
export type StorageDailyEntry = z.infer<typeof storageDailyEntrySchema>;

export const storageRoutes = defineRoutes({
  summary: { method: "GET", path: "/api/storage", response: storageSchema },
  daily: {
    method: "GET",
    path: "/api/storage/daily",
    query: storageDailyQuerySchema,
    response: storageDailySchema,
  },
  retention: {
    method: "GET",
    path: "/api/storage/retention",
    response: retentionResponseSchema,
  },
  /** Admin only; audit row retention.update. 400 when checkRetentionSettings fails. */
  patchRetention: {
    method: "PATCH",
    path: "/api/storage/retention",
    body: retentionSettingsPatchSchema,
    response: retentionResponseSchema,
  },
  tiers: {
    method: "GET",
    path: "/api/storage/tiers",
    query: storageTiersQuerySchema,
    response: storageTiersSchema,
  },
});

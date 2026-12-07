// Statistics (phase 5): rollups of what the dogs did per local day, barking, places and data
// quality, with 7- and 28-day baselines. The server reads the rollup tables only (rollup_minute,
// rollup_day, heat_grid); every number comes with the data quality it rests on. Browser safe:
// zod only.
import { z } from "zod";
import type { BarkKind } from "./audio.js";
import {
  cameraIdSchema,
  countSchema,
  daySchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  msSchema,
  queryMsSchema,
} from "./common.js";

// ---------------------------------------------------------------------------------------------
// Keys and limits

/**
 * dog_key sentinels of the rollup tables (packages/db mirrors them as DOG_KEY_*). Positive keys
 * are dogs.id. household: camera / household rows (totals, coverage); unknown: dog-group tracks
 * without an identity; hidden: held-out spans without a correction (blind review); other: other
 * animals (not ours, cats, birds); person: people (heatmaps only).
 */
export const STATS_DOG_KEYS = {
  household: 0,
  unknown: -1,
  hidden: -2,
  other: -3,
  person: -4,
} as const;

/** The household merge of every camera in camera_key. */
export const STATS_ALL_CAMERAS = "*";

/** Day-range routes (days, barks calendar) cover at most a year. */
export const STATS_MAX_DAYS = 366;
/** Heatmap and zone routes cover at most a quarter. */
export const STATS_PLACES_MAX_DAYS = 92;
/** POST /api/stats/rebuild covers at most this many days. */
export const STATS_REBUILD_MAX_DAYS = 400;
/** The minute series covers at most 31 days. */
export const STATS_SERIES_MAX_SPAN_MS = 31 * 24 * 3_600_000;
/** Minute series bucket sizes in seconds. */
export const STATS_SERIES_STEPS = [60, 300, 900, 3600] as const;
/** Heat grid size: 64 x 36 cells of the camera frame. */
export const HEAT_COLS = 64;
export const HEAT_ROWS = 36;
/** Top bouts in the barks calendar. */
export const STATS_LONGEST_BOUTS = 10;

const DAY_MS = 24 * 3_600_000;
const unit = z.number().min(0).max(1);
const hour = z.number().int().min(0).max(23);
/** Non-negative real (medians, body lengths, mean dwell). */
const amount = z.number().min(0);

/** A dog id (> 0) or one of the STATS_DOG_KEYS sentinels (0 to -4). */
export const dogKeySchema = z
  .number()
  .int()
  .min(STATS_DOG_KEYS.person, "must be a dog id or a stats key (0 to -4)")
  .max(Number.MAX_SAFE_INTEGER);

/** A camera id, or "*" for all cameras merged. */
export const cameraKeySchema = z.union([z.literal(STATS_ALL_CAMERAS), cameraIdSchema]);

/** The ordinal of a YYYY-MM-DD day (days since 1970-01-01), or null for an impossible date. */
export function dayOrdinal(day: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const date = new Date(ms);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
    return null;
  }
  return Math.round(ms / DAY_MS);
}

/** Default minute series step for [from, to): 60 s up to 2 days, 300 s up to 8 days, else 3600 s. */
export function autoSeriesStep(fromMs: number, toMs: number): StatsSeriesStep {
  const span = toMs - fromMs;
  if (span <= 2 * DAY_MS) return 60;
  if (span <= 8 * DAY_MS) return 300;
  return 3600;
}

/** `from` and `to` are real days, to >= from, at most maxDays days inclusive. */
function dayRange(maxDays: number) {
  return (q: { from: string; to: string }, ctx: z.RefinementCtx) => {
    const from = dayOrdinal(q.from);
    const to = dayOrdinal(q.to);
    if (from === null) ctx.addIssue({ code: "custom", path: ["from"], message: "must be a date" });
    if (to === null) ctx.addIssue({ code: "custom", path: ["to"], message: "must be a date" });
    if (from === null || to === null) return;
    if (to < from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must not be before from" });
    } else if (to - from + 1 > maxDays) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `range must be at most ${maxDays} days`,
      });
    }
  };
}

function realDay(day: string | undefined, ctx: z.RefinementCtx, path: string) {
  if (day !== undefined && dayOrdinal(day) === null) {
    ctx.addIssue({ code: "custom", path: [path], message: "must be a date" });
  }
}

// ---------------------------------------------------------------------------------------------
// Settings (settings.stats)

export const UNKNOWN_ANIMAL_KINDS = ["not_ours", "cat", "unknown", "bird"] as const;
export const unknownAnimalKindSchema = z.enum(UNKNOWN_ANIMAL_KINDS);

/** Local wall hours [startHour, endHour) wrapping midnight when endHour < startHour. */
export const hourWindowSchema = z
  .object({ startHour: hour, endHour: hour })
  .refine((w) => w.startHour !== w.endHour, {
    path: ["endHour"],
    message: "must differ from startHour",
  });

const anomalyShape = {
  /** Modified z-score a flag needs. */
  k: z.number().min(2).max(10),
  /** A high flag needs value >= minRatio x median (a low one value <= median / minRatio). */
  minRatio: z.number().min(1).max(10),
  /** Coverage a history day (and today, for low flags) needs. */
  minCoverage: unit,
  /** Valid history days the 7- and 28-day baselines need. */
  minDays7: z.number().int().min(3).max(7),
  minDays28: z.number().int().min(7).max(28),
};

const alertsShape = {
  /** A bark bout this long (seconds) sends a long-bark alert. */
  longBarkMinS: z.number().int().min(30).max(3600),
  /** Which animals send an unknown-animal alert. */
  unknownAnimalKinds: z
    .array(unknownAnimalKindSchema)
    .refine((v) => new Set(v).size === v.length, "must not repeat kinds"),
  /** ... once seen this long (seconds). */
  unknownAnimalMinS: z.number().int().min(1).max(600),
  /** Stats alerts per toggle group and hour; more are stored but not sent. */
  maxPerHour: z.number().int().min(1).max(60),
  /** Alerts inside this window go out silently (priority 2); null: never. */
  quietHours: hourWindowSchema.nullable(),
};

export const statsSettingsSchema = z.object({
  /** The night window (local hours) of heatmaps, "tonight" alerts and the barks filter. */
  night: hourWindowSchema,
  anomaly: z.object(anomalyShape),
  alerts: z.object(alertsShape),
  /**
   * Local hour (stats timezone) at which the evening digest notification goes out when
   * notify.dailyDigest is on. Stored settings without it get 20.
   */
  digestHour: hour.default(20),
});

/** Partial; each group merges key by key (see mergeStatsSettings). quietHours is replaced. */
export const statsSettingsPatchSchema = z
  .strictObject({
    night: z.strictObject({ startHour: hour.optional(), endHour: hour.optional() }).optional(),
    anomaly: z
      .strictObject({
        k: anomalyShape.k.optional(),
        minRatio: anomalyShape.minRatio.optional(),
        minCoverage: anomalyShape.minCoverage.optional(),
        minDays7: anomalyShape.minDays7.optional(),
        minDays28: anomalyShape.minDays28.optional(),
      })
      .optional(),
    alerts: z
      .strictObject({
        longBarkMinS: alertsShape.longBarkMinS.optional(),
        unknownAnimalKinds: alertsShape.unknownAnimalKinds.optional(),
        unknownAnimalMinS: alertsShape.unknownAnimalMinS.optional(),
        maxPerHour: alertsShape.maxPerHour.optional(),
        quietHours: alertsShape.quietHours.optional(),
      })
      .optional(),
    digestHour: hour.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one stats setting");

export type UnknownAnimalKind = z.infer<typeof unknownAnimalKindSchema>;
export type HourWindow = z.infer<typeof hourWindowSchema>;
export type StatsSettings = z.infer<typeof statsSettingsSchema>;
export type StatsSettingsPatch = z.infer<typeof statsSettingsPatchSchema>;

/** Built-in stats settings (a fresh object each call); the single source of the defaults. */
export function defaultStatsSettings(): StatsSettings {
  return {
    night: { startHour: 19, endHour: 7 },
    anomaly: { k: 3.5, minRatio: 2, minCoverage: 0.8, minDays7: 5, minDays28: 14 },
    alerts: {
      longBarkMinS: 120,
      unknownAnimalKinds: ["not_ours", "cat"],
      unknownAnimalMinS: 10,
      maxPerHour: 6,
      quietHours: null,
    },
    digestHour: 20,
  };
}

/** `current` with `patch` applied group by group, key by key. Validate the result. */
export function mergeStatsSettings(
  current: StatsSettings,
  patch: StatsSettingsPatch,
): StatsSettings {
  const pick = <T extends object>(base: T, part: { [K in keyof T]?: T[K] | undefined } = {}): T => {
    const next = { ...base };
    for (const [key, value] of Object.entries(part)) {
      if (value !== undefined) (next as Record<string, unknown>)[key] = value;
    }
    return next;
  };
  const alerts = pick(current.alerts, patch.alerts);
  return {
    night: pick(current.night, patch.night),
    anomaly: pick(current.anomaly, patch.anomaly),
    alerts: {
      ...alerts,
      unknownAnimalKinds: [...alerts.unknownAnimalKinds],
      quietHours: alerts.quietHours === null ? null : { ...alerts.quietHours },
    },
    digestHour: patch.digestHour ?? current.digestHour,
  };
}

// ---------------------------------------------------------------------------------------------
// Quality and flags

export const qualityGradeSchema = z.enum(["good", "partial", "poor", "none"]);

/**
 * Data quality beside every statistic (design-4 4.6). Shares are of the expected camera time
 * (enabled cameras x day length), clamped to 1; null when nothing was expected.
 */
export const qualitySchema = z.object({
  /** Stream online (main or sub). */
  uptime: unit.nullable(),
  /** Vision analysis running (the coverage of the vision statistics). */
  analysed: unit.nullable(),
  /** Bark detection listening (the coverage of the bark statistics). */
  listening: unit.nullable(),
  /** Identified dog-group tracks of the non-hidden ones; null without any. */
  identified: unit.nullable(),
  /** Dog-group tracks that started on the day. */
  tracks: countSchema,
  unknown: countSchema,
  /** Held out for blind review and not corrected. */
  hidden: countSchema,
  /** Tracks of the day with a correction. */
  corrections: countSchema,
  /** good >= 0.95, partial >= 0.70, poor below, none without data, of the relevant coverage. */
  grade: qualityGradeSchema,
  /** Some numbers come from an older build because their source was pruned (horizon_flags). */
  partial: z.boolean(),
});

export const FLAG_STATES = ["insufficient", "normal", "high", "low"] as const;
export const flagStateSchema = z.enum(FLAG_STATES);
export const flagWindowSchema = z.literal([7, 28]);

/** One baseline comparison (design-4 4.8). */
export const flagSchema = z.object({
  window: flagWindowSchema,
  state: flagStateSchema,
  /** Median and MAD of the valid history days. */
  median: amount,
  mad: amount,
  /** Modified z-score; null when the history is insufficient. */
  z: z.number().nullable(),
  /** value / median; null when the median is 0 (or the history is insufficient). */
  ratio: amount.nullable(),
  validDays: countSchema,
});

/** Both windows and the headline (the 28-day flag unless insufficient, else the 7-day one). */
export const metricFlagsSchema = z.object({
  w7: flagSchema,
  w28: flagSchema,
  headline: flagSchema,
});

export const STATS_METRICS = [
  "activeMs",
  "restingMs",
  "visibleMs",
  "barkMs",
  "barkEpisodes",
  "togetherMs",
] as const;
export const statsMetricSchema = z.enum(STATS_METRICS);

// ---------------------------------------------------------------------------------------------
// Day values

/** Milliseconds per bark kind. */
export const barkKindsMsSchema = z.object({
  bark: countSchema,
  howl: countSchema,
  whine: countSchema,
  growl: countSchema,
} satisfies Record<BarkKind, typeof countSchema>);

/** A bark bout: a continuation chain counts as one, from its root episode. */
export const boutSchema = z.object({
  /** The root episode; null once pruned (the bout's length is kept). */
  episodeId: dbIdSchema.nullable(),
  cameraId: cameraIdSchema,
  startMs: msSchema,
  durationMs: countSchema,
});

const hourly = z.array(countSchema).length(24);

/** Per local wall hour (24 slots; the missing spring hour stays 0, the repeated one is summed). */
export const hourlySchema = z.object({
  visibleMs: hourly,
  activeMs: hourly,
  restingMs: hourly,
  barkMs: hourly,
  barkEpisodes: hourly,
});

const dogDayShape = {
  visibleMs: countSchema,
  /** Walking + running. */
  activeMs: countSchema,
  runningMs: countSchema,
  /** Stationary. */
  restingMs: countSchema,
  /** restingMs / activeMs; null when activeMs is 0. */
  restActiveRatio: amount.nullable(),
  /** Longest rest with gaps up to 60 s bridged. */
  longestRestMs: countSchema,
  longestRestStartMs: msSchema.nullable(),
  firstActiveMs: msSchema.nullable(),
  lastActiveMs: msSchema.nullable(),
  /** Rough distance in body lengths (speed under-reads fast back-and-forth motion). */
  distanceBl: amount,
  barkMs: countSchema,
  barkEpisodes: countSchema,
  longestBout: boutSchema.nullable(),
  kinds: barkKindsMsSchema,
};

/** One dog key's local day (camera_key "*"). */
export const dogDaySchema = z.object(dogDayShape);

/** "<dogA>-<dogB>" (dog ids, smaller first) -> ms seen together. */
export const dogPairsSchema = z.record(
  z.string().regex(/^\d+-\d+$/, "must be <dogA>-<dogB>"),
  countSchema,
);

// ---------------------------------------------------------------------------------------------
// 1 overview

export const statsOverviewQuerySchema = z
  .object({
    /** Local day; omitted: today in the stats timezone. */
    day: daySchema.optional(),
  })
  .superRefine((q, ctx) => realDay(q.day, ctx, "day"));

export const statsOverviewSchema = z.object({
  day: daySchema,
  /** IANA zone the local days are in. */
  timezone: z.string().min(1),
  /** When the day's rollup was built; null before the first build. */
  builtMs: msSchema.nullable(),
  /** Dogs (> 0), then the grey cards: unknown (-1) and hidden (-2). */
  dogs: z.array(
    z.object({
      dogKey: dogKeySchema,
      day: dogDaySchema,
      flags: z.object({
        activeMs: metricFlagsSchema,
        restingMs: metricFlagsSchema,
        visibleMs: metricFlagsSchema,
        barkMs: metricFlagsSchema,
      }),
    }),
  ),
  household: z.object({
    /** At least two known dogs visible at once, any cameras. */
    togetherMs: countSchema,
    pairs: dogPairsSchema,
    /** A dog and a person visible on the same camera. */
    dogPersonMs: countSchema,
    personMs: countSchema,
    otherAnimalMs: countSchema,
    barkMs: countSchema,
    barkEpisodes: countSchema,
    barkCount: countSchema,
    longestBout: boutSchema.nullable(),
    kinds: barkKindsMsSchema,
    flags: z.object({
      barkMs: metricFlagsSchema,
      barkEpisodes: metricFlagsSchema,
      togetherMs: metricFlagsSchema,
    }),
  }),
  /** The household ("*") row's quality. */
  quality: qualitySchema,
  cameras: z.array(z.object({ cameraId: cameraIdSchema, quality: qualitySchema })),
});

// ---------------------------------------------------------------------------------------------
// 2 days

export const statsDaysQuerySchema = z
  .object({
    from: daySchema,
    to: daySchema,
    /** Default 0: the household / camera row. */
    dogKey: fromText(dogKeySchema).default(STATS_DOG_KEYS.household),
    camera: cameraKeySchema.default(STATS_ALL_CAMERAS),
  })
  .superRefine(dayRange(STATS_MAX_DAYS));

/**
 * One local day of one dog key and camera key, for long charts and the year calendar. Dog rows
 * leave the household fields at 0. Days without a rollup row are left out.
 */
export const statsDaySchema = z.object({
  day: daySchema,
  ...dogDayShape,
  barkCount: countSchema,
  personMs: countSchema,
  otherAnimalMs: countSchema,
  dogPersonMs: countSchema,
  togetherMs: countSchema,
  hourly: hourlySchema,
  /** The camera key's quality that day. */
  quality: qualitySchema,
});

export const statsDayListSchema = z.array(statsDaySchema);

// ---------------------------------------------------------------------------------------------
// 3 barks calendar

export const statsBarkCalendarQuerySchema = z
  .object({
    from: daySchema,
    to: daySchema,
    dogKey: fromText(dogKeySchema).default(STATS_DOG_KEYS.household),
  })
  .superRefine(dayRange(STATS_MAX_DAYS));

export const statsBarkCalendarSchema = z.object({
  days: z.array(
    z.object({
      day: daySchema,
      barkMs: countSchema,
      barkEpisodes: countSchema,
      hours: z.object({ barkMs: hourly, barkEpisodes: hourly }),
      /** Listening coverage; null when nothing was expected. */
      listening: unit.nullable(),
    }),
  ),
  /** Longest bouts of the range, longest first. */
  longest: z.array(boutSchema).max(STATS_LONGEST_BOUTS),
  kinds: barkKindsMsSchema,
  /** Barking attributed per dog key over the range (the rest of the household is unattributed). */
  attribution: z.array(z.object({ dogKey: dogKeySchema, barkMs: countSchema })),
});

// ---------------------------------------------------------------------------------------------
// 4 minute series

export const statsSeriesStepSchema = z.literal(STATS_SERIES_STEPS);

export const statsSeriesQuerySchema = z
  .object({
    from: queryMsSchema,
    to: queryMsSchema,
    /** Seconds per bucket; omitted: autoSeriesStep(from, to). */
    step: fromText(statsSeriesStepSchema).optional(),
    camera: cameraKeySchema.default(STATS_ALL_CAMERAS),
    /** Omitted: every dog row summed. */
    dogKey: fromText(dogKeySchema).optional(),
  })
  .superRefine((q, ctx) => {
    if (q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    } else if (q.to - q.from > STATS_SERIES_MAX_SPAN_MS) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "range must be at most 31 days" });
    }
  });

const seriesColumn = z.array(amount);

/** uPlot columns: `t` in seconds (bucket starts), each series as long as `t`. */
export const statsSeriesSchema = z
  .object({
    t: z.array(z.number().int().min(0)),
    series: z.object({
      visibleMs: seriesColumn,
      activeMs: seriesColumn,
      restingMs: seriesColumn,
      barkMs: seriesColumn,
      analysedMs: seriesColumn,
      onlineMs: seriesColumn,
    }),
    step: statsSeriesStepSchema,
  })
  .superRefine((s, ctx) => {
    for (const [name, column] of Object.entries(s.series)) {
      if (column.length !== s.t.length) {
        ctx.addIssue({ code: "custom", path: ["series", name], message: "must be as long as t" });
      }
    }
  });

// ---------------------------------------------------------------------------------------------
// 5 heatmap, 6 snapshot

export const HEAT_PERIODS = ["day", "night", "all"] as const;
export const heatPeriodSchema = z.enum(HEAT_PERIODS);

/** camera_presets.id, or 0 for an unsaved pose. */
const presetKey = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const statsHeatQuerySchema = z
  .object({
    camera: cameraIdSchema,
    preset: fromText(presetKey),
    from: daySchema,
    to: daySchema,
    period: heatPeriodSchema.default("all"),
    /** 0: all dog-group tracks; a dog; -3 other animals; -4 people. */
    dogKey: fromText(dogKeySchema).default(STATS_DOG_KEYS.household),
  })
  .superRefine(dayRange(STATS_PLACES_MAX_DAYS));

export const statsHeatSchema = z
  .object({
    cols: z.literal(HEAT_COLS),
    rows: z.literal(HEAT_ROWS),
    /** Row-major sample-seconds per cell, summed over the days. */
    cells: z.array(countSchema).length(HEAT_COLS * HEAT_ROWS),
    maxCell: countSchema,
    samples: countSchema,
    /** Days with data in the range. */
    days: countSchema,
    /** The camera's presets with data in the range (for the picker). */
    presets: z.array(
      z.object({
        presetKey,
        /** null for 0 (unsaved pose) or a deleted preset. */
        name: z.string().nullable(),
        days: countSchema,
      }),
    ),
  })
  .refine((h) => h.maxCell === Math.max(0, ...h.cells), {
    path: ["maxCell"],
    message: "must be the largest cell",
  });

export const statsHeatSnapshotQuerySchema = z.object({
  camera: cameraIdSchema,
  preset: fromText(presetKey),
});

// ---------------------------------------------------------------------------------------------
// 7 zones

export const statsZonesQuerySchema = z
  .object({
    from: daySchema,
    to: daySchema,
    /** 0: all dogs merged. */
    dogKey: fromText(dogKeySchema).default(STATS_DOG_KEYS.household),
  })
  .superRefine(dayRange(STATS_PLACES_MAX_DAYS));

export const statsZonesSchema = z.object({
  zones: z.array(
    z.object({
      zoneId: dbIdSchema,
      name: z.string(),
      cameraId: cameraIdSchema,
      /** Soft-deleted zones keep their name. */
      deleted: z.boolean(),
      dwellMs: countSchema,
      visits: countSchema,
      /** dwellMs / visits. */
      meanDwellMs: amount,
    }),
  ),
  transitions: z.array(
    z.object({ fromZoneId: dbIdSchema, toZoneId: dbIdSchema, count: countSchema }),
  ),
});

// ---------------------------------------------------------------------------------------------
// 8 baselines

export const statsBaselinesQuerySchema = z
  .object({
    /** Omitted: today in the stats timezone. */
    day: daySchema.optional(),
    dogKey: fromText(dogKeySchema).default(STATS_DOG_KEYS.household),
  })
  .superRefine((q, ctx) => realDay(q.day, ctx, "day"));

export const statsBaselinesSchema = z.object({
  metrics: z.array(
    z.object({
      metric: statsMetricSchema,
      value: amount,
      w7: flagSchema,
      w28: flagSchema,
      headline: flagSchema,
    }),
  ),
});

// ---------------------------------------------------------------------------------------------
// 9 status, 10 rebuild

export const statsStatusSchema = z.object({
  lastMinutePassMs: msSchema.nullable(),
  lastNightlyMs: msSchema.nullable(),
  lastNightlyDurationMs: countSchema.nullable(),
  /** Days waiting for a rebuild (rollup_dirty). */
  dirtyDays: countSchema,
  oldestDirtyDay: daySchema.nullable(),
  /** Minutes queued for the minute pass. */
  queueMinutes: countSchema,
  /** now - the oldest camera watermark; null before the first pass. */
  lagMs: countSchema.nullable(),
  /** Redacted; null when the last run succeeded. */
  lastError: z.string().nullable(),
  timezone: z.string().min(1),
  alertsSent24h: countSchema,
});

export const statsRebuildRequestSchema = z
  .strictObject({ from: daySchema, to: daySchema })
  .superRefine(dayRange(STATS_REBUILD_MAX_DAYS));

export const statsRebuildResponseSchema = z.object({ days: countSchema });

// ---------------------------------------------------------------------------------------------

export type DogKey = z.infer<typeof dogKeySchema>;
export type CameraKey = z.infer<typeof cameraKeySchema>;
export type QualityGrade = z.infer<typeof qualityGradeSchema>;
export type Quality = z.infer<typeof qualitySchema>;
export type FlagState = z.infer<typeof flagStateSchema>;
export type FlagWindow = z.infer<typeof flagWindowSchema>;
export type Flag = z.infer<typeof flagSchema>;
export type MetricFlags = z.infer<typeof metricFlagsSchema>;
export type StatsMetric = z.infer<typeof statsMetricSchema>;
export type BarkKindsMs = z.infer<typeof barkKindsMsSchema>;
export type Bout = z.infer<typeof boutSchema>;
export type Hourly = z.infer<typeof hourlySchema>;
export type DogDay = z.infer<typeof dogDaySchema>;
export type DogPairs = z.infer<typeof dogPairsSchema>;
export type StatsOverviewQuery = z.infer<typeof statsOverviewQuerySchema>;
export type StatsOverview = z.infer<typeof statsOverviewSchema>;
export type StatsDaysQuery = z.infer<typeof statsDaysQuerySchema>;
export type StatsDay = z.infer<typeof statsDaySchema>;
export type StatsBarkCalendarQuery = z.infer<typeof statsBarkCalendarQuerySchema>;
export type StatsBarkCalendar = z.infer<typeof statsBarkCalendarSchema>;
export type StatsSeriesStep = z.infer<typeof statsSeriesStepSchema>;
export type StatsSeriesQuery = z.infer<typeof statsSeriesQuerySchema>;
export type StatsSeries = z.infer<typeof statsSeriesSchema>;
export type HeatPeriod = z.infer<typeof heatPeriodSchema>;
export type StatsHeatQuery = z.infer<typeof statsHeatQuerySchema>;
export type StatsHeat = z.infer<typeof statsHeatSchema>;
export type StatsHeatSnapshotQuery = z.infer<typeof statsHeatSnapshotQuerySchema>;
export type StatsZonesQuery = z.infer<typeof statsZonesQuerySchema>;
export type StatsZones = z.infer<typeof statsZonesSchema>;
export type StatsBaselinesQuery = z.infer<typeof statsBaselinesQuerySchema>;
export type StatsBaselines = z.infer<typeof statsBaselinesSchema>;
export type StatsStatus = z.infer<typeof statsStatusSchema>;
export type StatsRebuildRequest = z.infer<typeof statsRebuildRequestSchema>;
export type StatsRebuildResponse = z.infer<typeof statsRebuildResponseSchema>;

export const statsRoutes = defineRoutes({
  overview: {
    method: "GET",
    path: "/api/stats/overview",
    query: statsOverviewQuerySchema,
    response: statsOverviewSchema,
  },
  days: {
    method: "GET",
    path: "/api/stats/days",
    query: statsDaysQuerySchema,
    response: statsDayListSchema,
  },
  barkCalendar: {
    method: "GET",
    path: "/api/stats/barks/calendar",
    query: statsBarkCalendarQuerySchema,
    response: statsBarkCalendarSchema,
  },
  series: {
    method: "GET",
    path: "/api/stats/series",
    query: statsSeriesQuerySchema,
    response: statsSeriesSchema,
  },
  heat: {
    method: "GET",
    path: "/api/stats/heat",
    query: statsHeatQuerySchema,
    response: statsHeatSchema,
  },
  /** The preset's background still; 404 no_snapshot without one. */
  heatSnapshot: {
    method: "GET",
    path: "/api/stats/heat/snapshot",
    query: statsHeatSnapshotQuerySchema,
    contentType: "image/jpeg",
  },
  zones: {
    method: "GET",
    path: "/api/stats/zones",
    query: statsZonesQuerySchema,
    response: statsZonesSchema,
  },
  baselines: {
    method: "GET",
    path: "/api/stats/baselines",
    query: statsBaselinesQuerySchema,
    response: statsBaselinesSchema,
  },
  status: { method: "GET", path: "/api/stats/status", response: statsStatusSchema },
  /** Marks the days dirty and runs the nightly rebuild now (audit "stats.rebuild"). */
  rebuild: {
    method: "POST",
    path: "/api/stats/rebuild",
    body: statsRebuildRequestSchema,
    response: statsRebuildResponseSchema,
    status: 202,
  },
});

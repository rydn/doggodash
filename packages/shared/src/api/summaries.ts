// Summaries in the UI (docs/summaries-design.md): recording activity per segment with its
// retention tier and lifetime, a "what happened" summary of a time window, recording facts per
// local day, and the daily digest. Everything is read from local SQLite; no VLM calls.
//
// Rules every response follows (design section 0):
// - barks are never hidden: bark counts follow the stats counting rule and are never filtered by
//   caption, held-out time or VLM state;
// - held-out blindness: dog key -2 ("hidden") for dog-group tracks starting in a held-out span
//   without a correction; held-out captions are never included;
// - captions are annotations: shown with model and prompt version, never used to filter or rank.
//   Existing captions stay visible when the VLM is turned off (turning it off only stops new
//   captions), so summaries include the visible captions whatever the VLM state.
// Browser safe: zod only.
import { z } from "zod";
import { barkKindSchema } from "./audio.js";
import { behaviourSchema } from "./behaviour.js";
import { captionHitSchema, captionProviderSchema } from "./captions.js";
import {
  cameraIdSchema,
  cameraParamsSchema,
  countSchema,
  daySchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  msSchema,
  queryMsSchema,
} from "./common.js";
import {
  boutSchema,
  dayOrdinal,
  dogDaySchema,
  dogKeySchema,
  metricFlagsSchema,
  qualitySchema,
} from "./stats.js";
import { type RetentionTier, retentionProfileSchema, retentionTierSchema } from "./storage.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

// ---------------------------------------------------------------------------------------------
// Limits

/** GET .../recording covers at most 48 hours. */
export const RECORDING_ACTIVITY_MAX_SPAN_MS = 48 * HOUR_MS;
/** GET /api/summaries/window covers at most 26 hours (a local day across a DST change fits). */
export const WINDOW_SUMMARY_MAX_SPAN_MS = 26 * HOUR_MS;
/** GET /api/summaries/recording-days covers at most this many local days. */
export const RECORDING_DAYS_MAX = 31;
export const RECORDING_DAYS_DEFAULT = 7;
/** Notable captions in a window summary or a digest. */
export const NOTABLE_CAPTIONS_MAX = 5;
/** Longest bark bouts in a window summary. */
export const WINDOW_LONGEST_BOUTS = 3;
/** Text lines of a digest (beside the headline). */
export const DIGEST_MAX_LINES = 8;

/** Bucket sizes of the recording activity: one row per segment, or fixed buckets. */
export const RECORDING_STEPS = ["segment", "1m", "5m", "15m", "1h"] as const;
/** Bucket length in ms of each fixed step. */
export const RECORDING_STEP_MS = {
  "1m": MINUTE_MS,
  "5m": 5 * MINUTE_MS,
  "15m": 15 * MINUTE_MS,
  "1h": HOUR_MS,
} as const satisfies Record<Exclude<RecordingStep, "segment">, number>;

/**
 * Which rule keeps a segment longest: continuous (every segment), mode (the camera's retention
 * mode), dog (dog or protected bark footage) or pinned (a label or retain_until_ms).
 */
export const KEPT_BY = ["continuous", "mode", "dog", "pinned"] as const;

export const recordingStepSchema = z.enum(RECORDING_STEPS);
export const keptBySchema = z.enum(KEPT_BY);

export type RecordingStep = (typeof RECORDING_STEPS)[number];
export type KeptBy = (typeof KEPT_BY)[number];

/** The step used when ?step is omitted: per segment up to 2 h, 5 min up to 24 h, else 15 min. */
export function defaultRecordingStep(fromMs: number, toMs: number): RecordingStep {
  const span = toMs - fromMs;
  if (span <= 2 * HOUR_MS) return "segment";
  if (span <= 24 * HOUR_MS) return "5m";
  return "15m";
}

function span(maxSpanMs: number) {
  return (q: { from: number; to: number }, ctx: z.RefinementCtx) => {
    if (q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    } else if (q.to - q.from > maxSpanMs) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `range must be at most ${maxSpanMs / HOUR_MS} hours`,
      });
    }
  };
}

/** Milliseconds per retention tier. */
export const tierMsSchema = z.object({
  quiet: countSchema,
  motion: countSchema,
  active: countSchema,
  dog: countSchema,
  pinned: countSchema,
} satisfies Record<RetentionTier, typeof countSchema>);

// ---------------------------------------------------------------------------------------------
// 1 recording activity: GET /api/summaries/cameras/:cameraId/recording

/** Segments of the camera overlapping [from, to). Unknown query keys are stripped. */
export const recordingActivityQuerySchema = z
  .object({
    from: queryMsSchema,
    to: queryMsSchema,
    /** Default: defaultRecordingStep(from, to). */
    step: recordingStepSchema.optional(),
  })
  .superRefine(span(RECORDING_ACTIVITY_MAX_SPAN_MS));

export const recordingBucketSchema = z.object({
  /** Bucket bounds (the segment's with step "segment"). */
  startMs: msSchema,
  endMs: msSchema,
  /** Set with step "segment". */
  segmentId: dbIdSchema.nullable(),
  /** Every segment of the bucket has activity facts (unsummarised ones rank as motion). */
  summarised: z.boolean(),
  /** The highest tier of the bucket's segments. */
  tier: retentionTierSchema,
  /** Recorded footage in the bucket. */
  recordedMs: countSchema,
  analysedMs: countSchema,
  motionMs: countSchema,
  /** Seen time per class group (summed over tracks, so it can exceed recordedMs). */
  dogMs: countSchema,
  personMs: countSchema,
  otherMs: countSchema,
  movingMs: countSchema,
  barkMs: countSchema,
  /**
   * The earliest end of life of the bucket's segments by the age rule; null: pinned without an
   * end ("until the label is removed"). The free-space guard can delete sooner (guardTier).
   */
  keptUntilMs: msSchema.nullable(),
  /** The rule behind keptUntilMs. */
  keptBy: keptBySchema,
});

export const recordingActivitySchema = z.object({
  cameraId: cameraIdSchema,
  step: recordingStepSchema,
  /** The camera's effective retention profile. */
  profile: retentionProfileSchema,
  /** The tier the free-space guard reached on its last deletion; null: it has not deleted. */
  guardTier: retentionTierSchema.nullable(),
  /** Oldest first; buckets without footage are left out. */
  buckets: z.array(recordingBucketSchema),
});

// ---------------------------------------------------------------------------------------------
// 2 window summary: GET /api/summaries/window

/** [from, to) on one camera, or every camera when cameraId is omitted. */
export const windowSummaryQuerySchema = z
  .object({
    from: queryMsSchema,
    to: queryMsSchema,
    cameraId: cameraIdSchema.optional(),
  })
  .superRefine(span(WINDOW_SUMMARY_MAX_SPAN_MS));

/** Recording facts of a window (also per camera in the digest). */
export const windowRecordingSchema = z.object({
  recordedMs: countSchema,
  analysedMs: countSchema,
  motionMs: countSchema,
  /** Footage of segments ranked active or higher. */
  activeMs: countSchema,
  /** Footage of segments ranked quiet. */
  quietMs: countSchema,
  /** Footage without activity facts yet. */
  unsummarisedMs: countSchema,
  tierMs: tierMsSchema,
});

/** A bark bout of a window: a continuation chain counts as one, from its root episode. */
export const windowBoutSchema = z.object({
  episodeId: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  durationMs: countSchema,
  kind: barkKindSchema,
});

export const windowSummarySchema = z.object({
  fromMs: msSchema,
  toMs: msSchema,
  cameraId: cameraIdSchema.nullable(),
  recording: windowRecordingSchema,
  /**
   * Per dog key: > 0 a dog, -1 a dog without an identity, -2 hidden (blind review; never named).
   * Dog-group tracks clipped to the window.
   */
  dogs: z.array(
    z.object({
      dogKey: dogKeySchema,
      visibleMs: countSchema,
      firstMs: msSchema,
      lastMs: msSchema,
    }),
  ),
  people: z.object({ visibleMs: countSchema, tracks: countSchema }),
  otherAnimals: z.object({ visibleMs: countSchema }),
  /** Stats counting rule (not rejected, not other dogs; duplicates skipped). Never filtered. */
  barks: z.object({
    episodes: countSchema,
    totalMs: countSchema,
    /** Longest first, at most WINDOW_LONGEST_BOUTS. */
    longest: z.array(windowBoutSchema).max(WINDOW_LONGEST_BOUTS),
  }),
  /** Behaviour segments (held-out excluded) grouped by dog and kind. */
  behaviours: z.array(
    z.object({
      /** null: a dog without an identity. */
      dogId: dbIdSchema.nullable(),
      kind: behaviourSchema,
      count: countSchema,
      totalMs: countSchema,
      firstStartMs: msSchema,
    }),
  ),
  /** Notable visible captions (design 3.4), whatever the VLM state; held-out ones never. */
  captions: z.array(captionHitSchema).max(NOTABLE_CAPTIONS_MAX),
  /** Visible captions whose subject starts in the window. */
  captionCount: countSchema,
});

// ---------------------------------------------------------------------------------------------
// 3 recording days: GET /api/summaries/recording-days

/** The last `days` local days (stats timezone) up to today. */
export const recordingActivityDaysQuerySchema = z.object({
  days: fromText(z.number().int().min(1).max(RECORDING_DAYS_MAX)).default(RECORDING_DAYS_DEFAULT),
  cameraId: cameraIdSchema.optional(),
});

export const recordingActivityDaySchema = z.object({
  day: daySchema,
  cameraId: cameraIdSchema,
  recordedMs: countSchema,
  analysedMs: countSchema,
  motionMs: countSchema,
  dogMs: countSchema,
  personMs: countSchema,
  barkMs: countSchema,
  unsummarisedMs: countSchema,
  tierMs: tierMsSchema,
});

export const recordingActivityDaysSchema = z.object({
  /** IANA zone the local days are in. */
  timezone: z.string().min(1),
  /** Oldest day first, then camera id; days without footage are left out. */
  days: z.array(recordingActivityDaySchema),
});

// ---------------------------------------------------------------------------------------------
// 4 daily digest: GET /api/summaries/digest

export const digestQuerySchema = z
  .object({
    /** Local day; omitted: today in the stats timezone. */
    day: daySchema.optional(),
  })
  .superRefine((q, ctx) => {
    if (q.day !== undefined && dayOrdinal(q.day) === null) {
      ctx.addIssue({ code: "custom", path: ["day"], message: "must be a date" });
    }
  });

export const digestDogSchema = z.object({
  /** > 0 a dog, -1 unknown, -2 hidden (blind review: the line never names a dog). */
  dogKey: dogKeySchema,
  line: z.string(),
  day: dogDaySchema,
  flags: z.object({
    activeMs: metricFlagsSchema,
    restingMs: metricFlagsSchema,
    visibleMs: metricFlagsSchema,
    barkMs: metricFlagsSchema,
  }),
  behaviours: z.array(
    z.object({ kind: behaviourSchema, count: countSchema, totalMs: countSchema }),
  ),
});

export const digestCameraSchema = z.object({
  cameraId: cameraIdSchema,
  line: z.string(),
  recording: windowRecordingSchema,
  quality: qualitySchema,
});

/** Digest prose is at most this many characters (the digest_prose CHECK). */
export const DIGEST_PROSE_MAX_LENGTH = 600;

export const digestProseSchema = z.object({
  text: z.string().min(1).max(DIGEST_PROSE_MAX_LENGTH),
  provider: captionProviderSchema,
  model: z.string().min(1),
  createdMs: msSchema,
});

export const digestSchema = z.object({
  day: daySchema,
  timezone: z.string().min(1),
  /** The day is not over yet (today): numbers are "so far". */
  partial: z.boolean(),
  /** When the day's rollup was built; null before the first build. */
  builtMs: msSchema.nullable(),
  headline: z.string(),
  lines: z.array(z.string()).max(DIGEST_MAX_LINES),
  household: z.object({
    barkEpisodes: countSchema,
    barkMs: countSchema,
    longestBout: boutSchema.nullable(),
    togetherMs: countSchema,
    personMs: countSchema,
    otherAnimalMs: countSchema,
  }),
  dogs: z.array(digestDogSchema),
  cameras: z.array(digestCameraSchema),
  /** Notable visible captions of the day, whatever the VLM state. */
  captions: z.array(captionHitSchema).max(NOTABLE_CAPTIONS_MAX),
  quality: qualitySchema,
  /**
   * Optional prose of the facts above by the active caption provider (docs/summaries-design.md
   * 8.6; settings vlm.digestProse). Text only, can be wrong, never replaces the facts; null when
   * off, not generated yet or rejected.
   */
  prose: digestProseSchema.nullable().default(null),
});

export type DigestProse = z.infer<typeof digestProseSchema>;
export type TierMs = z.infer<typeof tierMsSchema>;
export type RecordingActivityQuery = z.infer<typeof recordingActivityQuerySchema>;
export type RecordingBucket = z.infer<typeof recordingBucketSchema>;
export type RecordingActivity = z.infer<typeof recordingActivitySchema>;
export type WindowSummaryQuery = z.infer<typeof windowSummaryQuerySchema>;
export type WindowRecording = z.infer<typeof windowRecordingSchema>;
export type WindowBout = z.infer<typeof windowBoutSchema>;
export type WindowSummary = z.infer<typeof windowSummarySchema>;
export type RecordingActivityDaysQuery = z.infer<typeof recordingActivityDaysQuerySchema>;
export type RecordingActivityDay = z.infer<typeof recordingActivityDaySchema>;
export type RecordingActivityDays = z.infer<typeof recordingActivityDaysSchema>;
export type DigestQuery = z.infer<typeof digestQuerySchema>;
export type DigestDog = z.infer<typeof digestDogSchema>;
export type DigestCamera = z.infer<typeof digestCameraSchema>;
export type Digest = z.infer<typeof digestSchema>;

/**
 * Under /api/summaries rather than /api/recordings/:cameraId/... so no static segment can shadow
 * a camera id.
 */
export const summaryRoutes = defineRoutes({
  recording: {
    method: "GET",
    path: "/api/summaries/cameras/:cameraId/recording",
    params: cameraParamsSchema,
    query: recordingActivityQuerySchema,
    response: recordingActivitySchema,
  },
  window: {
    method: "GET",
    path: "/api/summaries/window",
    query: windowSummaryQuerySchema,
    response: windowSummarySchema,
  },
  days: {
    method: "GET",
    path: "/api/summaries/recording-days",
    query: recordingActivityDaysQuerySchema,
    response: recordingActivityDaysSchema,
  },
  digest: {
    method: "GET",
    path: "/api/summaries/digest",
    query: digestQuerySchema,
    response: digestSchema,
  },
});

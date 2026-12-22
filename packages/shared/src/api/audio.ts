// Audio (phase 3): bark episodes from dd-daemon, manual labels and labelled spans for the
// evaluation, the audio waveform, the dataset export and the audio settings. Browser safe: zod
// only. This module imports nothing from analytics.ts (analytics.ts imports the settings and
// status parts from here).
import { z } from "zod";
import { captionSummarySchema } from "./captions.js";
import {
  cameraIdSchema,
  cameraParamsSchema,
  countSchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  modelEpSchema,
  msSchema,
  queryMsSchema,
  timeRangeQuerySchema,
} from "./common.js";
import { TIMELINE_MAX_SPAN_MS } from "./recordings.js";

/** What the bark head (or YAMNet's dog classes) can call an episode. */
export const BARK_KINDS = ["bark", "howl", "whine", "growl"] as const;

/** Why an episode closed; daemon_restart is set by the server for episodes of an older boot. */
export const BARK_END_REASONS = [
  "quiet",
  "max_duration",
  "paused",
  "stream_lost",
  "disabled",
  "shutdown",
  "daemon_restart",
] as const;

/**
 * pending: not attributed yet; visible: a confirmed dog track on the same camera overlaps it;
 * other_camera: only another camera saw a dog then; unattributed: no dog track overlaps it.
 */
export const BARK_ATTRIBUTIONS = ["pending", "visible", "other_camera", "unattributed"] as const;

/** The user's verdict on an episode (set through its label, see reviewForLabel). */
export const BARK_REVIEWS = ["unreviewed", "confirmed", "corrected", "rejected"] as const;

/** Labels a person gives a stretch of audio. */
export const AUDIO_LABELS = [
  "bark",
  "howl",
  "whine",
  "growl",
  "not_dog",
  "other_dog",
  "unsure",
] as const;

/** episode: the label reviews a detected episode; manual: a stretch the detector missed. */
export const AUDIO_LABEL_SOURCES = ["episode", "manual"] as const;

/** Why a stretch of time was (not) listened to. Only "listening" may claim "no barks". */
export const AUDIO_COVERAGE_STATES = [
  "listening",
  "paused_talk",
  "no_stream",
  "stream_error",
  "daemon_down",
  "disabled",
  "no_model",
  "error",
] as const;

/** Audio states as the daemon reports them per camera. */
export const AUDIO_STATES = [
  "off",
  "starting",
  "listening",
  "stream_error",
  "paused",
  "no_model",
  "error",
] as const;

/** Labels that count as a dog vocalisation in the evaluation's manual counts. */
export const AUDIO_EVAL_LABELS = ["bark", "howl", "whine", "growl", "other_dog"] as const;

export const AUDIO_EPISODES_DEFAULT_LIMIT = 50;
export const AUDIO_EPISODES_MAX_LIMIT = 100;

/** The bark lane covers the same span as the timeline it sits under. */
export const AUDIO_MARKERS_MAX_SPAN_MS = TIMELINE_MAX_SPAN_MS;

/** The waveform: one peak per bucket, at most an hour per request. */
export const AUDIO_WAVEFORM_BUCKET_MS = 100;
export const AUDIO_WAVEFORM_MAX_SPAN_MS = 3_600_000;

/** Label list requests span at most a week. */
export const AUDIO_LABELS_MAX_SPAN_MS = 7 * 24 * 3_600_000;

/** A label covers at most 10 minutes; a labelled span at most a day. */
export const AUDIO_LABEL_MAX_MS = 10 * 60_000;
export const AUDIO_LABEL_SPAN_MAX_MS = 24 * 3_600_000;
export const AUDIO_NOTE_MAX_LENGTH = 500;

/** "B" on the labelling page marks this long a manual bark at the playhead. */
export const AUDIO_MANUAL_BARK_MS = 1_000;

/** Clicking a bark marker seeks this long before the episode's start. */
export const BARK_PLAY_PREROLL_MS = 3_000;

/** Evaluation: manual labels closer than this merge into one episode. */
export const AUDIO_EVAL_MERGE_GAP_MS = 5_000;
/** Evaluation: an hour counts only with at least this much of it inside complete spans. */
export const AUDIO_EVAL_MIN_COVERED_MS = 30 * 60_000;
export const AUDIO_EVAL_DEFAULT_TOLERANCE_PCT = 20;
export const AUDIO_EVAL_DEFAULT_TOLERANCE_ABS = 1;

/** Score arrays are 0..255 per window (score · 255), at most this many windows. */
export const WINDOW_SCORES_MAX = 1_200;

const unit = z.number().min(0).max(1);
const dbfs = z.number().min(-200).max(0);
const note = z.string().max(AUDIO_NOTE_MAX_LENGTH);

export const barkKindSchema = z.enum(BARK_KINDS);
export const barkEndReasonSchema = z.enum(BARK_END_REASONS);
export const barkAttributionSchema = z.enum(BARK_ATTRIBUTIONS);
export const barkReviewSchema = z.enum(BARK_REVIEWS);
export const audioLabelKindSchema = z.enum(AUDIO_LABELS);
export const audioLabelSourceSchema = z.enum(AUDIO_LABEL_SOURCES);
export const audioCoverageStateSchema = z.enum(AUDIO_COVERAGE_STATES);
export const audioStateSchema = z.enum(AUDIO_STATES);

// ---------------------------------------------------------------------------------------------
// Settings (analytics.audio of GET/PATCH /api/settings, and per-camera overrides)

const threshold = z.number().min(0.05).max(0.99);

/** A detection threshold per kind (0.05..0.99). */
export const kindThresholdsSchema = z.strictObject({
  bark: threshold,
  howl: threshold,
  whine: threshold,
  growl: threshold,
});

/** Some of the kinds' thresholds (patches and per-camera overrides). */
export const kindThresholdsPatchSchema = kindThresholdsSchema.partial();

const kindList = z
  .array(barkKindSchema)
  .min(1)
  .refine((v) => new Set(v).size === v.length, "must not repeat kinds");

export const audioSettingsSchema = z.object({
  enabled: z.boolean(),
  thresholds: kindThresholdsSchema,
  /** Kinds that open episodes at all. */
  kinds: kindList,
  /** Windows quieter than this are not scored (the energy gate). */
  gateDbfs: z.number().min(-90).max(-10),
  /** A dog track within this many seconds of an episode can claim it. */
  attributionWindowS: z.number().int().min(1).max(30),
  /** Keep the footage around bark episodes for eventRetentionDays, like dog tracks. */
  protectBarkFootage: z.boolean(),
});

/** Partial; thresholds merge per kind (see mergeAnalyticsSettings in analytics.ts). */
export const audioSettingsPatchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    thresholds: kindThresholdsPatchSchema.optional(),
    kinds: kindList.optional(),
    gateDbfs: audioSettingsSchema.shape.gateDbfs.optional(),
    attributionWindowS: audioSettingsSchema.shape.attributionWindowS.optional(),
    protectBarkFootage: z.boolean().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one audio setting");

export type BarkKind = z.infer<typeof barkKindSchema>;
export type KindThresholds = z.infer<typeof kindThresholdsSchema>;
export type KindThresholdsPatch = z.infer<typeof kindThresholdsPatchSchema>;
export type AudioSettings = z.infer<typeof audioSettingsSchema>;
export type AudioSettingsPatch = z.infer<typeof audioSettingsPatchSchema>;

/** Built-in audio settings (a fresh object each call). */
export function defaultAudioSettings(): AudioSettings {
  return {
    enabled: true,
    thresholds: { bark: 0.35, howl: 0.3, whine: 0.3, growl: 0.3 },
    kinds: [...BARK_KINDS],
    gateDbfs: -50,
    attributionWindowS: 5,
    protectBarkFootage: false,
  };
}

/** `current` with `patch` applied; thresholds merge per kind. Validate the result. */
export function mergeAudioSettings(
  current: AudioSettings,
  patch: AudioSettingsPatch,
): AudioSettings {
  const next: AudioSettings = { ...current, thresholds: { ...current.thresholds } };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.kinds !== undefined) next.kinds = [...patch.kinds];
  if (patch.gateDbfs !== undefined) next.gateDbfs = patch.gateDbfs;
  if (patch.attributionWindowS !== undefined) next.attributionWindowS = patch.attributionWindowS;
  if (patch.protectBarkFootage !== undefined) next.protectBarkFootage = patch.protectBarkFootage;
  for (const kind of BARK_KINDS) {
    const value = patch.thresholds?.[kind];
    if (value !== undefined) next.thresholds[kind] = value;
  }
  return next;
}

// ---------------------------------------------------------------------------------------------
// Status (part of GET /api/analytics/status)

/** The daemon's audio health for one camera, as the server reports it. */
export const audioCameraHealthSchema = z.object({
  state: audioStateSchema,
  /** Median level of recent windows; null before the first chunk. */
  levelDbfs: dbfs.nullable(),
  /** Estimated noise floor. */
  floorDbfs: dbfs.nullable(),
  /** Share of windows that passed the energy gate. */
  gateOpenRatio: unit.nullable(),
  inferMsP95: z.number().min(0).nullable(),
  chunksDropped: countSchema,
  restarts: countSchema,
  /** The episode that is open now (database id), if any. */
  openEpisodeId: dbIdSchema.nullable(),
});

/** The audio tagger and bark head the daemon loaded. */
export const audioModelStatusSchema = z.object({
  name: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  headVersion: z.number().int().min(1).nullable(),
  /** Where the tagger runs; absent from servers before CUDA support. */
  ep: modelEpSchema.nullish(),
});

// ---------------------------------------------------------------------------------------------
// Episodes

/** Per-kind peak scores of an episode (dog: YAMNet's generic dog class). */
export const kindPeaksSchema = z.object({
  bark: unit,
  howl: unit,
  whine: unit,
  growl: unit,
  dog: unit,
});

const scoreArray = z.array(z.number().int().min(0).max(255)).max(WINDOW_SCORES_MAX);

/** Per-window scores (0..255 = score · 255) every hopMs from firstMs; all four the same length. */
export const windowScoresSchema = z
  .object({
    hopMs: z.number().int().min(1),
    firstMs: msSchema,
    bark: scoreArray,
    howl: scoreArray,
    whine: scoreArray,
    growl: scoreArray,
  })
  .refine(
    (s) => s.howl.length === s.bark.length && s.whine.length === s.bark.length,
    "score arrays must have the same length",
  )
  .refine((s) => s.growl.length === s.bark.length, "score arrays must have the same length");

export const barkEpisodeSummarySchema = z.object({
  id: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  /** null while the episode is open. */
  endMs: msSchema.nullable(),
  kind: barkKindSchema,
  /** The fields below stay null until the episode ended. */
  barkCount: countSchema.nullable(),
  confidence: unit.nullable(),
  peakScore: unit.nullable(),
  attribution: barkAttributionSchema,
  trackId: dbIdSchema.nullable(),
  attributionConfidence: unit.nullable(),
  review: barkReviewSchema,
  /** Another camera's louder episode of the same sound. */
  duplicateOfId: dbIdSchema.nullable(),
  clipStartMs: msSchema.nullable(),
  clipEndMs: msSchema.nullable(),
  endReason: barkEndReasonSchema.nullable(),
  /** The VLM's caption (phase 6); null or absent without one. Never hides or filters an episode. */
  caption: captionSummarySchema.nullish(),
});

export const audioLabelSchema = z.object({
  id: dbIdSchema,
  cameraId: cameraIdSchema,
  /** The episode this label reviews; null for manual labels (or after the episode was pruned). */
  episodeId: dbIdSchema.nullable(),
  startMs: msSchema,
  endMs: msSchema,
  label: audioLabelKindSchema,
  barkCount: countSchema.nullable(),
  source: audioLabelSourceSchema,
  note: z.string().nullable(),
  createdMs: msSchema,
  updatedMs: msSchema,
});

/** A dog track that could have made the sound, with its overlap (0..1) of the episode. */
export const barkCandidateSchema = z.object({
  trackId: dbIdSchema,
  cameraId: cameraIdSchema,
  overlap: unit,
});

export const barkEpisodeDetailSchema = barkEpisodeSummarySchema.extend({
  /** The fields below are null while the episode is open. */
  peaks: kindPeaksSchema.nullable(),
  scores: windowScoresSchema.nullable(),
  meanScore: unit.nullable(),
  peakMs: msSchema.nullable(),
  peakDbfs: dbfs.nullable(),
  windows: countSchema.nullable(),
  positiveWindows: countSchema.nullable(),
  /** e.g. "yamnet" or "tone". */
  tagger: z.string(),
  headVersion: z.number().int().min(1).nullable(),
  /** The episode this one continues (it hit max_duration and reopened). */
  continuationOfId: dbIdSchema.nullable(),
  label: audioLabelSchema.nullable(),
  candidates: z.array(barkCandidateSchema),
});

/** Opaque keyset cursor of the episode list: "<startMs>-<id>" of the last row of a page. */
export const episodeCursorSchema = z
  .string()
  .regex(/^\d{1,16}-\d{1,16}$/, "must be a cursor from a previous page");

export function encodeEpisodeCursor(row: { startMs: number; id: number }): string {
  return `${row.startMs}-${row.id}`;
}

/** The position a cursor encodes; null when it is not a valid cursor. */
export function decodeEpisodeCursor(cursor: string): { startMs: number; id: number } | null {
  if (!episodeCursorSchema.safeParse(cursor).success) return null;
  const [startMs, id] = cursor.split("-").map(Number) as [number, number];
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(id) || id < 1) return null;
  return { startMs, id };
}

function toAfterFrom(
  q: { from?: number | undefined; to?: number | undefined },
  ctx: z.RefinementCtx,
) {
  if (q.from !== undefined && q.to !== undefined && q.to <= q.from) {
    ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
  }
}

/**
 * Newest first, keyset paged on (startMs, id). from/to select episodes that START in [from, to).
 * Unknown query keys are stripped.
 */
export const episodesQuerySchema = z
  .object({
    cameraId: cameraIdSchema.optional(),
    from: queryMsSchema.optional(),
    to: queryMsSchema.optional(),
    kind: barkKindSchema.optional(),
    attribution: barkAttributionSchema.optional(),
    review: barkReviewSchema.optional(),
    cursor: episodeCursorSchema.optional(),
    limit: fromText(z.number().int().min(1).max(AUDIO_EPISODES_MAX_LIMIT)).default(
      AUDIO_EPISODES_DEFAULT_LIMIT,
    ),
  })
  .superRefine(toAfterFrom);

export const episodeListSchema = z.object({
  items: z.array(barkEpisodeSummarySchema),
  /** Pass as ?cursor for the next (older) page; null on the last page. */
  nextCursor: episodeCursorSchema.nullable(),
});

export const episodeParamsSchema = z.object({ episodeId: fromText(dbIdSchema) });

// ---------------------------------------------------------------------------------------------
// Markers (bark lane of the timeline) and waveform

export const audioMarkersQuerySchema = timeRangeQuerySchema(AUDIO_MARKERS_MAX_SPAN_MS);

/** Episodes, labels and audio coverage overlapping [from, to), oldest first. */
export const audioMarkersSchema = z.object({
  episodes: z.array(
    z.object({
      id: dbIdSchema,
      startMs: msSchema,
      endMs: msSchema.nullable(),
      kind: barkKindSchema,
      review: barkReviewSchema,
    }),
  ),
  labels: z.array(
    z.object({ id: dbIdSchema, startMs: msSchema, endMs: msSchema, label: audioLabelKindSchema }),
  ),
  coverage: z.array(
    z.object({ startMs: msSchema, endMs: msSchema, state: audioCoverageStateSchema }),
  ),
});

export const waveformQuerySchema = timeRangeQuerySchema(AUDIO_WAVEFORM_MAX_SPAN_MS);

/** One peak per bucketMs from firstMs: 0..255 (|sample| peak), -1 where nothing was recorded. */
export const waveformSchema = z.object({
  bucketMs: z.number().int().min(1),
  firstMs: msSchema,
  peaks: z
    .array(z.number().int().min(-1).max(255))
    .max(AUDIO_WAVEFORM_MAX_SPAN_MS / AUDIO_WAVEFORM_BUCKET_MS),
});

// ---------------------------------------------------------------------------------------------
// Labels

/**
 * The review an episode of `kind` gets from a label: the same kind confirms it, another dog kind
 * (or other_dog) corrects it, not_dog rejects it and unsure leaves it unreviewed.
 */
export function reviewForLabel(kind: BarkKind, label: AudioLabelKind): BarkReview {
  if (label === kind) return "confirmed";
  if (label === "not_dog") return "rejected";
  if (label === "unsure") return "unreviewed";
  return "corrected";
}

function labelTimes(
  v: { startMs?: number | undefined; endMs?: number | undefined },
  ctx: z.RefinementCtx,
  maxMs: number,
  allowEmpty: boolean,
) {
  if (v.startMs === undefined || v.endMs === undefined) return;
  if (allowEmpty ? v.endMs < v.startMs : v.endMs <= v.startMs) {
    ctx.addIssue({
      code: "custom",
      path: ["endMs"],
      message: allowEmpty ? "must not be before startMs" : "must be after startMs",
    });
  } else if (v.endMs - v.startMs > maxMs) {
    ctx.addIssue({
      code: "custom",
      path: ["endMs"],
      message: `must be at most ${maxMs / 60_000} minutes after startMs`,
    });
  }
}

export const audioLabelsQuerySchema = z
  .object({ cameraId: cameraIdSchema.optional(), from: queryMsSchema, to: queryMsSchema })
  .superRefine((q, ctx) => {
    if (q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    } else if (q.to - q.from > AUDIO_LABELS_MAX_SPAN_MS) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "range must be at most 7 days" });
    }
  });

export const audioLabelListSchema = z.array(audioLabelSchema);

/** With episodeId it upserts that episode's label (one per episode) and sets its review. */
export const audioLabelCreateSchema = z
  .strictObject({
    cameraId: cameraIdSchema,
    episodeId: dbIdSchema.optional(),
    startMs: msSchema,
    endMs: msSchema,
    label: audioLabelKindSchema,
    barkCount: countSchema.optional(),
    note: note.optional(),
  })
  .superRefine((v, ctx) => labelTimes(v, ctx, AUDIO_LABEL_MAX_MS, true));

/** The camera and episode of a label are fixed; null clears barkCount or note. */
export const audioLabelPatchSchema = z
  .strictObject({
    startMs: msSchema.optional(),
    endMs: msSchema.optional(),
    label: audioLabelKindSchema.optional(),
    barkCount: countSchema.nullable().optional(),
    note: note.nullable().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field")
  .superRefine((v, ctx) => labelTimes(v, ctx, AUDIO_LABEL_MAX_MS, true));

export const audioLabelParamsSchema = z.object({ labelId: fromText(dbIdSchema) });

// ---------------------------------------------------------------------------------------------
// Labelled spans (time a person reviewed completely; they pin the footage)

export const audioLabelSpanSchema = z.object({
  id: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  endMs: msSchema,
  /** Every episode inside was reviewed and every missed bark labelled. */
  complete: z.boolean(),
  /** Kept for the final evaluation: never tune on it. */
  heldOut: z.boolean(),
  note: z.string().nullable(),
  createdMs: msSchema,
  updatedMs: msSchema,
  /** Inside the span: episodes, the unreviewed ones among them, and labels. */
  counts: z.object({ episodes: countSchema, unreviewed: countSchema, labels: countSchema }),
});

export const audioLabelSpansQuerySchema = z.object({ cameraId: cameraIdSchema.optional() });

export const audioLabelSpanListSchema = z.array(audioLabelSpanSchema);

/** Overlapping spans of one camera merge into one. */
export const audioLabelSpanCreateSchema = z
  .strictObject({
    cameraId: cameraIdSchema,
    startMs: msSchema,
    endMs: msSchema,
    heldOut: z.boolean().optional(),
    note: note.optional(),
  })
  .superRefine((v, ctx) => labelTimes(v, ctx, AUDIO_LABEL_SPAN_MAX_MS, false));

/** complete: true answers 409 unreviewed_episodes while an episode inside is unreviewed. */
export const audioLabelSpanPatchSchema = z
  .strictObject({
    complete: z.boolean().optional(),
    heldOut: z.boolean().optional(),
    note: note.nullable().optional(),
    startMs: msSchema.optional(),
    endMs: msSchema.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field")
  .superRefine((v, ctx) => labelTimes(v, ctx, AUDIO_LABEL_SPAN_MAX_MS, false));

export const audioLabelSpanParamsSchema = z.object({ spanId: fromText(dbIdSchema) });

// ---------------------------------------------------------------------------------------------
// Evaluation

const boolText = z.preprocess(
  (value) => (value === "true" ? true : value === "false" ? false : value),
  z.boolean(),
);

/** "1,2,3" (or a single id) → [1, 2, 3]. */
const idListText = z.preprocess(
  (value) =>
    typeof value === "string" && /^\d{1,16}(,\d{1,16})*$/.test(value)
      ? value.split(",").map(Number)
      : value,
  z.array(dbIdSchema).min(1).max(1_000),
);

/** Either ?spanIds=1,2 or ?heldOut=true. Only complete spans count. */
export const audioEvaluationQuerySchema = z
  .object({
    spanIds: idListText.optional(),
    heldOut: boolText.optional(),
    tolerancePct: fromText(z.number().int().min(0).max(100)).default(
      AUDIO_EVAL_DEFAULT_TOLERANCE_PCT,
    ),
    toleranceAbs: fromText(z.number().int().min(0).max(1_000)).default(
      AUDIO_EVAL_DEFAULT_TOLERANCE_ABS,
    ),
    /** Skip episodes that duplicate another camera's. */
    dedupe: boolText.default(false),
  })
  .superRefine((q, ctx) => {
    if (q.spanIds === undefined && q.heldOut !== true) {
      ctx.addIssue({ code: "custom", path: ["spanIds"], message: "give spanIds or heldOut=true" });
    }
  });

const ratio = unit.nullable();

export const audioEvaluationSchema = z.object({
  /** UTC hours with at least AUDIO_EVAL_MIN_COVERED_MS inside complete spans, oldest first. */
  hours: z.array(
    z.object({
      cameraId: cameraIdSchema,
      hourStartMs: msSchema,
      coveredMs: msSchema,
      manualEpisodes: countSchema,
      detectedEpisodes: countSchema,
      manualBarks: countSchema,
      detectedBarks: countSchema,
      /** |detected - manual| episodes ≤ max(toleranceAbs, manual · tolerancePct / 100). */
      withinTolerance: z.boolean(),
    }),
  ),
  totals: z.object({
    hours: countSchema,
    hoursWithin: countSchema,
    manualEpisodes: countSchema,
    detectedEpisodes: countSchema,
    matched: countSchema,
    /** null when the denominator is 0. */
    precision: ratio,
    recall: ratio,
    f1: ratio,
    manualBarks: countSchema,
    detectedBarks: countSchema,
  }),
  /** Selected spans that were skipped because they are not complete. */
  incompleteSpans: countSchema,
  /** Unreviewed episodes inside the counted spans (0 for complete spans unless added later). */
  unreviewed: countSchema,
});

// ---------------------------------------------------------------------------------------------
// Dataset export (labels.csv + 16 kHz mono WAV clips under <data_dir>/exports)

export const audioExportRequestSchema = z.strictObject({
  spanIds: z.array(dbIdSchema).min(1).max(1_000),
});

export const exportJobIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "must be a job id");

export const audioExportStartedSchema = z.object({ jobId: exportJobIdSchema });

export const audioExportJobSchema = z.object({
  state: z.enum(["queued", "running", "done", "failed"]),
  /** The export directory, relative to the data dir (once done). */
  path: z.string().optional(),
  clips: countSchema.optional(),
  error: z.string().optional(),
});

export const audioExportParamsSchema = z.object({ jobId: exportJobIdSchema });

export type BarkEndReason = z.infer<typeof barkEndReasonSchema>;
export type BarkAttribution = z.infer<typeof barkAttributionSchema>;
export type BarkReview = z.infer<typeof barkReviewSchema>;
export type AudioLabelKind = z.infer<typeof audioLabelKindSchema>;
export type AudioLabelSource = z.infer<typeof audioLabelSourceSchema>;
export type AudioCoverageState = z.infer<typeof audioCoverageStateSchema>;
export type AudioState = z.infer<typeof audioStateSchema>;
export type AudioCameraHealth = z.infer<typeof audioCameraHealthSchema>;
export type AudioModelStatus = z.infer<typeof audioModelStatusSchema>;
export type KindPeaks = z.infer<typeof kindPeaksSchema>;
export type WindowScores = z.infer<typeof windowScoresSchema>;
export type BarkEpisodeSummary = z.infer<typeof barkEpisodeSummarySchema>;
export type BarkEpisodeDetail = z.infer<typeof barkEpisodeDetailSchema>;
export type BarkCandidate = z.infer<typeof barkCandidateSchema>;
export type EpisodesQuery = z.infer<typeof episodesQuerySchema>;
export type EpisodeList = z.infer<typeof episodeListSchema>;
export type AudioMarkers = z.infer<typeof audioMarkersSchema>;
export type Waveform = z.infer<typeof waveformSchema>;
export type AudioLabel = z.infer<typeof audioLabelSchema>;
export type AudioLabelsQuery = z.infer<typeof audioLabelsQuerySchema>;
export type AudioLabelCreate = z.infer<typeof audioLabelCreateSchema>;
export type AudioLabelPatch = z.infer<typeof audioLabelPatchSchema>;
export type AudioLabelSpan = z.infer<typeof audioLabelSpanSchema>;
export type AudioLabelSpanCreate = z.infer<typeof audioLabelSpanCreateSchema>;
export type AudioLabelSpanPatch = z.infer<typeof audioLabelSpanPatchSchema>;
export type AudioEvaluationQuery = z.infer<typeof audioEvaluationQuerySchema>;
export type AudioEvaluation = z.infer<typeof audioEvaluationSchema>;
export type AudioExportRequest = z.infer<typeof audioExportRequestSchema>;
export type AudioExportJob = z.infer<typeof audioExportJobSchema>;

export const audioRoutes = defineRoutes({
  episodes: {
    method: "GET",
    path: "/api/audio/episodes",
    query: episodesQuerySchema,
    response: episodeListSchema,
  },
  episode: {
    method: "GET",
    path: "/api/audio/episodes/:episodeId",
    params: episodeParamsSchema,
    response: barkEpisodeDetailSchema,
  },
  // Under /cameras/ like the analytics markers.
  markers: {
    method: "GET",
    path: "/api/audio/cameras/:cameraId/markers",
    params: cameraParamsSchema,
    query: audioMarkersQuerySchema,
    response: audioMarkersSchema,
  },
  waveform: {
    method: "GET",
    path: "/api/audio/cameras/:cameraId/waveform",
    params: cameraParamsSchema,
    query: waveformQuerySchema,
    response: waveformSchema,
  },
  labels: {
    method: "GET",
    path: "/api/audio/labels",
    query: audioLabelsQuerySchema,
    response: audioLabelListSchema,
  },
  createLabel: {
    method: "POST",
    path: "/api/audio/labels",
    body: audioLabelCreateSchema,
    response: audioLabelSchema,
    status: 201,
  },
  patchLabel: {
    method: "PATCH",
    path: "/api/audio/labels/:labelId",
    params: audioLabelParamsSchema,
    body: audioLabelPatchSchema,
    response: audioLabelSchema,
  },
  /** Deleting an episode's label resets the episode's review to unreviewed. */
  deleteLabel: {
    method: "DELETE",
    path: "/api/audio/labels/:labelId",
    params: audioLabelParamsSchema,
    status: 204,
  },
  labelSpans: {
    method: "GET",
    path: "/api/audio/label-spans",
    query: audioLabelSpansQuerySchema,
    response: audioLabelSpanListSchema,
  },
  createLabelSpan: {
    method: "POST",
    path: "/api/audio/label-spans",
    body: audioLabelSpanCreateSchema,
    response: audioLabelSpanSchema,
    status: 201,
  },
  patchLabelSpan: {
    method: "PATCH",
    path: "/api/audio/label-spans/:spanId",
    params: audioLabelSpanParamsSchema,
    body: audioLabelSpanPatchSchema,
    response: audioLabelSpanSchema,
  },
  /** Writes an audit_log row and releases the footage the span protected. */
  deleteLabelSpan: {
    method: "DELETE",
    path: "/api/audio/label-spans/:spanId",
    params: audioLabelSpanParamsSchema,
    status: 204,
  },
  evaluation: {
    method: "GET",
    path: "/api/audio/evaluation",
    query: audioEvaluationQuerySchema,
    response: audioEvaluationSchema,
  },
  startExport: {
    method: "POST",
    path: "/api/audio/export",
    body: audioExportRequestSchema,
    response: audioExportStartedSchema,
    status: 202,
  },
  exportJob: {
    method: "GET",
    path: "/api/audio/export/:jobId",
    params: audioExportParamsSchema,
    response: audioExportJobSchema,
  },
});

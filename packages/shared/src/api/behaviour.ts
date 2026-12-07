// Behaviour (phase 6, docs/phase6-design.md sections 2-3): pose keypoints, the behaviour head's
// segments (eating, digging, toileting), the user's behaviour labels, the review queue, the
// held-out evaluation and the training export. Browser safe: zod only. Behaviours are annotations:
// nothing here filters or hides a track or a bark.
import { z } from "zod";
import {
  cameraIdSchema,
  countSchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  msSchema,
  queryMsSchema,
} from "./common.js";

/** What the behaviour head detects (segments are only ever one of these). */
export const BEHAVIOURS = ["eating", "digging", "toileting"] as const;
/** The head's output classes. */
export const BEHAVIOUR_CLASSES = [...BEHAVIOURS, "other"] as const;
/** What the user can say about a window ("not_visible": the dog cannot be seen well enough). */
export const BEHAVIOUR_LABELS = [...BEHAVIOUR_CLASSES, "not_visible"] as const;
export const BEHAVIOUR_STATES = ["off", "no_head", "wrong_models", "ready"] as const;
/** Why a window is in the review queue. */
export const BEHAVIOUR_REVIEW_REASONS = ["vlm", "uncertain", "random"] as const;

/** AP-10K keypoint order of a pose (RTMPose-m AP-10K). */
export const POSE_KEYPOINT_NAMES = [
  "left_eye",
  "right_eye",
  "nose",
  "neck",
  "tail_root",
  "left_shoulder",
  "left_elbow",
  "left_front_paw",
  "right_shoulder",
  "right_elbow",
  "right_front_paw",
  "left_hip",
  "left_knee",
  "left_back_paw",
  "right_hip",
  "right_knee",
  "right_back_paw",
] as const;
export const POSE_KEYPOINTS = POSE_KEYPOINT_NAMES.length;

/** A behaviour label covers at most 10 minutes (same as packages/db). */
export const BEHAVIOUR_LABEL_MAX_MS = 600_000;
/** Segments and labels queries cover at most 31 days. */
export const BEHAVIOUR_MAX_SPAN_MS = 31 * 24 * 3_600_000;
export const BEHAVIOUR_REVIEW_DEFAULT_LIMIT = 20;
export const BEHAVIOUR_REVIEW_MAX_LIMIT = 100;

const unit = z.number().min(0).max(1);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const behaviourSchema = z.enum(BEHAVIOURS);
export const behaviourClassSchema = z.enum(BEHAVIOUR_CLASSES);
export const behaviourLabelKindSchema = z.enum(BEHAVIOUR_LABELS);
export const behaviourStateSchema = z.enum(BEHAVIOUR_STATES);
export const behaviourReviewReasonSchema = z.enum(BEHAVIOUR_REVIEW_REASONS);

/** One keypoint: [x, y] normalised to the frame, and the model's score. */
export const poseKeypointSchema = z.tuple([unit, unit, unit]);

/** A pose as the API returns it (protocol v5 Pose). */
export const poseSchema = z.object({
  model: z.string().min(1),
  keypoints: z.array(poseKeypointSchema).length(POSE_KEYPOINTS),
});

/** The head's probabilities per class (they sum to about 1). */
export const behaviourScoresSchema = z.object({
  eating: unit,
  digging: unit,
  toileting: unit,
  other: unit,
});

// ---------------------------------------------------------------------------------------------
// Settings (analytics.behaviour of GET/PATCH /api/settings)

export const behaviourSettingsSchema = z
  .object({
    /** Behaviour samples per second of a slow dog track (0: no behaviour sampling). */
    sampleHz: z.number().min(0).max(4),
    /** Global cap of behaviour samples per second over every camera. */
    maxPerSecond: z.number().min(0.1).max(20),
    /** Samples are pruned after this, except inside a behaviour label (training data). */
    sampleRetentionDays: z.number().int().min(1).max(365),
    /** A segment starts after enterWindows windows at or above enterScore ... */
    enterScore: unit,
    enterWindows: z.number().int().min(1).max(10),
    /** ... and ends at the first window below leaveScore. */
    leaveScore: unit,
  })
  .refine((s) => s.leaveScore <= s.enterScore, {
    path: ["leaveScore"],
    message: "leaveScore must not be above enterScore",
  });

export const behaviourSettingsPatchSchema = z
  .strictObject({
    sampleHz: z.number().min(0).max(4).optional(),
    maxPerSecond: z.number().min(0.1).max(20).optional(),
    sampleRetentionDays: z.number().int().min(1).max(365).optional(),
    enterScore: unit.optional(),
    enterWindows: z.number().int().min(1).max(10).optional(),
    leaveScore: unit.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one behaviour setting");

export type BehaviourSettings = z.infer<typeof behaviourSettingsSchema>;
export type BehaviourSettingsPatch = z.infer<typeof behaviourSettingsPatchSchema>;

/** Built-in behaviour settings (a fresh object each call). */
export function defaultBehaviourSettings(): BehaviourSettings {
  return {
    sampleHz: 2,
    maxPerSecond: 4,
    sampleRetentionDays: 7,
    enterScore: 0.7,
    enterWindows: 2,
    leaveScore: 0.5,
  };
}

/** `current` with `patch` applied. Validate the result (leaveScore <= enterScore). */
export function mergeBehaviourSettings(
  current: BehaviourSettings,
  patch: BehaviourSettingsPatch,
): BehaviourSettings {
  const next: BehaviourSettings = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) (next as Record<string, unknown>)[key] = value;
  }
  return next;
}

// ---------------------------------------------------------------------------------------------
// Status

/** GET /api/behaviour/status. */
export const behaviourStatusSchema = z.object({
  /** off: sampleHz 0 or no embedder; no_head: no head loaded; wrong_models: the head was
   * trained on another embedding or pose model; ready: scoring. */
  state: behaviourStateSchema,
  reason: z.string().nullable(),
  /** The loaded head; null without one. */
  head: z
    .object({
      sha256,
      classes: z.array(behaviourClassSchema).min(1),
      windowSteps: z.number().int().min(1).max(32),
      /** The trainedOn date of the head file (YYYY-MM-DD); null when it has none. */
      trainedOn: z.string().nullable(),
    })
    .nullable(),
  /** Windows scored in the last 10 minutes, per minute. */
  windowsPerMin: z.number().min(0),
  /** Windows waiting to be scored (including a backfill after a new head). */
  backlog: countSchema,
  /** Behaviour samples stored in the last 24 h. */
  samples24h: countSchema,
});

// ---------------------------------------------------------------------------------------------
// Segments

export const behaviourSegmentSchema = z.object({
  id: dbIdSchema,
  trackId: dbIdSchema,
  cameraId: cameraIdSchema,
  /** The track's effective identity (null unless it is one of the user's dogs). */
  dogId: dbIdSchema.nullable(),
  kind: behaviourSchema,
  startMs: msSchema,
  endMs: msSchema,
  confidence: unit,
});

function range(maxSpanMs: number) {
  return <T extends { from: number; to: number }>(q: T, ctx: z.RefinementCtx<T>) => {
    if (q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    } else if (q.to - q.from > maxSpanMs) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `range must be at most ${maxSpanMs / 86_400_000} days`,
      });
    }
  };
}

/** Segments overlapping [from, to), oldest first; optionally of one dog, camera or track. */
export const behaviourSegmentsQuerySchema = z
  .object({
    dogId: fromText(dbIdSchema).optional(),
    cameraId: cameraIdSchema.optional(),
    trackId: fromText(dbIdSchema).optional(),
    kind: behaviourSchema.optional(),
    from: queryMsSchema,
    to: queryMsSchema,
  })
  .superRefine(range(BEHAVIOUR_MAX_SPAN_MS));

export const behaviourSegmentListSchema = z.array(behaviourSegmentSchema);

// ---------------------------------------------------------------------------------------------
// Labels (the user's truth; a label pins the footage of its span)

export const behaviourLabelSchema = z.object({
  id: dbIdSchema,
  cameraId: cameraIdSchema,
  /** null for a label of the whole frame, or once the track was pruned. */
  trackId: dbIdSchema.nullable(),
  startMs: msSchema,
  endMs: msSchema,
  label: behaviourLabelKindSchema,
  source: z.literal("user"),
  createdMs: msSchema,
  updatedMs: msSchema,
});

function labelTimes<T extends { startMs?: number | undefined; endMs?: number | undefined }>(
  q: T,
  ctx: z.RefinementCtx<T>,
) {
  if (q.startMs === undefined || q.endMs === undefined) return;
  if (q.endMs <= q.startMs) {
    ctx.addIssue({ code: "custom", path: ["endMs"], message: "must be after startMs" });
  } else if (q.endMs - q.startMs > BEHAVIOUR_LABEL_MAX_MS) {
    ctx.addIssue({ code: "custom", path: ["endMs"], message: "a label covers at most 10 minutes" });
  }
}

export const behaviourLabelCreateSchema = z
  .strictObject({
    cameraId: cameraIdSchema,
    trackId: dbIdSchema.nullable().default(null),
    startMs: msSchema,
    endMs: msSchema,
    label: behaviourLabelKindSchema,
  })
  .superRefine(labelTimes);

/** The server checks the times against the stored row when only one of them changes. */
export const behaviourLabelPatchSchema = z
  .strictObject({
    startMs: msSchema.optional(),
    endMs: msSchema.optional(),
    label: behaviourLabelKindSchema.optional(),
  })
  .superRefine(labelTimes)
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field");

export const behaviourLabelParamsSchema = z.object({ labelId: fromText(dbIdSchema) });

/** Labels overlapping [from, to), oldest first. */
export const behaviourLabelsQuerySchema = z
  .object({
    cameraId: cameraIdSchema.optional(),
    trackId: fromText(dbIdSchema).optional(),
    from: queryMsSchema,
    to: queryMsSchema,
  })
  .superRefine(range(BEHAVIOUR_MAX_SPAN_MS));

export const behaviourLabelListSchema = z.array(behaviourLabelSchema);

// ---------------------------------------------------------------------------------------------
// Review queue (/behaviour/review)

export const behaviourReviewQuerySchema = z.object({
  cameraId: cameraIdSchema.optional(),
  limit: fromText(z.number().int().min(1).max(BEHAVIOUR_REVIEW_MAX_LIMIT)).default(
    BEHAVIOUR_REVIEW_DEFAULT_LIMIT,
  ),
});

/**
 * One candidate window. Inside a held-out identity span the item is blind: scores, caption and
 * dogId are null so the label is not biased (like the blind bark review).
 */
export const behaviourReviewItemSchema = z.object({
  trackId: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  endMs: msSchema,
  /** The dog's box at the window's middle, normalised to the frame. */
  box: z.object({ x: unit, y: unit, w: unit, h: unit }),
  reason: behaviourReviewReasonSchema,
  blind: z.boolean(),
  scores: behaviourScoresSchema.nullable(),
  caption: z.string().nullable(),
  dogId: dbIdSchema.nullable(),
});

export const behaviourReviewListSchema = z.object({
  items: z.array(behaviourReviewItemSchema),
  /** Candidates left after this page. */
  remaining: countSchema,
});

// ---------------------------------------------------------------------------------------------
// Evaluation (held-out spans) and export

export const behaviourClassMetricsSchema = z.object({
  kind: behaviourSchema,
  /** null when undefined (no predictions, or no labels of the class). */
  precision: unit.nullable(),
  recall: unit.nullable(),
  f1: unit.nullable(),
  /** Labelled windows of the class in the held-out spans. */
  support: countSchema,
});

export const behaviourEvaluationSchema = z.object({
  /** The head that was evaluated; null without one. */
  headSha: sha256.nullable(),
  computedMs: msSchema.nullable(),
  /** Held-out identity spans with behaviour labels. */
  spans: countSchema,
  /** Labelled windows compared. */
  windows: countSchema,
  classes: z.array(behaviourClassMetricsSchema),
});

/** POST /api/behaviour/export: a dataset directory under the data dir, never the repo. */
export const behaviourExportRequestSchema = z
  .strictObject({
    from: msSchema.optional(),
    to: msSchema.optional(),
    /** Include the VLM's weak labels (source "vlm"). */
    includeWeak: z.boolean().default(true),
  })
  .superRefine((q, ctx) => {
    if (q.from !== undefined && q.to !== undefined && q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    }
  });

export const behaviourExportResultSchema = z.object({
  /** Directory name under <data dir>/exports (no absolute path). */
  name: z.string().regex(/^behaviour-[0-9A-Za-z_-]+$/),
  windows: countSchema,
  userLabels: countSchema,
  weakLabels: countSchema,
  /** Windows left out because they fall inside a held-out identity span. */
  heldOutRefused: countSchema,
});

export type Behaviour = z.infer<typeof behaviourSchema>;
export type BehaviourClass = z.infer<typeof behaviourClassSchema>;
export type BehaviourLabelKind = z.infer<typeof behaviourLabelKindSchema>;
export type BehaviourState = z.infer<typeof behaviourStateSchema>;
export type BehaviourReviewReason = z.infer<typeof behaviourReviewReasonSchema>;
export type Pose = z.infer<typeof poseSchema>;
export type BehaviourScores = z.infer<typeof behaviourScoresSchema>;
export type BehaviourStatus = z.infer<typeof behaviourStatusSchema>;
export type BehaviourSegment = z.infer<typeof behaviourSegmentSchema>;
export type BehaviourSegmentsQuery = z.infer<typeof behaviourSegmentsQuerySchema>;
export type BehaviourLabel = z.infer<typeof behaviourLabelSchema>;
export type BehaviourLabelCreate = z.infer<typeof behaviourLabelCreateSchema>;
export type BehaviourLabelPatch = z.infer<typeof behaviourLabelPatchSchema>;
export type BehaviourLabelsQuery = z.infer<typeof behaviourLabelsQuerySchema>;
export type BehaviourReviewItem = z.infer<typeof behaviourReviewItemSchema>;
export type BehaviourReviewList = z.infer<typeof behaviourReviewListSchema>;
export type BehaviourClassMetrics = z.infer<typeof behaviourClassMetricsSchema>;
export type BehaviourEvaluation = z.infer<typeof behaviourEvaluationSchema>;
export type BehaviourExportRequest = z.infer<typeof behaviourExportRequestSchema>;
export type BehaviourExportResult = z.infer<typeof behaviourExportResultSchema>;

export const behaviourRoutes = defineRoutes({
  status: { method: "GET", path: "/api/behaviour/status", response: behaviourStatusSchema },
  segments: {
    method: "GET",
    path: "/api/behaviour/segments",
    query: behaviourSegmentsQuerySchema,
    response: behaviourSegmentListSchema,
  },
  labels: {
    method: "GET",
    path: "/api/behaviour/labels",
    query: behaviourLabelsQuerySchema,
    response: behaviourLabelListSchema,
  },
  createLabel: {
    method: "POST",
    path: "/api/behaviour/labels",
    body: behaviourLabelCreateSchema,
    response: behaviourLabelSchema,
    status: 201,
  },
  patchLabel: {
    method: "PATCH",
    path: "/api/behaviour/labels/:labelId",
    params: behaviourLabelParamsSchema,
    body: behaviourLabelPatchSchema,
    response: behaviourLabelSchema,
  },
  deleteLabel: {
    method: "DELETE",
    path: "/api/behaviour/labels/:labelId",
    params: behaviourLabelParamsSchema,
    status: 204,
  },
  review: {
    method: "GET",
    path: "/api/behaviour/review",
    query: behaviourReviewQuerySchema,
    response: behaviourReviewListSchema,
  },
  evaluation: {
    method: "GET",
    path: "/api/behaviour/evaluation",
    response: behaviourEvaluationSchema,
  },
  /** Admin only. Refuses windows inside held-out identity spans. */
  export: {
    method: "POST",
    path: "/api/behaviour/export",
    body: behaviourExportRequestSchema,
    response: behaviourExportResultSchema,
  },
});

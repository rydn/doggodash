// Identity (phase 4): the user's dogs, crop labelling for the identity gallery, per-track
// identities and corrections, labelled spans for the evaluation, the threshold sweep, the dataset
// export and the identity settings. Browser safe: zod only. This module imports nothing from
// analytics.ts (analytics.ts imports the settings and status parts from here), like audio.ts.
import { z } from "zod";
import {
  cameraIdSchema,
  countSchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  modelEpSchema,
  msSchema,
  queryMsSchema,
} from "./common.js";

/** What the user says a crop shows. dog needs a dogId; unsure and bad_crop keep it out of the gallery. */
export const IDENTITY_LABELS = ["dog", "not_ours", "unsure", "bad_crop"] as const;

export const POSTURES = ["lying", "sitting", "standing", "other"] as const;

/** Day (colour) and IR (greyscale) crops have separate galleries. */
export const LIGHTINGS = ["day", "ir"] as const;

export const EMBED_SOURCES = ["sub", "main"] as const;

/** The matcher's result for a track (pending: open track without an embedding yet). */
export const AUTO_IDENTITY_STATUSES = ["pending", "dog", "not_ours", "unknown"] as const;

/** A user's correction of a track's identity (mixed: the track holds more than one dog). */
export const IDENTITY_CORRECTIONS = ["dog", "not_ours", "mixed", "not_a_dog"] as const;

/** correction ?? auto. */
export const EFFECTIVE_IDENTITY_STATUSES = [
  "pending",
  "dog",
  "not_ours",
  "unknown",
  "mixed",
  "not_a_dog",
] as const;

/**
 * Why a track is unknown: gallery_incomplete (some active dog has no centroid for the lighting),
 * too_few_votes (fewer than minVotes confident embeddings), split (no class reached minShare).
 */
export const IDENTITY_REASONS = ["gallery_incomplete", "too_few_votes", "split"] as const;

/** Per-embedding vote of the matcher. */
export const IDENTITY_VOTES = ["dog", "not_ours", "unknown"] as const;

export const EMBED_STATES = ["off", "ready", "no_model", "error"] as const;

export const GALLERY_WARNINGS = [
  "no_dogs",
  "no_day_gallery",
  "no_ir_gallery",
  "dog_without_crops",
  "model_changed",
] as const;

/** Why a crop label was refused (PUT answers 400 with the code; the batch lists it). */
export const CROP_LABEL_REFUSALS = [
  "held_out_span",
  "not_found",
  "unknown_dog",
  "archived_dog",
] as const;

export const DOG_NAME_MAX_LENGTH = 40;
export const DOG_COLOR_PATTERN = /^#[0-9a-f]{6}$/;
/** The colour picker's presets; a new dog without a colour gets the first unused one. */
export const DOG_COLOR_PRESETS = [
  "#e4572e",
  "#2e86ab",
  "#f3a712",
  "#4caf50",
  "#9c27b0",
  "#795548",
  "#00acc1",
  "#e91e63",
] as const;

/** An identity span covers at most 8 days (a 7-day held-out week plus slack). */
export const IDENTITY_SPAN_MAX_MS = 8 * 24 * 3_600_000;
export const IDENTITY_NOTE_MAX_LENGTH = 500;

export const CROPS_DEFAULT_LIMIT = 60;
export const CROPS_MAX_LIMIT = 200;
export const CROP_LABEL_BATCH_MAX = 200;
export const REVIEW_DEFAULT_LIMIT = 50;
export const REVIEW_MAX_LIMIT = 200;
/** Crops shown per track on the review page. */
export const REVIEW_CROPS_PER_TRACK = 6;

/** Embedding vector length of DINOv2-S (and the fake embedder). */
export const EMBED_DIM = 384;

/**
 * A crop file path as the daemon reports it, relative to the crops dir:
 * <camera>/<YYYY-MM-DD>/<embedding uuid>.jpg. Anything else is stored as NULL.
 */
export const CROP_PATH_PATTERN = /^[A-Za-z0-9_-]+\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.jpg$/;

const unit = z.number().min(0).max(1);
/** Cosine similarity of normalised vectors. */
const similarity = z.number().min(-1).max(1);

export const identityLabelSchema = z.enum(IDENTITY_LABELS);
export const postureSchema = z.enum(POSTURES);
export const lightingSchema = z.enum(LIGHTINGS);
export const embedSourceSchema = z.enum(EMBED_SOURCES);
export const autoIdentityStatusSchema = z.enum(AUTO_IDENTITY_STATUSES);
export const identityCorrectionSchema = z.enum(IDENTITY_CORRECTIONS);
export const effectiveIdentityStatusSchema = z.enum(EFFECTIVE_IDENTITY_STATUSES);
export const identityReasonSchema = z.enum(IDENTITY_REASONS);
export const identityVoteSchema = z.enum(IDENTITY_VOTES);
export const embedStateSchema = z.enum(EMBED_STATES);
export const galleryWarningSchema = z.enum(GALLERY_WARNINGS);
export const cropLabelRefusalSchema = z.enum(CROP_LABEL_REFUSALS);

/** Normalised to the frame (same shape as analytics boxSchema; not imported to avoid a cycle). */
const boxSchema = z.object({ x: unit, y: unit, w: unit, h: unit });

/** `?flag=true|false` (or a boolean). */
const queryBool = z.preprocess(
  (value) => (value === "true" ? true : value === "false" ? false : value),
  z.boolean(),
);

/** `?ids=1,2,3` (or an array of numbers): distinct database ids. */
function queryIdList(max: number) {
  return z.preprocess(
    (value) =>
      typeof value === "string"
        ? value.split(",").map((s) => (/^\d{1,16}$/.test(s.trim()) ? Number(s.trim()) : s))
        : value,
    z
      .array(dbIdSchema)
      .min(1)
      .max(max)
      .refine((v) => new Set(v).size === v.length, "must not repeat ids"),
  );
}

/** `?values=0.4,0.5` (or an array): numbers in [min, max]. */
function queryNumberList(min: number, max: number) {
  return z.preprocess(
    (value) =>
      typeof value === "string"
        ? value.split(",").map((s) => (s.trim() === "" ? s : Number(s.trim())))
        : value,
    z.array(z.number().min(min).max(max)).min(1).max(20),
  );
}

function rangeRefine(
  v: { from?: number | undefined; to?: number | undefined },
  ctx: z.RefinementCtx,
  maxSpanMs?: number,
) {
  if (v.from !== undefined && v.to !== undefined) {
    if (v.to <= v.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    } else if (maxSpanMs !== undefined && v.to - v.from > maxSpanMs) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `range must be at most ${maxSpanMs / 3_600_000} hours`,
      });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Settings (analytics.identity of GET/PATCH /api/settings, and per-camera overrides)

/** When the daemon embeds a dog track's crop (dd-daemon EmbedSettings, protocol v4). */
export const embedSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  /** Interval during the first `burst` embeddings of a track. */
  intervalMs: z.number().int().min(250).max(60_000),
  steadyIntervalMs: z.number().int().min(1_000).max(600_000),
  stationaryIntervalMs: z.number().int().min(1_000).max(3_600_000),
  burst: z.number().int().min(0).max(50),
  maxPerTrack: z.number().int().min(1).max(500),
  /** Minimum box height in pixels of the frame the crop is cut from. */
  minCropPx: z.number().int().min(16).max(1024),
  /** Global cap over every camera. */
  maxPerSecond: z.number().min(0.1).max(20),
});

export const embedSettingsPatchSchema = embedSettingsSchema.partial();

export type EmbedSettings = z.infer<typeof embedSettingsSchema>;
export type EmbedSettingsPatch = z.infer<typeof embedSettingsPatchSchema>;

/** Built-in embed settings (a fresh object each call). */
export function defaultEmbedSettings(): EmbedSettings {
  return {
    enabled: true,
    intervalMs: 2_000,
    steadyIntervalMs: 10_000,
    stationaryIntervalMs: 30_000,
    burst: 5,
    maxPerTrack: 24,
    minCropPx: 64,
    maxPerSecond: 2,
  };
}

const identitySettingsShape = {
  /** Embeddings and identity matching on. */
  enabled: z.boolean(),
  /** An embedding votes for its best class when the similarity reaches minScore ... */
  minScore: unit,
  /** ... and beats the second best class by minMargin. */
  minMargin: unit,
  /** A track needs this many confident votes ... */
  minVotes: z.number().int().min(1).max(50),
  /** ... and its winning class this share of them. */
  minShare: z.number().min(0.5).max(1),
  /** Labelled crops a class needs per lighting before it has a centroid. */
  minGallery: z.number().int().min(1).max(100),
  /** Tracks corrected to a dog (or not ours) feed the gallery with their unlabelled crops. */
  galleryFromCorrections: z.boolean(),
  /** Activity thresholds in body lengths per second. */
  walkSpeed: z.number().min(0.05).max(10),
  runSpeed: z.number().min(0.1).max(30),
  minSegmentMs: z.number().int().min(0).max(60_000),
  /** Playing: centre distance at most closeBl body lengths ... */
  closeBl: z.number().min(0.1).max(10),
  /** ... with a relative speed of at least relSpeedBl body lengths per second. */
  relSpeedBl: z.number().min(0.1).max(10),
  minPlayMs: z.number().int().min(0).max(120_000),
  /** Zone visits of one dog merge across gaps up to this long. */
  visitGapMs: z.number().int().min(0).max(600_000),
  /** A visit counts as a transition from the previous zone within this long. */
  transitionGapMs: z.number().int().min(0).max(3_600_000),
  /** The evaluation passes at this headline accuracy. */
  evalTarget: z.number().min(0.5).max(1),
  embed: embedSettingsSchema,
};

export const identitySettingsSchema = z
  .object(identitySettingsShape)
  .refine((s) => s.runSpeed > s.walkSpeed, {
    path: ["runSpeed"],
    message: "runSpeed must be above walkSpeed",
  });

/** Partial; embed merges key by key (see mergeIdentitySettings). */
export const identitySettingsPatchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    minScore: unit.optional(),
    minMargin: unit.optional(),
    minVotes: identitySettingsShape.minVotes.optional(),
    minShare: identitySettingsShape.minShare.optional(),
    minGallery: identitySettingsShape.minGallery.optional(),
    galleryFromCorrections: z.boolean().optional(),
    walkSpeed: identitySettingsShape.walkSpeed.optional(),
    runSpeed: identitySettingsShape.runSpeed.optional(),
    minSegmentMs: identitySettingsShape.minSegmentMs.optional(),
    closeBl: identitySettingsShape.closeBl.optional(),
    relSpeedBl: identitySettingsShape.relSpeedBl.optional(),
    minPlayMs: identitySettingsShape.minPlayMs.optional(),
    visitGapMs: identitySettingsShape.visitGapMs.optional(),
    transitionGapMs: identitySettingsShape.transitionGapMs.optional(),
    evalTarget: identitySettingsShape.evalTarget.optional(),
    embed: embedSettingsPatchSchema.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one identity setting");

export type IdentitySettings = z.infer<typeof identitySettingsSchema>;
export type IdentitySettingsPatch = z.infer<typeof identitySettingsPatchSchema>;

/** Built-in identity settings (a fresh object each call); the single source of the defaults. */
export function defaultIdentitySettings(): IdentitySettings {
  return {
    enabled: true,
    minScore: 0.5,
    minMargin: 0.05,
    minVotes: 2,
    minShare: 0.6,
    minGallery: 3,
    galleryFromCorrections: true,
    walkSpeed: 0.3,
    runSpeed: 2.0,
    minSegmentMs: 3_000,
    closeBl: 2.0,
    relSpeedBl: 1.0,
    minPlayMs: 4_000,
    visitGapMs: 30_000,
    transitionGapMs: 120_000,
    evalTarget: 0.9,
    embed: defaultEmbedSettings(),
  };
}

/** `current` with `patch` applied; embed merges key by key. Validate the result. */
export function mergeIdentitySettings(
  current: IdentitySettings,
  patch: IdentitySettingsPatch,
): IdentitySettings {
  const { embed, ...rest } = patch;
  const next: IdentitySettings = { ...current, embed: { ...current.embed } };
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined) (next as Record<string, unknown>)[key] = value;
  }
  if (embed) {
    for (const [key, value] of Object.entries(embed)) {
      if (value !== undefined) (next.embed as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

// ---------------------------------------------------------------------------------------------
// Status (analytics status `embed`)

/** The daemon's pose model (phase 6): ready, no_model (file missing), wrong_model (sha256
 * mismatch, pose disabled) or error. Embeddings continue in every state. */
export const POSE_STATES = ["ready", "no_model", "wrong_model", "error"] as const;

export const poseStatusSchema = z.object({
  state: z.enum(POSE_STATES),
  reason: z.string().nullable(),
  /** "rtmpose-m-ap10k:<sha12>" or "fake"; null without a loaded model. */
  model: z.string().nullable(),
  /** Where the pose model runs; absent from servers before CUDA support. */
  ep: modelEpSchema.nullish(),
  inferP50Ms: z.number().min(0).nullable(),
  inferP95Ms: z.number().min(0).nullable(),
  errors: countSchema,
});

export const embedStatusSchema = z.object({
  state: embedStateSchema,
  /** Why the state is not "ready" (never paths with secrets). */
  reason: z.string().nullable(),
  /** "dinov2-s:<sha12>" or "fake"; null without a loaded embedder. */
  model: z.string().nullable(),
  /** Where the embedder runs; absent from servers before CUDA support. */
  ep: modelEpSchema.nullish(),
  postureHead: z.boolean(),
  inferP50Ms: z.number().min(0).nullable(),
  inferP95Ms: z.number().min(0).nullable(),
  queued: countSchema,
  embedded: countSchema,
  dropped: countSchema,
  cropWriteErrors: countSchema,
  /** The pose model (phase 6); null or absent without one (or from servers before phase 6). */
  pose: poseStatusSchema.nullish(),
  /** Behaviour samples waiting for, and dropped by, the embed thread (phase 6; absent: 0). */
  behaviourQueued: countSchema.optional(),
  behaviourDropped: countSchema.optional(),
});

// ---------------------------------------------------------------------------------------------
// Dogs

const dogName = z
  .string()
  .trim()
  .min(1)
  .max(DOG_NAME_MAX_LENGTH)
  .regex(/^[^\p{Cc}]*$/u, "must not contain control characters");
export const dogColorSchema = z.string().regex(DOG_COLOR_PATTERN, "must be #rrggbb (lowercase)");

export const dogSchema = z.object({
  id: dbIdSchema,
  name: z.string(),
  color: dogColorSchema,
  sortOrder: countSchema,
  /** Archived dogs leave the gallery and the labelling keys; their history stays. */
  archived: z.boolean(),
  createdMs: msSchema,
});

/** Active dogs first, then by sortOrder and id. */
export const dogListSchema = z.object({ dogs: z.array(dogSchema) });

/** 409 duplicate_name when an active dog has the name (case-insensitive). */
export const dogCreateSchema = z.strictObject({
  name: dogName,
  color: dogColorSchema.optional(),
});

export const dogPatchSchema = z
  .strictObject({
    name: dogName.optional(),
    color: dogColorSchema.optional(),
    sortOrder: countSchema.optional(),
    archived: z.boolean().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field");

export const dogParamsSchema = z.object({ dogId: fromText(dbIdSchema) });

// ---------------------------------------------------------------------------------------------
// Crops (labelling)

export const postureProbsSchema = z.object({
  lying: unit,
  sitting: unit,
  standing: unit,
  other: unit,
});

/** A crop's label: identity and posture are independent (either may be null, not both). */
export const cropLabelSchema = z.object({
  identity: identityLabelSchema.nullable(),
  /** Set exactly when identity is "dog". */
  dogId: dbIdSchema.nullable(),
  posture: postureSchema.nullable(),
});

/** The matcher's vote for one crop against the current gallery. */
export const cropPredictionSchema = z.object({
  vote: identityVoteSchema,
  /** The dog voted for (vote "dog"), else null. */
  dogId: dbIdSchema.nullable(),
  /** Similarity to the best class and the best other class (-1 when there is none). */
  s1: similarity,
  s2: similarity,
});

export const cropSchema = z.object({
  /** track_embeddings.id. */
  embeddingId: dbIdSchema,
  trackId: dbIdSchema,
  cameraId: cameraIdSchema,
  tsMs: msSchema,
  lighting: lightingSchema,
  /** Box height in pixels of the frame the crop was cut from. */
  pxH: countSchema,
  source: embedSourceSchema,
  box: boxSchema,
  /** null when the lighting's gallery is not decisive or the crop's model is not current. */
  prediction: cropPredictionSchema.nullable(),
  label: cropLabelSchema.nullable(),
  /** Inside a held-out span: cannot be labelled (returned only with status=all). */
  heldOut: z.boolean(),
  /** False once the JPEG was pruned or never written. */
  hasImage: z.boolean(),
});

export const cropStatusFilterSchema = z.enum(["unlabelled", "labelled", "all"]);
/**
 * spread: round-robin over tracks, newest tracks first (a page covers many tracks);
 * uncertain: smallest margin first (active learning); time: newest first.
 */
export const cropOrderSchema = z.enum(["spread", "uncertain", "time"]);

/** Opaque cursor of a crop page (its format depends on the order). */
export const opaqueCursorSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_.:~-]+$/, "must be a cursor from a previous page");

export const cropsQuerySchema = z
  .object({
    cameraId: cameraIdSchema.optional(),
    from: queryMsSchema.optional(),
    to: queryMsSchema.optional(),
    lighting: lightingSchema.optional(),
    status: cropStatusFilterSchema.default("unlabelled"),
    order: cropOrderSchema.default("spread"),
    trackId: fromText(dbIdSchema).optional(),
    cursor: opaqueCursorSchema.optional(),
    limit: fromText(z.number().int().min(1).max(CROPS_MAX_LIMIT)).default(CROPS_DEFAULT_LIMIT),
  })
  .superRefine((q, ctx) => rangeRefine(q, ctx));

export const cropListSchema = z.object({
  items: z.array(cropSchema),
  /** Pass as ?cursor for the next page; null on the last page. */
  nextCursor: opaqueCursorSchema.nullable(),
});

export const cropParamsSchema = z.object({ embeddingId: fromText(dbIdSchema) });

const cropLabelFields = {
  /** null clears the identity label (posture may stay). */
  identity: identityLabelSchema.nullable(),
  /** Required for identity "dog", refused otherwise. */
  dogId: dbIdSchema.nullable().optional(),
  /** Omitted: keep the current posture label; null clears it. */
  posture: postureSchema.nullable().optional(),
};

function cropLabelRefine(
  v: { identity: string | null; dogId?: number | null | undefined },
  ctx: z.RefinementCtx,
) {
  const hasDog = v.dogId !== undefined && v.dogId !== null;
  if (v.identity === "dog" && !hasDog) {
    ctx.addIssue({ code: "custom", path: ["dogId"], message: "is required for identity dog" });
  } else if (v.identity !== "dog" && hasDog) {
    ctx.addIssue({ code: "custom", path: ["dogId"], message: "only goes with identity dog" });
  }
}

/**
 * PUT replaces the identity label. 400 held_out_span inside a held-out span; 400 archived_dog
 * or unknown_dog for such a dogId. A label left with neither identity nor posture is deleted.
 */
export const cropLabelRequestSchema = z
  .strictObject(cropLabelFields)
  .superRefine((v, ctx) => cropLabelRefine(v, ctx));

/** Label many crops at once (e.g. a whole track); refused items are listed, the rest applied. */
export const cropLabelBatchSchema = z.strictObject({
  items: z
    .array(
      z
        .strictObject({ embeddingId: dbIdSchema, ...cropLabelFields })
        .superRefine((v, ctx) => cropLabelRefine(v, ctx)),
    )
    .min(1)
    .max(CROP_LABEL_BATCH_MAX),
});

export const cropLabelBatchResultSchema = z.object({
  updated: countSchema,
  refused: z.array(z.object({ embeddingId: dbIdSchema, code: cropLabelRefusalSchema })),
});

// ---------------------------------------------------------------------------------------------
// Track identities and corrections

/** Confident votes of a track's embeddings (dogs keyed by dog id). */
export const identityVotesSchema = z.object({
  dogs: z.record(z.string().regex(/^\d{1,16}$/), countSchema),
  notOurs: countSchema,
  unknown: countSchema,
  total: countSchema,
});

/** The short form carried by track summaries (analytics). */
export const trackIdentitySummarySchema = z.object({
  status: effectiveIdentityStatusSchema,
  /** Set exactly when status is "dog". */
  dogId: dbIdSchema.nullable(),
  /** The status comes from a user's correction. */
  corrected: z.boolean(),
});

export const trackIdentityEmbeddingSchema = z.object({
  embeddingId: dbIdSchema,
  tsMs: msSchema,
  lighting: lightingSchema,
  source: embedSourceSchema,
  /** Against the current gallery (null like Crop.prediction). */
  prediction: cropPredictionSchema.nullable(),
  posture: postureProbsSchema.nullable(),
  label: cropLabelSchema.nullable(),
  hasImage: z.boolean(),
});

export const trackIdentitySchema = z.object({
  trackId: dbIdSchema,
  auto: z.object({
    status: autoIdentityStatusSchema,
    dogId: dbIdSchema.nullable(),
    /** Winning share of the confident votes; null unless status is dog or not_ours. */
    confidence: unit.nullable(),
    votes: identityVotesSchema.nullable(),
    /** The gallery revision it was computed with; null before the first computation. */
    galleryRev: countSchema.nullable(),
    reason: identityReasonSchema.nullable(),
    computedMs: msSchema.nullable(),
  }),
  correction: z
    .object({ kind: identityCorrectionSchema, dogId: dbIdSchema.nullable(), correctedMs: msSchema })
    .nullable(),
  effective: z.object({ status: effectiveIdentityStatusSchema, dogId: dbIdSchema.nullable() }),
  /** Oldest first. */
  embeddings: z.array(trackIdentityEmbeddingSchema),
  /** The track starts inside a held-out span: its correction is ground truth, never gallery input. */
  heldOut: z.boolean(),
});

export const trackIdentityParamsSchema = z.object({ trackId: fromText(dbIdSchema) });

/** Never touches the auto identity; DELETE reverts the track to it. */
export const trackCorrectionRequestSchema = z
  .strictObject({ kind: identityCorrectionSchema, dogId: dbIdSchema.optional() })
  .superRefine((v, ctx) => {
    if (v.kind === "dog" && v.dogId === undefined) {
      ctx.addIssue({ code: "custom", path: ["dogId"], message: "is required for kind dog" });
    } else if (v.kind !== "dog" && v.dogId !== undefined) {
      ctx.addIssue({ code: "custom", path: ["dogId"], message: "only goes with kind dog" });
    }
  });

// ---------------------------------------------------------------------------------------------
// Gallery

/** A gallery class: a dog id or "not_ours". */
export const galleryClassSchema = z.union([dbIdSchema, z.literal("not_ours")]);

export const gallerySchema = z.object({
  /** Increments with every rebuild. */
  rev: countSchema,
  /** The embedder model the gallery is built for; null before the daemon's first hello. */
  model: z.string().nullable(),
  /** One row per active dog (sortOrder) and one for not_ours. */
  perDog: z.array(
    z.object({
      dogId: galleryClassSchema,
      day: countSchema,
      ir: countSchema,
      /** Mean similarity of the class's crops to their own centroid; null without a centroid. */
      cohesion: similarity.nullable(),
    }),
  ),
  /** Every active dog has a centroid in the lighting (else its tracks stay unknown). */
  decisive: z.object({ day: z.boolean(), ir: z.boolean() }),
  warnings: z.array(galleryWarningSchema),
});

// ---------------------------------------------------------------------------------------------
// Identity spans (ground truth for the evaluation; held-out spans are never tuned on)

const spanNote = z.string().max(IDENTITY_NOTE_MAX_LENGTH);

export const identitySpanSchema = z.object({
  id: dbIdSchema,
  /** null: every camera. */
  cameraId: cameraIdSchema.nullable(),
  startMs: msSchema,
  endMs: msSchema,
  /** Every dog track inside has a correction (truth). */
  complete: z.boolean(),
  /** Kept for the final evaluation: never in the gallery, the sweep or the export. */
  heldOut: z.boolean(),
  note: z.string().nullable(),
  createdMs: msSchema,
  updatedMs: msSchema,
  /** Dog-group tracks starting inside, those with a correction, and crop labels inside. */
  counts: z.object({ tracks: countSchema, labelled: countSchema, cropLabels: countSchema }),
});

export const identitySpanListSchema = z.array(identitySpanSchema);

function spanTimes(
  v: { startMs?: number | undefined; endMs?: number | undefined },
  ctx: z.RefinementCtx,
) {
  if (v.startMs === undefined || v.endMs === undefined) return;
  if (v.endMs <= v.startMs) {
    ctx.addIssue({ code: "custom", path: ["endMs"], message: "must be after startMs" });
  } else if (v.endMs - v.startMs > IDENTITY_SPAN_MAX_MS) {
    ctx.addIssue({ code: "custom", path: ["endMs"], message: "a span covers at most 8 days" });
  }
}

/** Overlapping spans are allowed. */
export const identitySpanCreateSchema = z
  .strictObject({
    cameraId: cameraIdSchema.nullable().default(null),
    startMs: msSchema,
    endMs: msSchema,
    complete: z.boolean().default(false),
    heldOut: z.boolean().default(false),
    note: spanNote.nullable().default(null),
  })
  .superRefine((v, ctx) => spanTimes(v, ctx));

export const identitySpanPatchSchema = z
  .strictObject({
    cameraId: cameraIdSchema.nullable().optional(),
    startMs: msSchema.optional(),
    endMs: msSchema.optional(),
    complete: z.boolean().optional(),
    heldOut: z.boolean().optional(),
    note: spanNote.nullable().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field")
  .superRefine((v, ctx) => spanTimes(v, ctx));

export const identitySpanParamsSchema = z.object({ spanId: fromText(dbIdSchema) });

/** 409 held_out_complete for a complete held-out span unless force=true. */
export const identitySpanDeleteQuerySchema = z.object({ force: queryBool.default(false) });

// ---------------------------------------------------------------------------------------------
// Review (blind labelling of a span's tracks)

export const reviewQuerySchema = z.object({
  spanId: fromText(dbIdSchema),
  cursor: opaqueCursorSchema.optional(),
  limit: fromText(z.number().int().min(1).max(REVIEW_MAX_LIMIT)).default(REVIEW_DEFAULT_LIMIT),
});

export const reviewItemSchema = z.object({
  trackId: dbIdSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  /** null while the track is open. */
  endMs: msSchema.nullable(),
  /** Up to REVIEW_CROPS_PER_TRACK embedding ids spread over the track. */
  crops: z.array(dbIdSchema).max(REVIEW_CROPS_PER_TRACK),
  /** The track's thumbnail route when it has no crops. */
  thumbnailUrl: z.string().startsWith("/api/").nullable(),
  /** The user's correction. */
  truth: z.object({ kind: identityCorrectionSchema, dogId: dbIdSchema.nullable() }).nullable(),
  /** OMITTED when the span is held out (blind review). */
  prediction: z
    .object({
      status: autoIdentityStatusSchema,
      dogId: dbIdSchema.nullable(),
      confidence: unit.nullable(),
    })
    .optional(),
});

/** Dog-group tracks starting in the span, oldest first. */
export const reviewListSchema = z.object({
  heldOut: z.boolean(),
  items: z.array(reviewItemSchema),
  nextCursor: opaqueCursorSchema.nullable(),
  counts: z.object({ tracks: countSchema, labelled: countSchema }),
});

// ---------------------------------------------------------------------------------------------
// Evaluation and the threshold sweep

/** spanIds (complete spans) or heldOut=true (every complete held-out span). */
export const identityEvaluationQuerySchema = z
  .object({
    spanIds: queryIdList(100).optional(),
    heldOut: queryBool.optional(),
  })
  .superRefine((q, ctx) => {
    if ((q.spanIds === undefined) === (q.heldOut !== true)) {
      ctx.addIssue({
        code: "custom",
        path: ["spanIds"],
        message: "give either spanIds or heldOut=true",
      });
    }
  });

const accuracy = unit.nullable();

/** A confusion-matrix row/column: a dog id, "not_ours" or (predictions only) "unknown". */
export const evaluationClassSchema = z.union([
  dbIdSchema,
  z.literal("not_ours"),
  z.literal("unknown"),
]);

export const EMBEDDING_COUNT_BUCKETS = ["0", "1", "2-4", "5+"] as const;

export const identityEvaluationSchema = z.object({
  spanIds: z.array(dbIdSchema),
  /** Tracks with truth dog or not_ours. */
  n: countSchema,
  excluded: z.object({ mixed: countSchema, notADog: countSchema, unlabelled: countSchema }),
  /** correct / n; unknown counts as wrong (strict). null when n is 0. */
  accuracy,
  /** Share of tracks with a non-unknown prediction. */
  coverage: accuracy,
  /** Accuracy over the identified (non-unknown) tracks. */
  accuracyIdentified: accuracy,
  perClass: z.array(
    z.object({
      class: galleryClassSchema,
      support: countSchema,
      precision: accuracy,
      recall: accuracy,
    }),
  ),
  /** matrix[i][j]: tracks of truth labels[i] predicted as labels[j]. */
  confusion: z.object({
    labels: z.array(evaluationClassSchema),
    matrix: z.array(z.array(countSchema)),
  }),
  /** By the majority lighting of a track's embeddings ("none": no embeddings). */
  byLighting: z.array(
    z.object({ lighting: z.enum(["day", "ir", "none"]), n: countSchema, accuracy }),
  ),
  byEmbeddings: z.array(
    z.object({ bucket: z.enum(EMBEDDING_COUNT_BUCKETS), n: countSchema, accuracy }),
  ),
  galleryRev: countSchema,
  thresholds: z.object({
    minScore: unit,
    minMargin: unit,
    minVotes: z.number().int().min(1),
    minShare: unit,
  }),
  target: unit,
  /** accuracy >= target. */
  pass: z.boolean(),
});

/** Optional grid override (comma lists); the default grid is the server's. */
export const identityTuningQuerySchema = z.object({
  minScore: queryNumberList(0, 1).optional(),
  minMargin: queryNumberList(0, 1).optional(),
});

export const tuningRowSchema = z.object({
  minScore: unit,
  minMargin: unit,
  accuracy,
  coverage: accuracy,
  n: countSchema,
});

/** Leave-one-out sweep over non-held-out tracks with a correction. */
export const identityTuningSchema = z.object({
  rows: z.array(tuningRowSchema),
  /** Highest accuracy (ties: higher coverage); null when n is 0. */
  best: tuningRowSchema.nullable(),
  n: countSchema,
});

// ---------------------------------------------------------------------------------------------
// Dataset export (embeddings.jsonl + crops/*.jpg under <data_dir>/exports)

/** spanIds or from/to; 400 held_out_span when the selection touches a held-out span. */
export const identityExportRequestSchema = z
  .strictObject({
    spanIds: z.array(dbIdSchema).min(1).max(100).optional(),
    from: msSchema.optional(),
    to: msSchema.optional(),
  })
  .superRefine((v, ctx) => {
    const range = v.from !== undefined || v.to !== undefined;
    if ((v.spanIds !== undefined) === range) {
      ctx.addIssue({
        code: "custom",
        path: ["spanIds"],
        message: "give either spanIds or from/to",
      });
    } else if (range && (v.from === undefined || v.to === undefined)) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "from and to go together" });
    } else rangeRefine(v, ctx);
  });

export const identityExportResultSchema = z.object({
  /** The export directory, relative to the data dir. */
  path: z.string(),
  crops: countSchema,
  labelled: countSchema,
});

// ---------------------------------------------------------------------------------------------

export type IdentityLabel = z.infer<typeof identityLabelSchema>;
export type Posture = z.infer<typeof postureSchema>;
export type Lighting = z.infer<typeof lightingSchema>;
export type EmbedSource = z.infer<typeof embedSourceSchema>;
export type AutoIdentityStatus = z.infer<typeof autoIdentityStatusSchema>;
export type IdentityCorrection = z.infer<typeof identityCorrectionSchema>;
export type EffectiveIdentityStatus = z.infer<typeof effectiveIdentityStatusSchema>;
export type IdentityReason = z.infer<typeof identityReasonSchema>;
export type IdentityVote = z.infer<typeof identityVoteSchema>;
export type EmbedState = z.infer<typeof embedStateSchema>;
export type EmbedStatus = z.infer<typeof embedStatusSchema>;
export type GalleryWarning = z.infer<typeof galleryWarningSchema>;
export type CropLabelRefusal = z.infer<typeof cropLabelRefusalSchema>;
export type Dog = z.infer<typeof dogSchema>;
export type DogList = z.infer<typeof dogListSchema>;
export type DogCreate = z.infer<typeof dogCreateSchema>;
export type DogPatch = z.infer<typeof dogPatchSchema>;
export type PostureProbs = z.infer<typeof postureProbsSchema>;
export type CropLabel = z.infer<typeof cropLabelSchema>;
export type CropPrediction = z.infer<typeof cropPredictionSchema>;
export type Crop = z.infer<typeof cropSchema>;
export type CropsQuery = z.infer<typeof cropsQuerySchema>;
export type CropList = z.infer<typeof cropListSchema>;
export type CropLabelRequest = z.infer<typeof cropLabelRequestSchema>;
export type CropLabelBatch = z.infer<typeof cropLabelBatchSchema>;
export type CropLabelBatchResult = z.infer<typeof cropLabelBatchResultSchema>;
export type IdentityVotes = z.infer<typeof identityVotesSchema>;
export type TrackIdentitySummary = z.infer<typeof trackIdentitySummarySchema>;
export type TrackIdentityEmbedding = z.infer<typeof trackIdentityEmbeddingSchema>;
export type TrackIdentity = z.infer<typeof trackIdentitySchema>;
export type TrackCorrectionRequest = z.infer<typeof trackCorrectionRequestSchema>;
export type GalleryClass = z.infer<typeof galleryClassSchema>;
export type Gallery = z.infer<typeof gallerySchema>;
export type IdentitySpan = z.infer<typeof identitySpanSchema>;
export type IdentitySpanCreate = z.infer<typeof identitySpanCreateSchema>;
export type IdentitySpanPatch = z.infer<typeof identitySpanPatchSchema>;
export type ReviewQuery = z.infer<typeof reviewQuerySchema>;
export type ReviewItem = z.infer<typeof reviewItemSchema>;
export type ReviewList = z.infer<typeof reviewListSchema>;
export type IdentityEvaluationQuery = z.infer<typeof identityEvaluationQuerySchema>;
export type EvaluationClass = z.infer<typeof evaluationClassSchema>;
export type IdentityEvaluation = z.infer<typeof identityEvaluationSchema>;
export type IdentityTuningQuery = z.infer<typeof identityTuningQuerySchema>;
export type TuningRow = z.infer<typeof tuningRowSchema>;
export type IdentityTuning = z.infer<typeof identityTuningSchema>;
export type IdentityExportRequest = z.infer<typeof identityExportRequestSchema>;
export type IdentityExportResult = z.infer<typeof identityExportResultSchema>;

export const identityRoutes = defineRoutes({
  dogs: { method: "GET", path: "/api/dogs", response: dogListSchema },
  createDog: {
    method: "POST",
    path: "/api/dogs",
    body: dogCreateSchema,
    response: dogSchema,
    status: 201,
  },
  patchDog: {
    method: "PATCH",
    path: "/api/dogs/:dogId",
    params: dogParamsSchema,
    body: dogPatchSchema,
    response: dogSchema,
  },
  crops: {
    method: "GET",
    path: "/api/identity/crops",
    query: cropsQuerySchema,
    response: cropListSchema,
  },
  /** The file path comes from the database row (under the crops dir), never from the URL. */
  cropImage: {
    method: "GET",
    path: "/api/identity/crops/:embeddingId/image",
    params: cropParamsSchema,
    contentType: "image/jpeg",
  },
  putCropLabel: {
    method: "PUT",
    path: "/api/identity/crops/:embeddingId/label",
    params: cropParamsSchema,
    body: cropLabelRequestSchema,
    response: cropSchema,
  },
  deleteCropLabel: {
    method: "DELETE",
    path: "/api/identity/crops/:embeddingId/label",
    params: cropParamsSchema,
    response: cropSchema,
  },
  // A sibling of :embeddingId, so "labels" can never be read as an embedding id (ids are numbers).
  labelCrops: {
    method: "POST",
    path: "/api/identity/crops/labels",
    body: cropLabelBatchSchema,
    response: cropLabelBatchResultSchema,
  },
  trackIdentity: {
    method: "GET",
    path: "/api/identity/tracks/:trackId",
    params: trackIdentityParamsSchema,
    response: trackIdentitySchema,
  },
  putCorrection: {
    method: "PUT",
    path: "/api/identity/tracks/:trackId/correction",
    params: trackIdentityParamsSchema,
    body: trackCorrectionRequestSchema,
    response: trackIdentitySchema,
  },
  deleteCorrection: {
    method: "DELETE",
    path: "/api/identity/tracks/:trackId/correction",
    params: trackIdentityParamsSchema,
    response: trackIdentitySchema,
  },
  gallery: { method: "GET", path: "/api/identity/gallery", response: gallerySchema },
  spans: { method: "GET", path: "/api/identity/spans", response: identitySpanListSchema },
  createSpan: {
    method: "POST",
    path: "/api/identity/spans",
    body: identitySpanCreateSchema,
    response: identitySpanSchema,
    status: 201,
  },
  patchSpan: {
    method: "PATCH",
    path: "/api/identity/spans/:spanId",
    params: identitySpanParamsSchema,
    body: identitySpanPatchSchema,
    response: identitySpanSchema,
  },
  /** Writes an audit_log row. */
  deleteSpan: {
    method: "DELETE",
    path: "/api/identity/spans/:spanId",
    params: identitySpanParamsSchema,
    query: identitySpanDeleteQuerySchema,
    status: 204,
  },
  review: {
    method: "GET",
    path: "/api/identity/review",
    query: reviewQuerySchema,
    response: reviewListSchema,
  },
  evaluation: {
    method: "GET",
    path: "/api/identity/evaluation",
    query: identityEvaluationQuerySchema,
    response: identityEvaluationSchema,
  },
  tuning: {
    method: "GET",
    path: "/api/identity/tuning",
    query: identityTuningQuerySchema,
    response: identityTuningSchema,
  },
  export: {
    method: "POST",
    path: "/api/identity/export",
    body: identityExportRequestSchema,
    response: identityExportResultSchema,
    status: 201,
  },
});

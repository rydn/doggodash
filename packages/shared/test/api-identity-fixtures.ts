// Round-trip fixtures of the identity and activity API schemas (src/api/identity.ts and
// src/api/activity.ts). api.test.ts merges them into its table, which requires one entry per
// exported schema; api-identity.test.ts reuses the values. Synthetic data only.
import type { Sample } from "./api-audio-fixtures.js";

export const T0 = 1_764_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const same = (...values: unknown[]): Sample[] => values.map((v) => ({ in: v }));

export const embedSettings = {
  enabled: true,
  intervalMs: 2000,
  steadyIntervalMs: 10000,
  stationaryIntervalMs: 30000,
  burst: 5,
  maxPerTrack: 24,
  minCropPx: 64,
  maxPerSecond: 2,
};

export const identitySettings = {
  enabled: true,
  minScore: 0.5,
  minMargin: 0.05,
  minVotes: 2,
  minShare: 0.6,
  minGallery: 3,
  galleryFromCorrections: true,
  walkSpeed: 0.3,
  runSpeed: 2,
  minSegmentMs: 3000,
  closeBl: 2,
  relSpeedBl: 1,
  minPlayMs: 4000,
  visitGapMs: 30000,
  transitionGapMs: 120000,
  evalTarget: 0.9,
  embed: embedSettings,
};

export const embedStatus = {
  state: "ready",
  reason: null,
  model: "dinov2-s:94cdb0269ffe",
  postureHead: false,
  inferP50Ms: 21.5,
  inferP95Ms: 40,
  queued: 0,
  embedded: 1234,
  dropped: 2,
  cropWriteErrors: 0,
  pose: {
    state: "ready",
    reason: null,
    model: "rtmpose-m-ap10k:0123456789ab",
    inferP50Ms: 18,
    inferP95Ms: 27.5,
    errors: 0,
  },
  behaviourQueued: 1,
  behaviourDropped: 0,
};

export const trackIdentitySummary = { status: "dog", dogId: 1, corrected: false };

const box = { x: 0.1, y: 0.2, w: 0.25, h: 0.3 };
const dog = {
  id: 1,
  name: "Dog A",
  color: "#e4572e",
  sortOrder: 0,
  archived: false,
  createdMs: T0,
};
const label = { identity: "dog", dogId: 1, posture: "lying" };
const prediction = { vote: "dog", dogId: 1, s1: 0.82, s2: 0.41 };
const crop = {
  embeddingId: 101,
  trackId: 11,
  cameraId: "garden-1",
  tsMs: T0,
  lighting: "day",
  pxH: 180,
  source: "main",
  box,
  prediction,
  label,
  heldOut: false,
  hasImage: true,
};
const unlabelledCrop = {
  ...crop,
  embeddingId: 102,
  lighting: "ir",
  source: "sub",
  prediction: null,
  label: null,
  heldOut: true,
  hasImage: false,
};
const votes = { dogs: { "1": 4, "2": 1 }, notOurs: 0, unknown: 2, total: 7 };
const trackIdentity = {
  trackId: 11,
  auto: {
    status: "dog",
    dogId: 1,
    confidence: 0.8,
    votes,
    galleryRev: 3,
    reason: null,
    computedMs: T0,
  },
  correction: null,
  effective: { status: "dog", dogId: 1 },
  embeddings: [
    {
      embeddingId: 101,
      tsMs: T0,
      lighting: "day",
      source: "main",
      prediction,
      posture: { lying: 0.7, sitting: 0.1, standing: 0.1, other: 0.1 },
      label,
      hasImage: true,
    },
  ],
  heldOut: false,
};
const correctedIdentity = {
  ...trackIdentity,
  auto: {
    status: "unknown",
    dogId: null,
    confidence: null,
    votes: null,
    galleryRev: null,
    reason: "gallery_incomplete",
    computedMs: null,
  },
  correction: { kind: "mixed", dogId: null, correctedMs: T0 },
  effective: { status: "mixed", dogId: null },
  embeddings: [],
  heldOut: true,
};
const span = {
  id: 4,
  cameraId: null,
  startMs: T0,
  endMs: T0 + 7 * DAY,
  complete: true,
  heldOut: true,
  note: "week 2",
  createdMs: T0,
  updatedMs: T0,
  counts: { tracks: 120, labelled: 120, cropLabels: 0 },
};
const reviewItem = {
  trackId: 11,
  cameraId: "garden-1",
  startMs: T0,
  endMs: T0 + MIN,
  crops: [101, 102],
  thumbnailUrl: null,
  truth: { kind: "dog", dogId: 1 },
};
const evaluation = {
  spanIds: [4],
  n: 10,
  excluded: { mixed: 1, notADog: 0, unlabelled: 2 },
  accuracy: 0.9,
  coverage: 0.95,
  accuracyIdentified: 0.947,
  perClass: [
    { class: 1, support: 6, precision: 1, recall: 0.833 },
    { class: "not_ours", support: 4, precision: null, recall: 1 },
  ],
  confusion: {
    labels: [1, "not_ours", "unknown"],
    matrix: [
      [5, 0, 1],
      [0, 4, 0],
      [0, 0, 0],
    ],
  },
  byLighting: [
    { lighting: "day", n: 8, accuracy: 1 },
    { lighting: "none", n: 2, accuracy: 0.5 },
  ],
  byEmbeddings: [
    { bucket: "0", n: 1, accuracy: 0 },
    { bucket: "5+", n: 9, accuracy: 1 },
  ],
  galleryRev: 3,
  thresholds: { minScore: 0.5, minMargin: 0.05, minVotes: 2, minShare: 0.6 },
  target: 0.9,
  pass: true,
};
const tuningRow = { minScore: 0.5, minMargin: 0.05, accuracy: 0.9, coverage: 0.95, n: 20 };
const segment = {
  id: 1,
  trackId: 11,
  cameraId: "garden-1",
  dogId: 1,
  startMs: T0,
  endMs: T0 + 30_000,
  state: "stationary",
  posture: "lying",
  meanSpeed: 0.05,
  headDownRatio: 0.4,
  poseCoverage: 0.9,
};
const zoneVisit = {
  id: 3,
  zoneId: 2,
  zoneName: "Lawn",
  cameraId: "garden-1",
  dogId: 1,
  firstTrackId: 11,
  enterMs: T0,
  exitMs: T0 + MIN,
  dwellMs: 50_000,
  fromZoneId: 5,
  tracks: 2,
};
const interaction = {
  id: 9,
  kind: "playing",
  cameraId: "garden-1",
  trackA: 11,
  trackB: 12,
  dogA: 1,
  dogB: null,
  startMs: T0,
  endMs: T0 + 12_000,
  score: 0.75,
};

export const IDENTITY_FIXTURES: Record<string, Sample[]> = {
  // identity: enums
  identityLabelSchema: same("dog", "not_ours", "unsure", "bad_crop"),
  postureSchema: same("lying", "sitting", "standing", "other"),
  lightingSchema: same("day", "ir"),
  embedSourceSchema: same("sub", "main"),
  autoIdentityStatusSchema: same("pending", "dog", "not_ours", "unknown"),
  identityCorrectionSchema: same("dog", "not_ours", "mixed", "not_a_dog"),
  effectiveIdentityStatusSchema: same("pending", "unknown", "mixed", "not_a_dog"),
  identityReasonSchema: same("gallery_incomplete", "too_few_votes", "split"),
  identityVoteSchema: same("dog", "not_ours", "unknown"),
  embedStateSchema: same("off", "ready", "no_model", "error"),
  galleryWarningSchema: same("no_ir_gallery", "dog_without_crops", "model_changed"),
  cropLabelRefusalSchema: same("held_out_span", "archived_dog"),
  // identity: settings and status
  embedSettingsSchema: same(embedSettings),
  embedSettingsPatchSchema: same({}, { maxPerSecond: 1, minCropPx: 96 }),
  identitySettingsSchema: same(identitySettings),
  identitySettingsPatchSchema: same({ minScore: 0.6 }, { embed: { enabled: false } }),
  embedStatusSchema: [
    ...same(embedStatus, {
      ...embedStatus,
      state: "no_model",
      reason: "model file missing",
      model: null,
      inferP50Ms: null,
      inferP95Ms: null,
      pose: null,
    }),
    // Servers before phase 6 send no pose or behaviour counters.
    {
      in: {
        ...embedStatus,
        pose: undefined,
        behaviourQueued: undefined,
        behaviourDropped: undefined,
      },
    },
  ],
  // identity: dogs
  dogColorSchema: same("#e4572e", "#000000"),
  dogSchema: same(dog, { ...dog, id: 2, color: "#2e86ab", sortOrder: 1, archived: true }),
  dogListSchema: same({ dogs: [] }, { dogs: [dog] }),
  dogCreateSchema: [
    { in: { name: "Dog A" } },
    { in: { name: "  Dog B ", color: "#2e86ab" }, out: { name: "Dog B", color: "#2e86ab" } },
  ],
  dogPatchSchema: same({ name: "Dog C" }, { archived: true, sortOrder: 3 }),
  dogParamsSchema: [{ in: { dogId: "1" }, out: { dogId: 1 } }],
  // identity: crops
  postureProbsSchema: same({ lying: 0.25, sitting: 0.25, standing: 0.25, other: 0.25 }),
  cropLabelSchema: same(label, { identity: null, dogId: null, posture: "sitting" }),
  cropPredictionSchema: same(prediction, { vote: "unknown", dogId: null, s1: 0.3, s2: -1 }),
  cropSchema: same(crop, unlabelledCrop),
  cropStatusFilterSchema: same("unlabelled", "labelled", "all"),
  cropOrderSchema: same("spread", "uncertain", "time"),
  opaqueCursorSchema: same("s:3:101", "1764000000000-11"),
  cropsQuerySchema: [
    { in: {}, out: { status: "unlabelled", order: "spread", limit: 60 } },
    {
      in: {
        cameraId: "garden-1",
        from: String(T0),
        to: String(T0 + DAY),
        lighting: "ir",
        status: "all",
        order: "uncertain",
        trackId: "11",
        cursor: "u:0.01:101",
        limit: "200",
        _: "cache-buster",
      },
      out: {
        cameraId: "garden-1",
        from: T0,
        to: T0 + DAY,
        lighting: "ir",
        status: "all",
        order: "uncertain",
        trackId: 11,
        cursor: "u:0.01:101",
        limit: 200,
      },
    },
  ],
  cropListSchema: same(
    { items: [crop, unlabelledCrop], nextCursor: "s:1:102" },
    { items: [], nextCursor: null },
  ),
  cropParamsSchema: [{ in: { embeddingId: "101" }, out: { embeddingId: 101 } }],
  cropLabelRequestSchema: same(
    { identity: "dog", dogId: 1 },
    { identity: "not_ours", posture: "standing" },
    { identity: null, posture: null },
    { identity: "bad_crop", dogId: null },
  ),
  cropLabelBatchSchema: same({
    items: [
      { embeddingId: 101, identity: "dog", dogId: 2 },
      { embeddingId: 102, identity: "unsure" },
    ],
  }),
  cropLabelBatchResultSchema: same(
    { updated: 1, refused: [{ embeddingId: 102, code: "held_out_span" }] },
    { updated: 0, refused: [] },
  ),
  // identity: tracks
  identityVotesSchema: same(votes, { dogs: {}, notOurs: 0, unknown: 0, total: 0 }),
  trackIdentitySummarySchema: same(trackIdentitySummary, {
    status: "not_a_dog",
    dogId: null,
    corrected: true,
  }),
  trackIdentityEmbeddingSchema: same(trackIdentity.embeddings[0], {
    ...trackIdentity.embeddings[0],
    prediction: null,
    posture: null,
    label: null,
    hasImage: false,
  }),
  trackIdentitySchema: same(trackIdentity, correctedIdentity),
  trackIdentityParamsSchema: [{ in: { trackId: "11" }, out: { trackId: 11 } }],
  trackCorrectionRequestSchema: same({ kind: "dog", dogId: 1 }, { kind: "not_a_dog" }),
  // identity: gallery
  galleryClassSchema: same(1, "not_ours"),
  gallerySchema: same(
    {
      rev: 3,
      model: "dinov2-s:94cdb0269ffe",
      perDog: [
        { dogId: 1, day: 24, ir: 0, cohesion: 0.81 },
        { dogId: "not_ours", day: 3, ir: 0, cohesion: null },
      ],
      decisive: { day: true, ir: false },
      warnings: ["no_ir_gallery"],
    },
    { rev: 0, model: null, perDog: [], decisive: { day: false, ir: false }, warnings: ["no_dogs"] },
  ),
  // identity: spans
  identitySpanSchema: same(span, {
    ...span,
    cameraId: "garden-1",
    complete: false,
    heldOut: false,
    note: null,
  }),
  identitySpanListSchema: same([], [span]),
  identitySpanCreateSchema: [
    {
      in: { startMs: T0, endMs: T0 + 7 * DAY },
      out: {
        cameraId: null,
        startMs: T0,
        endMs: T0 + 7 * DAY,
        complete: false,
        heldOut: false,
        note: null,
      },
    },
    {
      in: {
        cameraId: "garden-1",
        startMs: T0,
        endMs: T0 + MIN,
        complete: true,
        heldOut: true,
        note: "x",
      },
    },
  ],
  identitySpanPatchSchema: same({ complete: true }, { note: null, cameraId: null }),
  identitySpanParamsSchema: [{ in: { spanId: "4" }, out: { spanId: 4 } }],
  identitySpanDeleteQuerySchema: [
    { in: {}, out: { force: false } },
    { in: { force: "true" }, out: { force: true } },
  ],
  // identity: review, evaluation, tuning, export
  reviewQuerySchema: [
    { in: { spanId: "4" }, out: { spanId: 4, limit: 50 } },
    { in: { spanId: "4", cursor: "11", limit: "10" }, out: { spanId: 4, cursor: "11", limit: 10 } },
  ],
  reviewItemSchema: same(reviewItem, {
    ...reviewItem,
    endMs: null,
    crops: [],
    thumbnailUrl: "/api/analytics/tracks/11/thumbnail",
    truth: null,
    prediction: { status: "unknown", dogId: null, confidence: null },
  }),
  reviewListSchema: same(
    { heldOut: true, items: [reviewItem], nextCursor: "11", counts: { tracks: 1, labelled: 1 } },
    { heldOut: false, items: [], nextCursor: null, counts: { tracks: 0, labelled: 0 } },
  ),
  identityEvaluationQuerySchema: [
    { in: { spanIds: "4,5" }, out: { spanIds: [4, 5] } },
    { in: { heldOut: "true" }, out: { heldOut: true } },
  ],
  evaluationClassSchema: same(1, "not_ours", "unknown"),
  identityEvaluationSchema: same(evaluation, {
    ...evaluation,
    n: 0,
    accuracy: null,
    coverage: null,
    accuracyIdentified: null,
    perClass: [],
    confusion: { labels: [], matrix: [] },
    byLighting: [],
    byEmbeddings: [],
    pass: false,
  }),
  identityTuningQuerySchema: [
    { in: {} },
    {
      in: { minScore: "0.4,0.5", minMargin: "0.05" },
      out: { minScore: [0.4, 0.5], minMargin: [0.05] },
    },
  ],
  tuningRowSchema: same(tuningRow, { ...tuningRow, accuracy: null, coverage: null, n: 0 }),
  identityTuningSchema: same(
    { rows: [tuningRow], best: tuningRow, n: 20 },
    { rows: [], best: null, n: 0 },
  ),
  identityExportRequestSchema: same({ spanIds: [1, 2] }, { from: T0, to: T0 + DAY }),
  identityExportResultSchema: same({
    path: "exports/identity-dataset-20251124T160000Z",
    crops: 40,
    labelled: 38,
  }),
  // activity
  activityStateSchema: same("stationary", "walking", "running"),
  interactionKindSchema: same("playing"),
  activitySegmentSchema: [
    ...same(segment, {
      ...segment,
      dogId: null,
      state: "running",
      posture: null,
      headDownRatio: null,
      poseCoverage: null,
    }),
    // Servers before phase 6 send no pose ratios.
    {
      in: { ...segment, headDownRatio: undefined, poseCoverage: undefined },
    },
  ],
  activitySegmentsQuerySchema: [
    {
      in: { dogId: "1", from: String(T0), to: String(T0 + DAY) },
      out: { dogId: 1, from: T0, to: T0 + DAY },
    },
    { in: { cameraId: "garden-1", from: T0, to: T0 + 7 * DAY } },
  ],
  activitySegmentListSchema: same([], [segment]),
  zoneVisitSchema: same(zoneVisit, {
    ...zoneVisit,
    dogId: null,
    firstTrackId: null,
    exitMs: null,
    fromZoneId: null,
    tracks: 1,
  }),
  zoneVisitsQuerySchema: [
    {
      in: { zoneId: "2", from: String(T0), to: String(T0 + DAY) },
      out: { zoneId: 2, from: T0, to: T0 + DAY },
    },
  ],
  zoneVisitListSchema: same([], [zoneVisit]),
  interactionSchema: same(interaction),
  interactionsQuerySchema: same(
    { from: T0, to: T0 + DAY },
    { cameraId: "garden-1", from: T0, to: T0 + 1 },
  ),
  interactionListSchema: same([], [interaction]),
  activityLanesQuerySchema: [
    { in: { from: String(T0), to: String(T0 + MIN) }, out: { from: T0, to: T0 + MIN } },
  ],
  activityLanesSchema: same(
    {
      segments: [
        { trackId: 11, dogId: 1, startMs: T0, endMs: T0 + MIN, state: "walking", posture: null },
      ],
      interactions: [
        { id: 9, trackA: 11, trackB: 12, dogA: 1, dogB: 2, startMs: T0, endMs: T0 + MIN },
      ],
    },
    { segments: [], interactions: [] },
  ),
};

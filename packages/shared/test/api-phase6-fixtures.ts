// Round-trip fixtures of the phase 6 API schemas (src/api/behaviour.ts, captions.ts, vlm.ts and
// the retention part of storage.ts). api.test.ts merges them into its table, which requires one
// entry per exported schema; api-phase6.test.ts reuses the values. Synthetic data only.
import type { Sample } from "./api-audio-fixtures.js";

export const T0 = 1_764_000_000_000;
const DAY = 86_400_000;
const SHA = "b".repeat(64);

const same = (...values: unknown[]): Sample[] => values.map((v) => ({ in: v }));

export const behaviourSettings = {
  sampleHz: 2,
  maxPerSecond: 4,
  sampleRetentionDays: 7,
  enterScore: 0.7,
  enterWindows: 2,
  leaveScore: 0.5,
};

export const vlmSettings = {
  enabled: false,
  minEventSeconds: 5,
  maxJobsPerHour: 20,
  idleStopMinutes: 10,
  captionTracks: true,
  captionBarks: true,
  weakLabelMinScore: 0.8,
  provider: "off",
  digestProse: false,
  gemini: {
    model: "gemini-3.5-flash-lite",
    maxCallsPerDay: 200,
    mediaResolution: "medium",
    sendWholeFrames: false,
    acknowledgedMs: null,
  },
};

export const poseStatus = {
  state: "ready",
  reason: null,
  model: "rtmpose-m-ap10k:0123456789ab",
  inferP50Ms: 18,
  inferP95Ms: 27.5,
  errors: 0,
};

export const motionStatus = { state: "ok", lastMotionMs: T0 };

export const captionSummary = {
  id: 5,
  text: "The dog sniffs along the fence, then digs briefly.",
  model: "qwen3-vl-2b-instruct-q4_k_m",
  createdMs: T0,
  provider: "local",
};

const captionBehaviours = {
  eating: 0,
  digging: 0.85,
  toileting: 0,
  drinking: 0,
  playing: 0.1,
  sleeping: 0,
};

export const caption = {
  ...captionSummary,
  subjectKind: "track",
  subjectId: 11,
  cameraId: "garden-1",
  startMs: T0,
  endMs: T0 + 20_000,
  behaviours: captionBehaviours,
  dogsVisible: 1,
  modelSha256: SHA,
  promptVersion: 1,
  latencyMs: 4_200,
};

const vlmJob = {
  id: 9,
  subjectKind: "bark",
  subjectId: 7,
  cameraId: "garden-1",
  startMs: T0,
  endMs: T0 + 6_000,
  state: "done",
  reason: null,
  attempts: 1,
  enqueuedMs: T0 + 60_000,
  startedMs: T0 + 61_000,
  finishedMs: T0 + 65_000,
  provider: "local",
};
const queuedJob = {
  ...vlmJob,
  id: 10,
  state: "queued",
  attempts: 0,
  startedMs: null,
  finishedMs: null,
  provider: null,
};

export const behaviourSegment = {
  id: 3,
  trackId: 11,
  cameraId: "garden-1",
  dogId: 1,
  kind: "digging",
  startMs: T0 + 2_000,
  endMs: T0 + 9_000,
  confidence: 0.83,
};

const behaviourLabel = {
  id: 4,
  cameraId: "garden-1",
  trackId: 11,
  startMs: T0,
  endMs: T0 + 4_000,
  label: "eating",
  source: "user",
  createdMs: T0,
  updatedMs: T0,
};

const keypoints = Array.from({ length: 17 }, (_, i) => [i / 20, 0.5, 0.9]);
const scores = { eating: 0.6, digging: 0.2, toileting: 0.05, other: 0.15 };

const reviewItem = {
  trackId: 11,
  cameraId: "garden-1",
  startMs: T0,
  endMs: T0 + 3_000,
  box: { x: 0.1, y: 0.2, w: 0.25, h: 0.3 },
  reason: "uncertain",
  blind: false,
  scores,
  caption: captionSummary.text,
  dogId: 1,
};
const blindItem = {
  ...reviewItem,
  reason: "random",
  blind: true,
  scores: null,
  caption: null,
  dogId: null,
};

export const retentionProfile = { continuousDays: 7, mode: "active_objects", modeDays: 30 };
export const retentionSettings = {
  default: { continuousDays: 14, mode: "all", modeDays: 14 },
  cameras: { "garden-1": retentionProfile },
  activeClasses: ["person", "dog", "cat"],
};

const usage = (bytes: number) =>
  ["quiet", "motion", "active", "dog", "pinned"].map((tier, i) => ({
    tier,
    bytes: bytes * i,
    segments: i,
  }));

const classMetrics = { kind: "eating", precision: 0.8, recall: 0.75, f1: 0.774, support: 20 };

export const PHASE6_FIXTURES: Record<string, Sample[]> = {
  // behaviour
  behaviourSchema: same("eating", "digging", "toileting"),
  behaviourClassSchema: same("eating", "other"),
  behaviourLabelKindSchema: same("toileting", "other", "not_visible"),
  behaviourStateSchema: same("off", "no_head", "wrong_models", "ready"),
  behaviourReviewReasonSchema: same("vlm", "uncertain", "random"),
  poseKeypointSchema: same([0, 1, 0.5]),
  poseSchema: same({ model: "fake", keypoints }),
  behaviourScoresSchema: same(scores),
  behaviourSettingsSchema: same(behaviourSettings, { ...behaviourSettings, sampleHz: 0 }),
  behaviourSettingsPatchSchema: same({ sampleHz: 0 }, { enterScore: 0.8, leaveScore: 0.4 }),
  behaviourStatusSchema: same(
    {
      state: "ready",
      reason: null,
      head: {
        sha256: SHA,
        classes: ["eating", "digging", "toileting", "other"],
        windowSteps: 6,
        trainedOn: "2026-12-20",
      },
      windowsPerMin: 12.5,
      backlog: 40,
      samples24h: 9_000,
    },
    {
      state: "no_head",
      reason: "no behaviour head configured",
      head: null,
      windowsPerMin: 0,
      backlog: 0,
      samples24h: 0,
    },
  ),
  behaviourSegmentSchema: same(behaviourSegment, { ...behaviourSegment, dogId: null }),
  behaviourSegmentsQuerySchema: [
    {
      in: { dogId: "1", from: String(T0), to: String(T0 + DAY) },
      out: { dogId: 1, from: T0, to: T0 + DAY },
    },
    { in: { cameraId: "garden-1", kind: "eating", from: T0, to: T0 + 31 * DAY } },
  ],
  behaviourSegmentListSchema: same([], [behaviourSegment]),
  behaviourLabelSchema: same(behaviourLabel, { ...behaviourLabel, trackId: null }),
  behaviourLabelCreateSchema: [
    {
      in: { cameraId: "garden-1", startMs: T0, endMs: T0 + 3_000, label: "digging" },
      out: {
        cameraId: "garden-1",
        trackId: null,
        startMs: T0,
        endMs: T0 + 3_000,
        label: "digging",
      },
    },
    { in: { cameraId: "garden-1", trackId: 11, startMs: T0, endMs: T0 + 600_000, label: "other" } },
  ],
  behaviourLabelPatchSchema: same({ label: "not_visible" }, { startMs: T0, endMs: T0 + 1 }),
  behaviourLabelParamsSchema: [{ in: { labelId: "4" }, out: { labelId: 4 } }],
  behaviourLabelsQuerySchema: same({ from: T0, to: T0 + DAY, trackId: 11 }),
  behaviourLabelListSchema: same([behaviourLabel]),
  behaviourReviewQuerySchema: [
    { in: {}, out: { limit: 20 } },
    { in: { cameraId: "garden-1", limit: "100" }, out: { cameraId: "garden-1", limit: 100 } },
  ],
  behaviourReviewItemSchema: same(reviewItem, blindItem),
  behaviourReviewListSchema: same({ items: [reviewItem, blindItem], remaining: 12 }),
  behaviourClassMetricsSchema: same(classMetrics, {
    ...classMetrics,
    kind: "toileting",
    precision: null,
    recall: null,
    f1: null,
    support: 0,
  }),
  behaviourEvaluationSchema: same(
    { headSha: SHA, computedMs: T0, spans: 2, windows: 120, classes: [classMetrics] },
    { headSha: null, computedMs: null, spans: 0, windows: 0, classes: [] },
  ),
  behaviourExportRequestSchema: [
    { in: {}, out: { includeWeak: true } },
    { in: { from: T0, to: T0 + DAY, includeWeak: false } },
  ],
  behaviourExportResultSchema: same({
    name: "behaviour-2026-12-20",
    windows: 500,
    userLabels: 120,
    weakLabels: 80,
    heldOutRefused: 30,
  }),
  // captions
  vlmSubjectKindSchema: same("track", "bark"),
  vlmJobStateSchema: same("queued", "running", "done", "failed", "skipped"),
  captionBehavioursSchema: same(captionBehaviours),
  captionSummarySchema: same(captionSummary),
  captionProviderSchema: same("local", "gemini"),
  captionSchema: same(
    caption,
    { ...caption, subjectKind: "bark", dogsVisible: 0 },
    { ...caption, provider: "gemini", model: "gemini-3.5-flash-lite", modelSha256: null },
  ),
  vlmJobSchema: same(vlmJob, queuedJob, {
    ...vlmJob,
    state: "skipped",
    reason: "footage_gone",
  }),
  captionSubjectSchema: same("track:11", "bark:7"),
  captionQuerySchema: same({ subject: "track:11" }),
  captionResultSchema: same(
    { caption, job: vlmJob },
    { caption: null, job: queuedJob },
    { caption: null, job: null },
  ),
  captionRegenerateRequestSchema: same({ subjectKind: "track", subjectId: 11 }),
  captionParamsSchema: [{ in: { captionId: "5" }, out: { captionId: 5 } }],
  // vlm
  vlmStateSchema: same(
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
  ),
  vlmProviderSchema: same("local", "gemini", "off"),
  geminiModelSchema: same("gemini-3.5-flash-lite", "gemini-4-hydrogen", "gemini-2.5-flash-001"),
  geminiMediaResolutionSchema: same("low", "medium"),
  geminiSettingsSchema: same(vlmSettings.gemini, {
    model: "gemini-4-hydrogen",
    maxCallsPerDay: 2000,
    mediaResolution: "low",
    sendWholeFrames: true,
    acknowledgedMs: T0,
  }),
  vlmSettingsSchema: [
    ...same(
      vlmSettings,
      { ...vlmSettings, enabled: true, maxJobsPerHour: 5, provider: "local" },
      {
        ...vlmSettings,
        enabled: true,
        provider: "gemini",
        digestProse: true,
        gemini: { ...vlmSettings.gemini, acknowledgedMs: T0 },
      },
    ),
    // Settings stored before digest prose and Gemini get their defaults.
    {
      in: {
        enabled: true,
        minEventSeconds: 5,
        maxJobsPerHour: 20,
        idleStopMinutes: 10,
        captionTracks: true,
        captionBarks: true,
        weakLabelMinScore: 0.8,
        provider: "local",
      },
      out: { ...vlmSettings, enabled: true, provider: "local" },
    },
  ],
  vlmSettingsPatchSchema: same(
    { enabled: true },
    { idleStopMinutes: 30, captionBarks: false },
    { provider: "gemini", geminiAcknowledge: true },
    { provider: "off" },
    { digestProse: true, gemini: { model: "gemini-4-hydrogen", maxCallsPerDay: 50 } },
    { gemini: { mediaResolution: "low", sendWholeFrames: true } },
  ),
  vlmTestBodySchema: same({}, { provider: "local" }, { provider: "gemini" }),
  vlmTestResultSchema: same(
    {
      ok: true,
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      latencyMs: 820,
      reason: "ok",
    },
    {
      ok: false,
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      latencyMs: null,
      reason: "no_key",
    },
    {
      ok: false,
      provider: "local",
      model: "qwen3-vl-2b-instruct-q4_k_m",
      latencyMs: 120_000,
      reason: "timeout",
    },
  ),
  geminiKeyBodySchema: same({ key: "test-key-not-real" }),
  vlmBackfillBodySchema: [
    { in: { from: T0 - DAY, to: T0 }, out: { from: T0 - DAY, to: T0, limit: 50 } },
    { in: { from: T0 - 7 * DAY, to: T0, limit: 300 } },
  ],
  vlmBackfillResultSchema: same(
    { queued: 12, noFootage: 3, remaining: 40, queuedTotal: 15 },
    { queued: 0, noFootage: 0, remaining: 0, queuedTotal: 0 },
  ),
  vlmStatusSchema: same(
    {
      state: "ready",
      reason: null,
      sinceMs: T0,
      provider: "local",
      localSupported: true,
      model: { name: "qwen3-vl-2b-instruct-q4_k_m", sha256: SHA },
      queued: 3,
      done24h: 40,
      failed24h: 1,
      skipped24h: 2,
      latencyP50Ms: 4_100,
      rssBytes: 2_500_000_000,
      lastJobMs: T0,
      gemini: {
        allowed: true,
        keySet: false,
        calls24h: 0,
        cap: 200,
        inputTokens24h: 0,
        outputTokens24h: 0,
        backoffUntilMs: null,
      },
    },
    {
      state: "daily_cap",
      reason: "daily Gemini cap reached",
      sinceMs: T0,
      provider: "gemini",
      localSupported: false,
      model: { name: "gemini-3.5-flash-lite", sha256: null },
      queued: 7,
      done24h: 200,
      failed24h: 0,
      skipped24h: 1,
      latencyP50Ms: 900,
      rssBytes: null,
      lastJobMs: T0,
      gemini: {
        allowed: true,
        keySet: true,
        calls24h: 200,
        cap: 200,
        inputTokens24h: 360_000,
        outputTokens24h: 52_000,
        backoffUntilMs: T0 + 300_000,
      },
    },
    {
      state: "off",
      reason: null,
      sinceMs: T0,
      model: null,
      queued: 0,
      done24h: 0,
      failed24h: 0,
      skipped24h: 0,
      latencyP50Ms: null,
      rssBytes: null,
      lastJobMs: null,
      provider: "off",
      localSupported: false,
      gemini: {
        allowed: false,
        keySet: false,
        calls24h: 0,
        cap: 200,
        inputTokens24h: 0,
        outputTokens24h: 0,
        backoffUntilMs: null,
      },
    },
  ),
  // identity / analytics additions
  poseStatusSchema: same(poseStatus, {
    state: "wrong_model",
    reason: "model sha256 mismatch",
    model: null,
    inferP50Ms: null,
    inferP95Ms: null,
    errors: 0,
  }),
  motionStatusSchema: same(motionStatus, { state: "no_data", lastMotionMs: null }),
  // storage: retention
  retentionModeSchema: same("all", "motion", "active_objects"),
  retentionTierSchema: same("quiet", "motion", "active", "dog", "pinned"),
  retentionProfileSchema: same(retentionProfile, {
    continuousDays: 1,
    mode: "motion",
    modeDays: 1,
  }),
  retentionSettingsSchema: same(retentionSettings, {
    default: retentionProfile,
    cameras: {},
    activeClasses: [],
  }),
  retentionSettingsPatchSchema: same(
    { default: retentionProfile },
    { cameras: { "garden-1": null, "garden-2": retentionProfile } },
    { activeClasses: ["dog"] },
  ),
  retentionResponseSchema: same({
    settings: retentionSettings,
    custom: true,
    retentionDays: 14,
    eventRetentionDays: 90,
    protectBarkFootage: false,
  }),
  storageTiersQuerySchema: same({}, { cameraId: "garden-1" }),
  tierUsageSchema: same({ tier: "dog", bytes: 1_000, segments: 2 }),
  storageTiersSchema: same({
    computedMs: T0,
    cameras: [
      {
        cameraId: "garden-1",
        profile: retentionProfile,
        tiers: usage(1_000),
        byAge: [
          { fromDays: 0, toDays: 1, tiers: usage(10) },
          { fromDays: 365, toDays: null, tiers: usage(0) },
        ],
        unsummarised: { bytes: 2_000, segments: 2 },
        bytesPerDay7d: 3.5e10,
        projectedDays: 41.5,
      },
    ],
    guard: { reachedTier: null, atMs: null },
  }),
};

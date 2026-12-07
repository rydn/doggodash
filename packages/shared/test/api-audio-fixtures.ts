// Round-trip fixtures of the audio API schemas (src/api/audio.ts). api.test.ts merges them into its
// table, which requires one entry per exported schema; api-audio.test.ts reuses the values.
export const T0 = 1_764_000_000_000;

export interface Sample {
  in: unknown;
  /** Expected parse result when it differs from the input (coercion, defaults). */
  out?: unknown;
}
const same = (...values: unknown[]): Sample[] => values.map((v) => ({ in: v }));

export const audioSettings = {
  enabled: true,
  thresholds: { bark: 0.35, howl: 0.3, whine: 0.3, growl: 0.3 },
  kinds: ["bark", "howl", "whine", "growl"],
  gateDbfs: -50,
  attributionWindowS: 5,
  protectBarkFootage: false,
};

export const audioHealth = {
  state: "listening",
  levelDbfs: -42.5,
  floorDbfs: -61,
  gateOpenRatio: 0.12,
  inferMsP95: 7.5,
  chunksDropped: 0,
  restarts: 1,
  openEpisodeId: 7,
};

export const scores = {
  hopMs: 480,
  firstMs: T0,
  bark: [10, 200, 255],
  howl: [0, 3, 1],
  whine: [0, 0, 0],
  growl: [5, 4, 2],
};

export const episodeSummary = {
  id: 7,
  cameraId: "garden-1",
  startMs: T0,
  endMs: T0 + 6_000,
  kind: "bark",
  barkCount: 4,
  confidence: 0.82,
  peakScore: 0.97,
  attribution: "visible",
  trackId: 11,
  attributionConfidence: 0.75,
  review: "unreviewed",
  duplicateOfId: null,
  clipStartMs: T0 - 2_000,
  clipEndMs: T0 + 8_000,
  endReason: "quiet",
  caption: {
    id: 6,
    text: "The dog barks at the gate.",
    model: "qwen3-vl-2b-instruct-q4_k_m",
    createdMs: T0 + 60_000,
    provider: "local",
  },
};

export const openEpisode = {
  ...episodeSummary,
  id: 8,
  endMs: null,
  barkCount: null,
  confidence: null,
  peakScore: null,
  attribution: "pending",
  trackId: null,
  attributionConfidence: null,
  clipStartMs: null,
  clipEndMs: null,
  endReason: null,
  caption: null,
};

export const label = {
  id: 3,
  cameraId: "garden-1",
  episodeId: 7,
  startMs: T0,
  endMs: T0 + 6_000,
  label: "bark",
  barkCount: 4,
  source: "episode",
  note: null,
  createdMs: T0,
  updatedMs: T0,
};

export const manualLabel = {
  ...label,
  id: 4,
  episodeId: null,
  endMs: T0 + 1_000,
  label: "howl",
  barkCount: null,
  source: "manual",
  note: "under the window",
};

export const span = {
  id: 2,
  cameraId: "garden-1",
  startMs: T0,
  endMs: T0 + 3_600_000,
  complete: false,
  heldOut: true,
  note: null,
  createdMs: T0,
  updatedMs: T0,
  counts: { episodes: 3, unreviewed: 1, labels: 4 },
};

export const evaluation = {
  hours: [
    {
      cameraId: "garden-1",
      hourStartMs: T0,
      coveredMs: 3_600_000,
      manualEpisodes: 5,
      detectedEpisodes: 4,
      manualBarks: 20,
      detectedBarks: 17,
      withinTolerance: true,
    },
  ],
  totals: {
    hours: 1,
    hoursWithin: 1,
    manualEpisodes: 5,
    detectedEpisodes: 4,
    matched: 4,
    precision: 1,
    recall: 0.8,
    f1: 0.888,
    manualBarks: 20,
    detectedBarks: 17,
  },
  incompleteSpans: 0,
  unreviewed: 0,
};

export const AUDIO_FIXTURES: Record<string, Sample[]> = {
  barkKindSchema: same("bark", "howl", "whine", "growl"),
  barkEndReasonSchema: same("quiet", "max_duration", "stream_lost", "daemon_restart"),
  barkAttributionSchema: same("pending", "visible", "other_camera", "unattributed"),
  barkReviewSchema: same("unreviewed", "confirmed", "corrected", "rejected"),
  audioLabelKindSchema: same("bark", "not_dog", "other_dog", "unsure"),
  audioLabelSourceSchema: same("episode", "manual"),
  audioCoverageStateSchema: same(
    "listening",
    "paused_talk",
    "no_stream",
    "daemon_down",
    "no_model",
  ),
  audioStateSchema: same("off", "starting", "listening", "paused", "no_model", "error"),
  kindThresholdsSchema: same(audioSettings.thresholds),
  kindThresholdsPatchSchema: same({}, { bark: 0.5 }),
  audioSettingsSchema: same(audioSettings, {
    ...audioSettings,
    enabled: false,
    kinds: ["bark"],
    gateDbfs: -90,
    attributionWindowS: 30,
    protectBarkFootage: true,
  }),
  audioSettingsPatchSchema: same({ enabled: false }, { thresholds: { howl: 0.4 }, gateDbfs: -60 }),
  audioCameraHealthSchema: same(audioHealth, {
    state: "starting",
    levelDbfs: null,
    floorDbfs: null,
    gateOpenRatio: null,
    inferMsP95: null,
    chunksDropped: 0,
    restarts: 0,
    openEpisodeId: null,
  }),
  audioModelStatusSchema: same(
    { name: "yamnet", sha256: "a".repeat(64), headVersion: null },
    { name: "yamnet", sha256: "0".repeat(64), headVersion: 2 },
  ),
  kindPeaksSchema: same({ bark: 0.97, howl: 0.1, whine: 0, growl: 0.02, dog: 0.9 }),
  windowScoresSchema: same(scores, { ...scores, bark: [], howl: [], whine: [], growl: [] }),
  barkEpisodeSummarySchema: same(episodeSummary, openEpisode),
  barkCandidateSchema: same({ trackId: 11, cameraId: "garden-1", overlap: 1 }),
  barkEpisodeDetailSchema: same(
    {
      ...episodeSummary,
      peaks: { bark: 0.97, howl: 0.1, whine: 0, growl: 0.02, dog: 0.9 },
      scores,
      meanScore: 0.71,
      peakMs: T0 + 960,
      peakDbfs: -12.5,
      windows: 13,
      positiveWindows: 9,
      tagger: "yamnet",
      headVersion: 1,
      continuationOfId: null,
      label,
      candidates: [
        { trackId: 11, cameraId: "garden-1", overlap: 0.9 },
        { trackId: 12, cameraId: "garden-2", overlap: 0.2 },
      ],
    },
    {
      ...openEpisode,
      peaks: null,
      scores: null,
      meanScore: null,
      peakMs: null,
      peakDbfs: null,
      windows: null,
      positiveWindows: null,
      tagger: "tone",
      headVersion: null,
      continuationOfId: 7,
      label: null,
      candidates: [],
    },
  ),
  episodeCursorSchema: same(`${T0}-7`),
  episodesQuerySchema: [
    { in: {}, out: { limit: 50 } },
    {
      in: {
        cameraId: "garden-1",
        from: "0",
        to: String(T0),
        kind: "howl",
        attribution: "unattributed",
        review: "unreviewed",
        cursor: `${T0}-7`,
        limit: "100",
        cacheBust: "1",
      },
      out: {
        cameraId: "garden-1",
        from: 0,
        to: T0,
        kind: "howl",
        attribution: "unattributed",
        review: "unreviewed",
        cursor: `${T0}-7`,
        limit: 100,
      },
    },
  ],
  episodeListSchema: same(
    { items: [episodeSummary, openEpisode], nextCursor: `${T0}-7` },
    { items: [], nextCursor: null },
  ),
  episodeParamsSchema: [{ in: { episodeId: "7" }, out: { episodeId: 7 } }],
  audioMarkersQuerySchema: [
    { in: { from: String(T0), to: String(T0 + 60_000) }, out: { from: T0, to: T0 + 60_000 } },
  ],
  audioMarkersSchema: same(
    {
      episodes: [
        { id: 7, startMs: T0, endMs: T0 + 6_000, kind: "bark", review: "confirmed" },
        { id: 8, startMs: T0 + 9_000, endMs: null, kind: "whine", review: "unreviewed" },
      ],
      labels: [{ id: 4, startMs: T0, endMs: T0 + 1_000, label: "howl" }],
      coverage: [{ startMs: T0, endMs: T0 + 60_000, state: "listening" }],
    },
    { episodes: [], labels: [], coverage: [] },
  ),
  waveformQuerySchema: [{ in: { from: "0", to: "3600000" }, out: { from: 0, to: 3_600_000 } }],
  waveformSchema: same({ bucketMs: 100, firstMs: T0, peaks: [-1, 0, 12, 255] }),
  audioLabelSchema: same(label, manualLabel),
  audioLabelsQuerySchema: [
    {
      in: { cameraId: "garden-1", from: String(T0), to: String(T0 + 3_600_000) },
      out: { cameraId: "garden-1", from: T0, to: T0 + 3_600_000 },
    },
  ],
  audioLabelListSchema: same([label, manualLabel], []),
  audioLabelCreateSchema: same(
    { cameraId: "garden-1", episodeId: 7, startMs: T0, endMs: T0 + 6_000, label: "not_dog" },
    {
      cameraId: "garden-1",
      startMs: T0,
      endMs: T0 + 1_000,
      label: "bark",
      barkCount: 1,
      note: "missed",
    },
  ),
  audioLabelPatchSchema: same({ label: "growl" }, { barkCount: null, note: null }, { endMs: T0 }),
  audioLabelParamsSchema: [{ in: { labelId: "3" }, out: { labelId: 3 } }],
  audioLabelSpanSchema: same(span, { ...span, complete: true, heldOut: false, note: "quiet day" }),
  audioLabelSpansQuerySchema: same({}, { cameraId: "garden-1" }),
  audioLabelSpanListSchema: same([span], []),
  audioLabelSpanCreateSchema: same(
    { cameraId: "garden-1", startMs: T0, endMs: T0 + 3_600_000 },
    { cameraId: "garden-1", startMs: T0, endMs: T0 + 86_400_000, heldOut: true, note: "day 1" },
  ),
  audioLabelSpanPatchSchema: same({ complete: true }, { heldOut: false, note: null }),
  audioLabelSpanParamsSchema: [{ in: { spanId: "2" }, out: { spanId: 2 } }],
  audioEvaluationQuerySchema: [
    {
      in: { spanIds: "1,2" },
      out: { spanIds: [1, 2], tolerancePct: 20, toleranceAbs: 1, dedupe: false },
    },
    {
      in: { heldOut: "true", tolerancePct: "10", toleranceAbs: "2", dedupe: "true" },
      out: { heldOut: true, tolerancePct: 10, toleranceAbs: 2, dedupe: true },
    },
  ],
  audioEvaluationSchema: same(evaluation, {
    hours: [],
    totals: { ...evaluation.totals, precision: null, recall: null, f1: null },
    incompleteSpans: 2,
    unreviewed: 3,
  }),
  audioExportRequestSchema: same({ spanIds: [1, 2] }),
  exportJobIdSchema: same("0192d3c4-0000-7000-8000-000000000001"),
  audioExportStartedSchema: same({ jobId: "job-1" }),
  audioExportJobSchema: same(
    { state: "queued" },
    { state: "done", path: "exports/audio-dataset-20251124T160000Z", clips: 42 },
    { state: "failed", error: "ffmpeg exited 1" },
  ),
  audioExportParamsSchema: same({ jobId: "job-1" }),
};

// Round-trip fixtures of the summaries API schemas (src/api/summaries.ts and the caption search
// part of captions.ts). api.test.ts merges them into its table, which requires one entry per
// exported schema. Synthetic data only.
import type { Sample } from "./api-audio-fixtures.js";
import { captionSummary } from "./api-phase6-fixtures.js";
import { dogDay, metricFlags, quality } from "./api-stats-fixtures.js";

const T0 = 1_764_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const same = (...values: unknown[]): Sample[] => values.map((v) => ({ in: v }));

const captionHit = {
  ...captionSummary,
  subjectKind: "track",
  subjectId: 11,
  cameraId: "garden-1",
  startMs: T0,
  endMs: T0 + 40_000,
  promptVersion: 3,
  topBehaviour: "digging",
};
const barkHit = { ...captionHit, id: 6, subjectKind: "bark", subjectId: 7, topBehaviour: null };

const tierMs = { quiet: 1_000, motion: 2_000, active: 3_000, dog: 4_000, pinned: 0 };
const windowRecording = {
  recordedMs: HOUR,
  analysedMs: 3_000_000,
  motionMs: 600_000,
  activeMs: 300_000,
  quietMs: 2_400_000,
  unsummarisedMs: 0,
  tierMs,
};
const bucket = {
  startMs: T0,
  endMs: T0 + 60_000,
  segmentId: 31,
  summarised: true,
  tier: "dog",
  recordedMs: 60_000,
  analysedMs: 60_000,
  motionMs: 12_000,
  dogMs: 40_000,
  personMs: 0,
  otherMs: 0,
  movingMs: 20_000,
  barkMs: 3_000,
  keptUntilMs: T0 + 30 * DAY,
  keptBy: "dog",
};
const fiveMinBucket = {
  ...bucket,
  endMs: T0 + 300_000,
  segmentId: null,
  summarised: false,
  tier: "pinned",
  keptUntilMs: null,
  keptBy: "pinned",
};
const windowBout = {
  episodeId: 7,
  cameraId: "garden-1",
  startMs: T0,
  durationMs: 65_000,
  kind: "bark",
};
const windowSummary = {
  fromMs: T0,
  toMs: T0 + HOUR,
  cameraId: "garden-1",
  recording: windowRecording,
  dogs: [
    { dogKey: 1, visibleMs: 600_000, firstMs: T0, lastMs: T0 + 900_000 },
    { dogKey: -2, visibleMs: 30_000, firstMs: T0, lastMs: T0 + 30_000 },
  ],
  people: { visibleMs: 60_000, tracks: 1 },
  otherAnimals: { visibleMs: 0 },
  barks: { episodes: 3, totalMs: 90_000, longest: [windowBout] },
  behaviours: [{ dogId: 1, kind: "digging", count: 2, totalMs: 40_000, firstStartMs: T0 }],
  captions: [captionHit, barkHit],
  captionCount: 4,
};
const recordingDay = {
  day: "2025-11-24",
  cameraId: "garden-1",
  recordedMs: DAY,
  analysedMs: DAY - HOUR,
  motionMs: 2 * HOUR,
  dogMs: HOUR,
  personMs: 600_000,
  barkMs: 90_000,
  unsummarisedMs: 0,
  tierMs,
};
const digestDog = {
  dogKey: 1,
  line: "Dog A: active 1 h 50 min (more than usual), dug once, barked 3 times.",
  day: dogDay,
  flags: {
    activeMs: metricFlags,
    restingMs: metricFlags,
    visibleMs: metricFlags,
    barkMs: metricFlags,
  },
  behaviours: [{ kind: "digging", count: 1, totalMs: 20_000 }],
};
const digestCamera = {
  cameraId: "garden-1",
  line: "garden-1: 14 h recorded, 2 h 10 min with movement, 35 min with a dog.",
  recording: windowRecording,
  quality,
};
const digest = {
  day: "2025-11-24",
  timezone: "Europe/London",
  partial: true,
  builtMs: T0,
  headline: "So far today: 2 dogs seen, 3 h 10 min active, 4 bark episodes.",
  lines: ["Dog A: active 1 h 50 min.", "Some sightings are hidden during a blind review."],
  household: {
    barkEpisodes: 4,
    barkMs: 120_000,
    longestBout: { episodeId: 7, cameraId: "garden-1", startMs: T0, durationMs: 65_000 },
    togetherMs: 0,
    personMs: 60_000,
    otherAnimalMs: 0,
  },
  dogs: [digestDog, { ...digestDog, dogKey: -2, line: "Some sightings are hidden." }],
  cameras: [digestCamera],
  captions: [captionHit],
  quality,
  prose: null,
};
const digestProse = {
  text: "A calm day: [DOG1] spent most of the afternoon in the garden.",
  provider: "gemini",
  model: "gemini-3.5-flash-lite",
  createdMs: T0,
};

export const SUMMARIES_FIXTURES: Record<string, Sample[]> = {
  // captions.ts: search
  captionCursorSchema: same(`${T0}~5`),
  captionSearchQuerySchema: [
    { in: {}, out: { limit: 30 } },
    {
      in: {
        q: " digs fence ",
        cameraId: "garden-1",
        from: String(T0),
        to: String(T0 + DAY),
        kind: "track",
        behaviour: "digging",
        cursor: `${T0}~5`,
        limit: "50",
      },
      out: {
        q: "digs fence",
        cameraId: "garden-1",
        from: T0,
        to: T0 + DAY,
        kind: "track",
        behaviour: "digging",
        cursor: `${T0}~5`,
        limit: 50,
      },
    },
  ],
  captionHitSchema: same(captionHit, barkHit),
  captionSearchSchema: same(
    { items: [], nextCursor: null },
    { items: [captionHit, barkHit], nextCursor: `${T0}~6` },
  ),
  // summaries.ts
  recordingStepSchema: same("segment", "1m", "5m", "15m", "1h"),
  keptBySchema: same("continuous", "mode", "dog", "pinned"),
  tierMsSchema: same(tierMs),
  recordingActivityQuerySchema: [
    { in: { from: String(T0), to: String(T0 + HOUR) }, out: { from: T0, to: T0 + HOUR } },
    { in: { from: T0, to: T0 + DAY, step: "5m" } },
  ],
  recordingBucketSchema: same(bucket, fiveMinBucket),
  recordingActivitySchema: same(
    {
      cameraId: "garden-1",
      step: "segment",
      profile: { continuousDays: 7, mode: "active_objects", modeDays: 30 },
      guardTier: null,
      buckets: [bucket],
    },
    {
      cameraId: "garden-1",
      step: "5m",
      profile: { continuousDays: 7, mode: "all", modeDays: 7 },
      guardTier: "motion",
      buckets: [fiveMinBucket],
    },
  ),
  windowSummaryQuerySchema: [
    { in: { from: String(T0), to: String(T0 + HOUR) }, out: { from: T0, to: T0 + HOUR } },
    { in: { from: T0, to: T0 + DAY, cameraId: "garden-1" } },
  ],
  windowRecordingSchema: same(windowRecording),
  windowBoutSchema: same(windowBout),
  windowSummarySchema: same(windowSummary, {
    ...windowSummary,
    cameraId: null,
    dogs: [],
    behaviours: [],
    captions: [],
    captionCount: 0,
  }),
  recordingActivityDaysQuerySchema: [
    { in: {}, out: { days: 7 } },
    { in: { days: "31", cameraId: "garden-1" }, out: { days: 31, cameraId: "garden-1" } },
  ],
  recordingActivityDaySchema: same(recordingDay),
  recordingActivityDaysSchema: same(
    { timezone: "Europe/London", days: [] },
    { timezone: "Europe/London", days: [recordingDay] },
  ),
  digestQuerySchema: same({}, { day: "2025-11-24" }),
  digestDogSchema: same(digestDog),
  digestCameraSchema: same(digestCamera),
  digestProseSchema: same(digestProse, { ...digestProse, provider: "local", model: "qwen3-vl" }),
  digestSchema: [
    ...same(
      digest,
      { ...digest, partial: false, builtMs: null, captions: [] },
      { ...digest, partial: false, prose: digestProse },
    ),
    // prose defaults to null.
    { in: (({ prose: _, ...rest }) => rest)(digest), out: digest },
  ],
};

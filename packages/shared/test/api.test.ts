import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as api from "../src/api/index.js";
import { cameraSchema } from "../src/index.js";
import { AUDIO_FIXTURES, audioHealth, audioSettings } from "./api-audio-fixtures.js";
import {
  embedStatus,
  IDENTITY_FIXTURES,
  identitySettings,
  trackIdentitySummary,
} from "./api-identity-fixtures.js";
import {
  behaviourSegment,
  behaviourSettings,
  captionSummary,
  motionStatus,
  PHASE6_FIXTURES,
  retentionSettings,
  vlmSettings,
} from "./api-phase6-fixtures.js";
import { STATS_FIXTURES, statsSettings } from "./api-stats-fixtures.js";
import { SUMMARIES_FIXTURES } from "./api-summaries-fixtures.js";

const T0 = 1_764_000_000_000;
const MIN = 60_000;

interface Sample {
  in: unknown;
  /** Expected parse result when it differs from the input (coercion, defaults). */
  out?: unknown;
}
const same = (...values: unknown[]): Sample[] => values.map((v) => ({ in: v }));

const recorder = {
  state: "recording",
  stream: "main",
  runId: "4f0c1d2e-run",
  lastSegmentEndMs: T0,
  restarts24h: 0,
  lastError: null,
};
const idleRecorder = {
  state: "stopped",
  stream: null,
  runId: null,
  lastSegmentEndMs: null,
  restarts24h: 3,
  lastError: "exit 1",
};
const mainStream = {
  kind: "main",
  width: 2880,
  height: 1620,
  fps: 20,
  videoCodec: "h264",
  audioCodec: "aac",
  state: "online",
};
const subStream = {
  kind: "sub",
  width: null,
  height: null,
  fps: null,
  videoCodec: null,
  audioCodec: null,
  state: "unknown",
};
const camera = {
  id: "garden-1",
  name: "Garden 1",
  enabled: true,
  sortOrder: 0,
  status: { state: "online", sinceMs: T0 },
  recording: recorder,
  streams: [mainStream, subStream],
  ptz: { available: true, moving: false },
  talkback: { available: false },
};
const segment = { id: 7, startMs: T0, endMs: T0 + MIN, stream: "main", hasGap: false };
const position = { pan: -0.25, tilt: 0.5, zoom: 0 };
const preset = { id: 3, name: "Lawn", position };
const poseEntry = {
  id: 1,
  tsMs: T0,
  event: "move_end",
  position,
  presetId: 3,
  source: "user",
  userId: 1,
};
const notification = {
  id: 9,
  tsMs: T0,
  kind: "camera_offline",
  cameraId: "garden-1",
  title: "Garden 1 offline",
  body: "No video for 2 min",
  priority: 4,
  sentMs: null,
  attempts: 1,
  error: "connect refused",
};
const audit = {
  id: 5,
  tsMs: T0,
  actor: "user",
  userId: 1,
  action: "auth.login",
  cameraId: null,
  detail: { ok: true, n: [1, "two", null] },
  ip: "127.0.0.1",
};
const analyticsSettings = {
  classes: ["dog", "cat", "person", "bird"],
  minScore: 0.5,
  threshold: 0.7,
  minArea: 0.0004,
  maxArea: 0.6,
  eventRetentionDays: 90,
  protectedClasses: ["dog"],
  trackRetentionDays: 365,
  sampleRetentionDays: 30,
  spoolMaxMb: 256,
  audio: audioSettings,
  identity: identitySettings,
  behaviour: behaviourSettings,
};
const notifyToggles = {
  cameraOffline: true,
  diskLow: true,
  recorderDegraded: false,
  anomalies: true,
  longBark: false,
  unknownAnimal: true,
  dailyDigest: false,
};
const settings = {
  retentionDays: 14,
  minFreeGib: 100,
  minFreePercent: 10,
  notify: notifyToggles,
  analytics: analyticsSettings,
  stats: statsSettings,
  retention: null,
  vlm: vlmSettings,
};
const box = { x: 0.1, y: 0.2, w: 0.25, h: 0.3 };
const trackSummary = {
  id: 11,
  cameraId: "garden-1",
  class: "dog",
  startMs: T0,
  endMs: T0 + 2 * MIN,
  lastSeenMs: T0 + 2 * MIN,
  endReason: "lost",
  presetId: 3,
  maxScore: 0.97,
  medianScore: 0.91,
  stationaryMs: MIN,
  movingMs: MIN,
  thumbState: "done",
  thumbnailUrl: "/api/analytics/tracks/11/thumbnail",
  identity: trackIdentitySummary,
  caption: captionSummary,
};
const openTrack = {
  ...trackSummary,
  id: 12,
  class: "person",
  endMs: null,
  endReason: null,
  presetId: null,
  medianScore: null,
  thumbState: "pending",
  thumbnailUrl: null,
  identity: null,
  caption: null,
};
const trackSample = { tsMs: T0, box, score: 0.93, stationary: false, speed: 1.2 };
const zoneVisit = { zoneId: 2, name: "Lawn", enterMs: T0, exitMs: T0 + MIN };
const trackDetail = {
  ...trackSummary,
  uuid: "0192d3c4-5e6f-7a8b-9c0d-1e2f3a4b5c6d",
  poseLogId: 1,
  sampleCount: 2,
  maxSpeed: 2.5,
  best: { tsMs: T0 + 30_000, box },
  samples: [trackSample, { ...trackSample, tsMs: T0 + 1000, stationary: true, speed: null }],
  zones: [zoneVisit, { ...zoneVisit, exitMs: null }],
  segments: [segment],
  behaviours: [behaviourSegment],
};
const polygon = [
  [0, 0.5],
  [1, 0.5],
  [1, 1],
  [0, 1],
];
const zone = {
  id: 2,
  cameraId: "garden-1",
  presetId: 3,
  name: "Lawn",
  kind: "include",
  polygon,
  inertia: 3,
  classes: null,
  enabled: true,
  createdMs: T0,
  updatedMs: T0,
};
const mainAnalytics = {
  state: "analysing",
  reason: null,
  fpsIn: 5,
  tilePassesPerS: 1,
  cropsPerS: 4.8,
  inferPerS: 5.8,
  tilePassesSkipped: 2,
  staleFrames: 0,
  staticMasked: 1,
};
const cameraAnalytics = {
  cameraId: "garden-1",
  enabled: true,
  state: "analysing",
  reason: null,
  sinceMs: T0,
  health: {
    fpsIn: 10,
    fpsInferred: 5,
    framesDropped: 3,
    decodeRestarts: 0,
    inferMsP50: 16.5,
    inferMsP95: 31,
    lastFrameMs: T0,
    main: mainAnalytics,
  },
  coverageToday: 0.98,
  audio: audioHealth,
  motion: motionStatus,
};
const idleCameraAnalytics = {
  cameraId: "garden-2",
  enabled: false,
  state: null,
  reason: null,
  sinceMs: null,
  health: null,
  coverageToday: null,
  audio: null,
  motion: null,
};

/** One entry per exported schema; the coverage test fails when a schema has none. */
const FIXTURES: Record<string, Sample[]> = {
  // common
  cameraIdSchema: same("garden-1", "a"),
  msSchema: same(0, T0),
  countSchema: same(0, 123_456_789_012),
  dbIdSchema: same(1, 42),
  streamKindSchema: same("main", "sub"),
  daySchema: same("2026-12-03"),
  queryMsSchema: [{ in: String(T0), out: T0 }, { in: T0 }],
  apiErrorSchema: same({ error: { code: "not_found", message: "no such camera" } }),
  cameraParamsSchema: same({ cameraId: "garden-2" }),
  // auth
  usernameSchema: same("owner", "a.b_c@d-e"),
  newPasswordSchema: same("correct horse battery"),
  authUserSchema: same({ id: 1, username: "owner" }),
  authStateSchema: same(
    { setupRequired: true, authenticated: false },
    { setupRequired: false, authenticated: true, user: { id: 1, username: "owner" } },
  ),
  setupRequestSchema: same({
    setupToken: "abcdefghijklmnopqrstuvwx",
    username: "owner",
    password: "correct horse battery",
  }),
  loginRequestSchema: same({ username: "owner", password: "x" }),
  changePasswordRequestSchema: same({
    currentPassword: "old",
    newPassword: "correct horse battery",
  }),
  // cameras
  cameraStateSchema: same("online", "offline", "unknown"),
  streamHealthStateSchema: same("online", "offline", "idle", "degraded"),
  recorderStateNameSchema: same("recording", "degraded", "starting", "backoff", "stopped", "error"),
  recorderStateSchema: same(recorder, idleRecorder),
  cameraStreamSchema: same(mainStream, subStream),
  cameraSummarySchema: same(camera),
  cameraListSchema: same([], [camera, { ...camera, id: "garden-2", sortOrder: 1 }]),
  cameraPatchSchema: same({ name: "Back lawn" }, { enabled: false, sortOrder: 2 }),
  // live
  liveParamsSchema: same({ cameraId: "garden-1", kind: "sub" }),
  // recordings
  timelineQuerySchema: [
    { in: { from: String(T0), to: String(T0 + 60 * MIN) }, out: { from: T0, to: T0 + 60 * MIN } },
  ],
  recordingDaysQuerySchema: same({ from: T0, to: T0 + 30 * 24 * 60 * MIN }),
  vodQuerySchema: same({ from: T0, to: T0 + 6 * 60 * MIN }),
  timelineSegmentSchema: same(segment, { ...segment, stream: "sub", hasGap: true }),
  gapSchema: same({ startMs: T0, endMs: T0 + MIN }),
  timelineSchema: same(
    { segments: [], gaps: [] },
    { segments: [segment], gaps: [{ startMs: T0 + MIN, endMs: T0 + 2 * MIN }] },
  ),
  recordingDaySchema: same({ day: "2026-12-03", bytes: 1_000_000, recordedMs: 3_600_000 }),
  recordingDaysSchema: same([{ day: "2026-12-03", bytes: 0, recordedMs: 0 }]),
  atQuerySchema: [{ in: { t: String(T0) }, out: { t: T0 } }],
  atResponseSchema: same({ segmentId: 7, offsetMs: 1500 }),
  atNotFoundSchema: same(
    { error: { code: "not_found", message: "nothing recorded" } },
    { error: { code: "not_found", message: "nothing recorded" }, nextStartMs: T0 },
  ),
  segmentParamsSchema: [{ in: { segmentId: "7" }, out: { segmentId: 7 } }],
  clipIdSchema: same("Zk3_9-abcdEF"),
  clipParamsSchema: same({ clipId: "Zk3_9-abcdEF" }),
  createClipRequestSchema: same({ cameraId: "garden-1", fromMs: T0, toMs: T0 + 30 * MIN }),
  createClipResponseSchema: same({ clipId: "Zk3_9-abcdEF" }),
  clipStateSchema: same("queued", "running", "done", "failed"),
  clipStatusSchema: same(
    { clipId: "Zk3_9-abcdEF", state: "queued" },
    { clipId: "Zk3_9-abcdEF", state: "done", bytes: 1234 },
    { clipId: "Zk3_9-abcdEF", state: "failed", error: "no segments" },
  ),
  // ptz
  ptzPositionSchema: same(position),
  presetSchema: same(preset, { id: 4, name: "Gate" }),
  ptzStateSchema: same(
    { position, moving: true, presets: [preset] },
    { position: null, moving: false, presets: [] },
  ),
  ptzMoveRequestSchema: same({ pan: 1, tilt: -1 }, { pan: 0, tilt: 0.3, zoom: -0.5 }),
  presetCreateRequestSchema: same({ name: "Lawn" }),
  presetParamsSchema: [
    { in: { cameraId: "garden-1", presetId: "3" }, out: { cameraId: "garden-1", presetId: 3 } },
  ],
  poseEventSchema: same("startup", "move_start", "move_end", "goto_preset", "external_move"),
  poseSourceSchema: same("user", "system", "detected"),
  poseLogQuerySchema: [
    { in: {}, out: { limit: 200 } },
    { in: { from: String(T0), limit: "10" }, out: { from: T0, limit: 10 } },
  ],
  poseLogEntrySchema: same(poseEntry, {
    ...poseEntry,
    event: "external_move",
    position: null,
    presetId: null,
    source: "detected",
    userId: null,
  }),
  poseLogSchema: same([poseEntry]),
  // storage
  storageSchema: same(
    {
      volume: {
        path: "/Volumes/DoggoDash/recordings",
        mounted: true,
        totalBytes: 4e12,
        freeBytes: 2e12,
      },
      thresholdBytes: 400_000_000_000,
      retentionDays: 14,
      cameras: [{ cameraId: "garden-1", bytes: 5e11, oldestMs: T0, gbPerDay7d: 33.5 }],
      projectedDaysLeft: 58.2,
      lastRetentionRun: {
        atMs: T0,
        deletedSegments: 12,
        freedBytes: 9_000_000,
        guardTier: "motion",
      },
      summariserBacklog: 3,
    },
    {
      volume: {
        path: "/Volumes/DoggoDash/recordings",
        mounted: false,
        totalBytes: null,
        freeBytes: null,
      },
      thresholdBytes: 0,
      retentionDays: 1,
      cameras: [],
      projectedDaysLeft: null,
      lastRetentionRun: null,
      summariserBacklog: null,
    },
  ),
  storageDailyQuerySchema: [
    { in: {}, out: { days: 30 } },
    { in: { days: "7" }, out: { days: 7 } },
  ],
  storageDailyEntrySchema: same({ day: "2026-12-03", cameraId: "garden-2", bytes: 42 }),
  storageDailySchema: same([]),
  // system
  healthResponseSchema: same({ ok: true }),
  processStateSchema: same("starting", "running", "backoff", "stopping", "stopped", "failed"),
  processStatusSchema: same(
    { name: "go2rtc", state: "running", pid: 123, restarts24h: 0, uptimeMs: 1000, recentLog: [] },
    {
      name: "recorder:garden-1",
      state: "backoff",
      restarts24h: 4,
      lastExitCode: 1,
      recentLog: ["rtsp://user:***@127.0.0.1:8554/garden-1_main: Connection refused"],
    },
    {
      name: "recorder:garden-2",
      state: "stopped",
      restarts24h: 0,
      lastSignal: "SIGKILL",
      recentLog: [],
    },
  ),
  systemStatusSchema: same({
    processes: [],
    go2rtcVersion: "1.10.0",
    db: { bytes: 1_048_576, lastBackupMs: null },
    versions: { app: "0.0.0", node: "26.13.1" },
  }),
  streamHealthQuerySchema: [
    {
      in: { cameraId: "garden-1", from: String(T0), to: String(T0 + 24 * 60 * MIN) },
      out: { cameraId: "garden-1", from: T0, to: T0 + 24 * 60 * MIN },
    },
  ],
  streamHealthEntrySchema: same(
    { minuteMs: T0, kind: "main", state: "online", kbps: 2100.5, fps: 20 },
    { minuteMs: T0, kind: "sub", state: "idle", kbps: null, fps: null },
  ),
  streamHealthSchema: same([]),
  notifyTogglesSchema: [
    { in: notifyToggles },
    // Toggles stored before phase 5 get the stats alerts on.
    {
      in: { cameraOffline: false, diskLow: true, recorderDegraded: true },
      out: {
        cameraOffline: false,
        diskLow: true,
        recorderDegraded: true,
        anomalies: true,
        longBark: true,
        unknownAnimal: true,
        dailyDigest: false,
      },
    },
  ],
  settingsSchema: [
    ...same(settings, {
      ...settings,
      minFreeGib: 0.5,
      minFreePercent: 0,
      analytics: { ...analyticsSettings, classes: ["dog"], protectedClasses: [] },
    }),
    {
      in: {
        ...settings,
        retention: { ...retentionSettings },
        vlm: { ...vlmSettings, enabled: true },
      },
    },
    // Settings stored before phase 5 get the default stats settings.
    { in: { ...settings, stats: undefined }, out: settings },
    // ... and before phase 6 retention null (follow retentionDays) and the VLM off.
    { in: { ...settings, retention: undefined, vlm: undefined }, out: settings },
  ],
  settingsPatchSchema: same(
    { retentionDays: 30 },
    { notify: { diskLow: false } },
    { notify: { anomalies: false, longBark: true, unknownAnimal: false } },
    { notify: { dailyDigest: true } },
    { stats: { digestHour: 7 } },
    { analytics: { threshold: 0.8, protectedClasses: ["dog", "cat"] } },
    { stats: { night: { startHour: 20 }, alerts: { maxPerHour: 3 } } },
  ),
  notificationKindSchema: same(
    "camera_offline",
    "go2rtc_crashloop",
    "test",
    "stats_anomaly",
    "long_bark",
    "unknown_animal",
    "vlm_failed",
    "daily_digest",
  ),
  notificationSchema: same(notification, {
    ...notification,
    kind: "disk_low",
    cameraId: null,
    sentMs: T0,
    error: null,
  }),
  notificationsQuerySchema: [
    { in: {}, out: { limit: 50 } },
    { in: { before: "100", limit: "20" }, out: { before: 100, limit: 20 } },
  ],
  notificationListSchema: same([notification]),
  auditEntrySchema: same(audit, {
    ...audit,
    actor: "system",
    userId: null,
    detail: null,
    ip: null,
  }),
  auditQuerySchema: [{ in: { limit: "500" }, out: { limit: 500 } }],
  auditListSchema: same([audit]),
  // events
  serverEventSchema: same(
    { type: "camera.status", cameraId: "garden-1", state: "offline", sinceMs: T0 },
    { type: "recorder.state", cameraId: "garden-1", recorder },
    { type: "segment.indexed", cameraId: "garden-1", segment },
    { type: "ptz.moving", cameraId: "garden-2" },
    { type: "ptz.stopped", cameraId: "garden-2", position, presetId: null },
    { type: "storage.updated" },
    { type: "caption.updated", subjectKind: "bark", subjectId: 7, cameraId: "garden-1" },
    { type: "notification.created", notification },
    { type: "analytics.status", state: "degraded", detail: "model file missing" },
    { type: "analytics.status", state: "running", detail: null },
    { type: "track.started", cameraId: "garden-1", trackId: 11, class: "dog", startMs: T0 },
    { type: "track.updated", cameraId: "garden-1", trackId: 11, class: "cat" },
    { type: "track.ended", cameraId: "garden-1", trackId: 11 },
    { type: "track.thumbnail", trackId: 11 },
    { type: "bark.started", cameraId: "garden-1", episodeId: 7, kind: "howl", startMs: T0 },
    { type: "bark.ended", cameraId: "garden-1", episodeId: 7 },
    { type: "bark.updated", episodeId: 7 },
    { type: "track.identity", trackId: 11, cameraId: "garden-1", status: "dog", dogId: 1 },
    { type: "track.identity", trackId: 12, cameraId: "garden-1", status: "unknown", dogId: null },
    { type: "identity.gallery", rev: 4 },
    { type: "activity.updated", trackId: 11 },
    { type: "identity.spans", from: T0, to: T0 + MIN },
    { type: "stats.updated", days: ["2025-11-24", "2025-11-25"] },
    { type: "stats.updated", days: [] },
  ),
  // analytics
  detectionClassSchema: same("dog", "cat", "person", "bird"),
  analyticsSettingsSchema: [
    { in: analyticsSettings },
    // Settings stored before phase 3 get the default audio settings.
    { in: { ...analyticsSettings, audio: undefined }, out: analyticsSettings },
    // ... and before phase 4 the default identity settings.
    { in: { ...analyticsSettings, identity: undefined }, out: analyticsSettings },
    // ... and before phase 6 the default behaviour settings.
    { in: { ...analyticsSettings, behaviour: undefined }, out: analyticsSettings },
  ],
  analyticsSettingsPatchSchema: same(
    { minArea: 0.001, maxArea: 0.5 },
    { classes: ["dog", "cat"] },
    { audio: { thresholds: { bark: 0.5 } } },
    { identity: { minMargin: 0.1, embed: { maxPerSecond: 1 } } },
    { behaviour: { sampleHz: 0 } },
  ),
  trackEndReasonSchema: same("lost", "ptz_move", "paused", "daemon_restart"),
  thumbStateSchema: same("pending", "done", "failed", "none"),
  boxSchema: same(box, { x: 0, y: 0, w: 1, h: 1 }),
  trackSummarySchema: [
    ...same(trackSummary, openTrack),
    // Servers before phase 4 send no identity.
    { in: { ...openTrack, identity: undefined }, out: openTrack },
    // ... and before phase 6 no caption.
    { in: { ...trackSummary, caption: undefined } },
  ],
  trackSampleSchema: [
    ...same(trackSample),
    { in: { ...trackSample, speed: undefined }, out: { ...trackSample, speed: null } },
  ],
  trackZoneVisitSchema: same(zoneVisit),
  trackDetailSchema: same(trackDetail, {
    ...trackDetail,
    poseLogId: null,
    samples: [],
    zones: [],
    segments: [],
  }),
  trackCursorSchema: same(`${T0}-11`),
  tracksQuerySchema: [
    { in: {}, out: { limit: 50 } },
    {
      in: {
        cameraId: "garden-1",
        from: String(T0),
        to: String(T0 + MIN),
        class: "dog",
        zoneId: "2",
        minDurationMs: "5000",
        cursor: `${T0}-11`,
        limit: "100",
        _: "cache-buster",
      },
      out: {
        cameraId: "garden-1",
        from: T0,
        to: T0 + MIN,
        class: "dog",
        zoneId: 2,
        minDurationMs: 5000,
        cursor: `${T0}-11`,
        limit: 100,
      },
    },
    {
      in: { dogId: "1", identity: "dog" },
      out: { dogId: 1, identity: "dog", limit: 50 },
    },
  ],
  trackListSchema: same(
    { tracks: [trackSummary, openTrack], nextCursor: `${T0}-11` },
    { tracks: [], nextCursor: null },
  ),
  trackParamsSchema: [{ in: { trackId: "11" }, out: { trackId: 11 } }],
  coverageStateSchema: same("analysing", "paused_talk", "daemon_down", "error"),
  markersQuerySchema: [
    {
      in: { from: String(T0), to: String(T0 + 48 * 60 * MIN) },
      out: { from: T0, to: T0 + 48 * 60 * MIN },
    },
  ],
  trackMarkerSchema: same(
    { id: 11, class: "dog", startMs: T0, endMs: T0 + MIN },
    { id: 12, class: "bird", startMs: T0, endMs: null },
  ),
  coverageSpanSchema: same({ startMs: T0, endMs: T0 + MIN, state: "paused_talk" }),
  markersSchema: same(
    {
      tracks: [{ id: 11, class: "dog", startMs: T0, endMs: null }],
      coverage: [
        { startMs: T0 - MIN, endMs: T0, state: "ptz_moving" },
        { startMs: T0, endMs: T0 + MIN, state: "analysing" },
      ],
    },
    { tracks: [], coverage: [] },
  ),
  zoneKindSchema: same("include", "exclude"),
  zonePointSchema: same([0, 0], [1, 0.5]),
  zonePolygonSchema: same(polygon, [
    [0.1, 0.1],
    [0.2, 0.1],
    [0.15, 0.2],
  ]),
  zoneSchema: same(zone, {
    ...zone,
    presetId: null,
    kind: "exclude",
    classes: ["dog", "cat"],
    enabled: false,
  }),
  zoneListSchema: same([], [zone]),
  zoneCreateRequestSchema: [
    {
      in: { presetId: 3, name: "Lawn", kind: "include", polygon },
      out: {
        presetId: 3,
        name: "Lawn",
        kind: "include",
        polygon,
        inertia: 3,
        classes: null,
        enabled: true,
      },
    },
    {
      in: {
        presetId: null,
        name: "Road",
        kind: "exclude",
        polygon,
        inertia: 5,
        classes: ["person"],
        enabled: false,
      },
    },
  ],
  zonePatchSchema: same({ name: "Back lawn" }, { polygon, classes: null, enabled: false }),
  zoneParamsSchema: [
    { in: { cameraId: "garden-1", zoneId: "2" }, out: { cameraId: "garden-1", zoneId: 2 } },
  ],
  detectionOverridesSchema: same(
    {},
    { threshold: 0.8, classes: ["dog"] },
    { tileFps: 0 },
    { tileFps: 0.5, cropFps: 2.5 },
    { audioEnabled: false, audioThresholds: { growl: 0.6 } },
    { embed: { enabled: false } },
  ),
  cameraDetectionSchema: same(
    { cameraId: "garden-1", enabled: true, overrides: {}, updatedMs: null },
    { cameraId: "garden-2", enabled: false, overrides: { minArea: 0.01 }, updatedMs: T0 },
  ),
  cameraDetectionPatchSchema: same({ enabled: false }, { overrides: {} }),
  analyticsStateSchema: same(
    "disabled",
    "starting",
    "running",
    "disconnected",
    "degraded",
    "error",
  ),
  analyticsCameraStateSchema: same("starting", "analysing", "paused", "ptz_moving", "stream_error"),
  analyticsMainHealthSchema: same(mainAnalytics, {
    ...mainAnalytics,
    state: "stream_error",
    reason: "rtsp 404",
  }),
  analyticsCameraStatusSchema: [
    ...same(cameraAnalytics, idleCameraAnalytics, {
      ...cameraAnalytics,
      health: { ...cameraAnalytics.health, main: null },
    }),
    // Servers before phase 3 send no audio.
    { in: { ...idleCameraAnalytics, audio: undefined }, out: idleCameraAnalytics },
  ],
  analyticsStatusSchema: same(
    {
      state: "running",
      detail: null,
      sinceMs: T0,
      daemon: {
        version: "0.1.0",
        bootId: "0192d3c4-0000-7000-8000-000000000001",
        protocolVersion: 1,
        connectedSinceMs: T0,
      },
      ep: { active: "coreml", coreml: "ready", cuda: "off", error: null },
      model: {
        name: "rfdetr-n",
        sha256: "9a56ccc483bab0d36a79ba2dce4b447aef9025746ff0e633fb9fc1dd81db1334",
        inputSize: 384,
      },
      rssBytes: 412_000_000,
      spool: { bytes: 0, oldestMs: null, droppedUpdates: 0 },
      lastHealthMs: T0,
      cameras: [cameraAnalytics, idleCameraAnalytics],
      audioModel: {
        name: "yamnet",
        sha256: "b".repeat(64),
        headVersion: 1,
        ep: { active: "cuda", error: null },
      },
      embed: embedStatus,
    },
    {
      state: "running",
      detail: null,
      sinceMs: T0,
      daemon: null,
      ep: { active: "cuda", coreml: "off", cuda: "ready", error: null },
      model: null,
      rssBytes: null,
      spool: null,
      lastHealthMs: null,
      cameras: [],
      audioModel: null,
      embed: null,
    },
    {
      state: "degraded",
      detail: "dd-daemon binary not found",
      sinceMs: T0,
      daemon: null,
      ep: null,
      model: null,
      rssBytes: null,
      spool: null,
      lastHealthMs: null,
      cameras: [],
      audioModel: null,
      embed: null,
    },
  ),
  modelEpSchema: same(
    { active: "cuda", error: null },
    { active: "cpu", error: "CUDA: no CUDA-capable device is detected" },
  ),
  ...AUDIO_FIXTURES,
  ...IDENTITY_FIXTURES,
  ...STATS_FIXTURES,
  ...PHASE6_FIXTURES,
  ...SUMMARIES_FIXTURES,
};

const exportedSchemas = Object.entries(api as Record<string, unknown>).filter(
  (entry): entry is [string, z.ZodType] => entry[1] instanceof z.ZodType,
);

describe("API schemas round-trip", () => {
  it("has a fixture for every exported schema and no stale fixtures", () => {
    const names = exportedSchemas.map(([name]) => name).sort();
    expect(Object.keys(FIXTURES).sort()).toEqual(names);
  });

  for (const [name, schema] of exportedSchemas) {
    it(name, () => {
      const samples = FIXTURES[name] ?? [];
      expect(samples.length).toBeGreaterThan(0);
      for (const sample of samples) {
        const parsed = schema.parse(sample.in);
        expect(parsed).toEqual(sample.out ?? sample.in);
        // What the server serialises, the client parses back to the same value.
        expect(schema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
      }
    });
  }
});

describe("API schemas reject bad input", () => {
  const rejects = (schema: z.ZodType, value: unknown) =>
    expect(schema.safeParse(value).success).toBe(false);

  it("request bodies reject unknown keys", () => {
    rejects(api.loginRequestSchema, { username: "a", password: "b", admin: true });
    rejects(api.setupRequestSchema, {
      setupToken: "t",
      username: "owner",
      password: "correct horse battery",
      role: "x",
    });
    rejects(api.ptzMoveRequestSchema, { pan: 0, tilt: 0, speed: 1 });
    rejects(api.createClipRequestSchema, { cameraId: "a", fromMs: 0, toMs: 1, path: "/etc" });
    rejects(api.settingsPatchSchema, { notify: { everything: true } });
    rejects(api.cameraPatchSchema, { id: "other" });
  });

  it("enforces password and username rules", () => {
    const base = { setupToken: "t", username: "owner", password: "correct horse battery" };
    rejects(api.setupRequestSchema, { ...base, password: "short" });
    rejects(api.setupRequestSchema, { ...base, username: "has space" });
    rejects(api.changePasswordRequestSchema, { currentPassword: "x", newPassword: "elevenchars" });
    expect(api.newPasswordSchema.safeParse("x".repeat(api.PASSWORD_MIN_LENGTH)).success).toBe(true);
  });

  it("rejects empty patches", () => {
    rejects(api.cameraPatchSchema, {});
    rejects(api.settingsPatchSchema, {});
    rejects(api.cameraPatchSchema, { name: "   " });
  });

  it("bounds settings and PTZ values", () => {
    rejects(api.settingsPatchSchema, { retentionDays: 0 });
    rejects(api.settingsPatchSchema, { retentionDays: 366 });
    rejects(api.settingsPatchSchema, { minFreePercent: 91 });
    rejects(api.ptzMoveRequestSchema, { pan: 1.01, tilt: 0 });
    rejects(api.ptzMoveRequestSchema, { pan: 0, tilt: Number.NaN });
  });

  it("enforces time ranges and spans", () => {
    rejects(api.timelineQuerySchema, { from: T0, to: T0 });
    rejects(api.timelineQuerySchema, { from: T0, to: T0 + api.TIMELINE_MAX_SPAN_MS + 1 });
    expect(
      api.timelineQuerySchema.safeParse({ from: T0, to: T0 + api.TIMELINE_MAX_SPAN_MS }).success,
    ).toBe(true);
    rejects(api.vodQuerySchema, { from: T0, to: T0 + api.VOD_MAX_SPAN_MS + 1 });
    rejects(api.createClipRequestSchema, { cameraId: "a", fromMs: T0, toMs: T0 - 1 });
    rejects(api.createClipRequestSchema, {
      cameraId: "a",
      fromMs: T0,
      toMs: T0 + api.CLIP_MAX_SPAN_MS + 1,
    });
    rejects(api.streamHealthQuerySchema, { cameraId: "a", from: 0, to: 8 * 24 * 60 * MIN });
  });

  it("accepts only integer text in queries and params", () => {
    for (const bad of ["", "12abc", "1.5", "-1", " 12", "1e3"]) {
      rejects(api.atQuerySchema, { t: bad });
    }
    rejects(api.segmentParamsSchema, { segmentId: "0" });
    rejects(api.poseLogQuerySchema, { limit: "1001" });
    rejects(api.atQuerySchema, {});
  });

  it("camera ids follow the camera config slug rule", () => {
    for (const id of [
      "garden-1",
      "a",
      "x".repeat(32),
      "Garden",
      "1cam",
      "a_b",
      "x".repeat(33),
      "",
    ]) {
      expect(api.cameraIdSchema.safeParse(id).success).toBe(
        cameraSchema.shape.id.safeParse(id).success,
      );
    }
  });

  it("rejects unknown server events", () => {
    rejects(api.serverEventSchema, { type: "camera.deleted", cameraId: "a" });
    rejects(api.serverEventSchema, { type: "ptz.moving" });
    rejects(api.serverEventSchema, {
      type: "track.started",
      cameraId: "a",
      trackId: 1,
      startMs: 0,
    });
    rejects(api.serverEventSchema, { type: "track.thumbnail", trackId: "abc" });
    rejects(api.serverEventSchema, { type: "stats.updated", days: ["24/11/2025"] });
    rejects(api.serverEventSchema, {
      type: "stats.updated",
      days: Array.from({ length: api.STATS_REBUILD_MAX_DAYS + 1 }, () => "2025-11-24"),
    });
    rejects(api.serverEventSchema, { type: "identity.spans", from: -1, to: T0 });
  });

  it("bounds analytics settings", () => {
    const patch = (analytics: unknown) => rejects(api.settingsPatchSchema, { analytics });
    patch({});
    patch({ minScore: 1.5 });
    patch({ threshold: -0.1 });
    patch({ classes: [] });
    patch({ classes: ["dog", "dog"] });
    patch({ classes: ["horse"] });
    patch({ protectedClasses: ["cat", "cat"] });
    patch({ eventRetentionDays: 0 });
    patch({ sampleRetentionDays: 366 });
    patch({ spoolMaxMb: 8 });
    patch({ debug: true });
    rejects(api.settingsSchema, { ...settings, analytics: undefined });
    expect(api.analyticsSettingsSchema.parse(api.defaultAnalyticsSettings())).toEqual(
      analyticsSettings,
    );
  });

  it("rejects trackRetentionDays below eventRetentionDays", () => {
    const bad = { ...analyticsSettings, eventRetentionDays: 90, trackRetentionDays: 30 };
    const r = api.analyticsSettingsSchema.safeParse(bad);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toMatch(/trackRetentionDays must be at least/);
    expect(api.analyticsSettingsSchema.safeParse({ ...bad, trackRetentionDays: 90 }).success).toBe(
      true,
    );
    expect(api.defaultAnalyticsSettings(1000).trackRetentionDays).toBe(1000);
  });

  it("validates zones", () => {
    const create = { presetId: 3, name: "Lawn", kind: "include", polygon };
    rejects(api.zoneCreateRequestSchema, { ...create, polygon: polygon.slice(0, 2) });
    rejects(api.zoneCreateRequestSchema, {
      ...create,
      polygon: Array.from({ length: api.ZONE_MAX_POINTS + 1 }, (_, i) => [i / 40, (i % 2) / 2]),
    });
    rejects(api.zoneCreateRequestSchema, {
      ...create,
      polygon: [
        [0, 0],
        [1.1, 0],
        [1, 1],
      ],
    });
    // Collinear points enclose nothing.
    rejects(api.zoneCreateRequestSchema, {
      ...create,
      polygon: [
        [0, 0],
        [0.5, 0.5],
        [1, 1],
      ],
    });
    rejects(api.zoneCreateRequestSchema, {
      ...create,
      polygon: [
        [0, 0, 0],
        [1, 0],
        [1, 1],
      ],
    });
    rejects(api.zoneCreateRequestSchema, { ...create, name: "  " });
    rejects(api.zoneCreateRequestSchema, { ...create, kind: "mask" });
    rejects(api.zoneCreateRequestSchema, { ...create, inertia: 0 });
    rejects(api.zoneCreateRequestSchema, { ...create, classes: [] });
    rejects(api.zoneCreateRequestSchema, { ...create, cameraId: "garden-1" });
    const { presetId: _, ...withoutPreset } = create;
    rejects(api.zoneCreateRequestSchema, withoutPreset);
    rejects(api.zonePatchSchema, {});
    rejects(api.zonePatchSchema, { presetId: 4 });
    rejects(api.zoneParamsSchema, { cameraId: "garden-1", zoneId: "0" });
    const polygon32 = Array.from({ length: api.ZONE_MAX_POINTS }, (_, i) => {
      const a = (2 * Math.PI * i) / api.ZONE_MAX_POINTS;
      return [0.5 + 0.4 * Math.cos(a), 0.5 + 0.4 * Math.sin(a)];
    });
    expect(api.zonePolygonSchema.safeParse(polygon32).success).toBe(true);
  });

  it("validates per-camera detection settings", () => {
    rejects(api.cameraDetectionPatchSchema, {});
    rejects(api.cameraDetectionPatchSchema, { overrides: { eventRetentionDays: 5 } });
    rejects(api.cameraDetectionPatchSchema, { overrides: { minScore: 2 } });
    rejects(api.cameraDetectionPatchSchema, { enabled: "yes" });
    rejects(api.cameraDetectionPatchSchema, { overrides: { tileFps: 3 } });
    rejects(api.cameraDetectionPatchSchema, { overrides: { cropFps: 0 } });
    expect(api.TILE_FPS).toContain(api.DEFAULT_TILE_FPS);
    expect(api.CROP_FPS).toContain(api.DEFAULT_CROP_FPS);
  });

  it("validates track queries", () => {
    rejects(api.tracksQuerySchema, { limit: String(api.TRACKS_MAX_LIMIT + 1) });
    rejects(api.tracksQuerySchema, { limit: "0" });
    rejects(api.tracksQuerySchema, { from: String(T0), to: String(T0) });
    rejects(api.tracksQuerySchema, { class: "horse" });
    rejects(api.tracksQuerySchema, { cursor: "abc" });
    rejects(api.tracksQuerySchema, { cursor: `${T0}` });
    rejects(api.tracksQuerySchema, { minDurationMs: "-1" });
    rejects(api.tracksQuerySchema, { cameraId: "Garden" });
    rejects(api.trackParamsSchema, { trackId: "0192d3c4-5e6f-7a8b-9c0d-1e2f3a4b5c6d" });
    rejects(api.markersQuerySchema, { from: T0, to: T0 + api.MARKERS_MAX_SPAN_MS + 1 });
    rejects(api.trackDetailSchema, { ...trackDetail, uuid: "not-a-uuid" });
    rejects(api.trackSummarySchema, { ...trackSummary, thumbnailUrl: "https://elsewhere/x.jpg" });
    rejects(api.boxSchema, { ...box, w: 1.5 });
  });
});

describe("track cursors", () => {
  it("encode the last row and decode back", () => {
    const cursor = api.encodeTrackCursor({ startMs: T0, id: 11 });
    expect(api.trackCursorSchema.parse(cursor)).toBe(cursor);
    expect(api.decodeTrackCursor(cursor)).toEqual({ startMs: T0, id: 11 });
    expect(api.decodeTrackCursor("0-1")).toEqual({ startMs: 0, id: 1 });
  });

  it("decode garbage to null", () => {
    for (const bad of ["", "abc", "1-", "-1", "1-0", "1--2", "9999999999999999-1", `${T0}-1-2`]) {
      expect(api.decodeTrackCursor(bad), bad).toBeNull();
    }
  });
});

describe("analytics defaults", () => {
  it("are fresh objects that take the yaml's event retention", () => {
    const a = api.defaultAnalyticsSettings();
    a.classes.pop();
    a.protectedClasses.push("cat");
    const b = api.defaultAnalyticsSettings(30);
    expect(b).toEqual({ ...analyticsSettings, eventRetentionDays: 30 });
  });
});

describe("server events", () => {
  it("encode as one SSE message and parse back", () => {
    const event: api.ServerEvent = { type: "ptz.moving", cameraId: "garden-1" };
    const frame = api.encodeServerEvent(event);
    expect(frame).toBe(`data: ${JSON.stringify(event)}\n\n`);
    expect(api.parseServerEvent(frame.slice("data: ".length).trim())).toEqual(event);
  });

  it("parse returns null for garbage", () => {
    expect(api.parseServerEvent("not json")).toBeNull();
    expect(api.parseServerEvent('{"type":"nope"}')).toBeNull();
  });
});

describe("route table", () => {
  const routes = Object.entries(api.apiRoutes).flatMap(([area, table]) =>
    Object.entries(table).map(([name, route]) => ({ id: `${area}.${name}`, ...route })),
  );
  const exported = new Set<unknown>(exportedSchemas.map(([, schema]) => schema));

  it("has unique method + path pairs under /api/", () => {
    const keys = routes.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of routes) expect(r.path).toMatch(/^\/api\/[a-z0-9/:._-]*[a-z0-9]$/i);
  });

  it("declares a params schema with exactly the path's params", () => {
    for (const r of routes) {
      const names = [...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]).sort();
      const params = "params" in r ? r.params : undefined;
      if (names.length === 0) {
        expect(params, r.id).toBeUndefined();
        continue;
      }
      expect(params, r.id).toBeInstanceOf(z.ZodObject);
      expect(Object.keys((params as z.ZodObject).shape).sort(), r.id).toEqual(names);
    }
  });

  it("uses only exported schemas", () => {
    for (const r of routes) {
      for (const key of ["params", "query", "body", "response"] as const) {
        const schema = key in r ? (r as Record<string, unknown>)[key] : undefined;
        if (schema !== undefined) expect(exported.has(schema), `${r.id}.${key}`).toBe(true);
      }
    }
  });

  it("has no JSON response on non-JSON or bodyless routes", () => {
    for (const r of routes) {
      const hasResponse = "response" in r;
      if ("contentType" in r || ("status" in r && r.status === 204) || r.method === "WS") {
        expect(hasResponse, r.id).toBe(false);
      }
    }
  });

  it("leaves exactly the design's routes public", () => {
    const open = routes
      .filter((r) => "public" in r && r.public)
      .map((r) => `${r.method} ${r.path}`);
    expect(open.sort()).toEqual([
      "GET /api/auth/state",
      "GET /api/health",
      "POST /api/auth/login",
      "POST /api/auth/setup",
    ]);
  });
});

describe("apiPath", () => {
  it("fills and encodes params and appends the query", () => {
    expect(api.apiPath(api.ptzRoutes.gotoPreset.path, { cameraId: "garden-1", presetId: 3 })).toBe(
      "/api/cameras/garden-1/ptz/presets/3/goto",
    );
    expect(
      api.apiPath(
        api.recordingRoutes.vod.path,
        { cameraId: "a b" },
        { from: 1, to: 2, x: undefined },
      ),
    ).toBe("/api/recordings/a%20b/vod.m3u8?from=1&to=2");
  });

  it("throws on a missing param", () => {
    expect(() => api.apiPath(api.cameraRoutes.get.path)).toThrow(/cameraId/);
  });
});

describe("browser safety", () => {
  it("src/api imports nothing from node:", () => {
    const dir = new URL("../src/api/", import.meta.url);
    for (const file of readdirSync(dir)) {
      const text = readFileSync(new URL(file, dir), "utf8");
      expect(text, file).not.toMatch(/from\s+["']node:|require\(/);
    }
  });
});

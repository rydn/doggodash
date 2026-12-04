// Data model (phase 1 NVR + phase 2 analytics + phase 3 audio). Conventions (docs: packages/db/README.md):
// - every table is STRICT (added to the generated SQL by scripts/strictify.mjs);
// - column types are only INTEGER / REAL / TEXT / BLOB;
// - times are INTEGER UTC milliseconds with an `_ms` suffix;
// - booleans are INTEGER 0/1 guarded by a CHECK;
// - camera_id is the camera's TEXT slug everywhere.
// Change this file, then run `pnpm db:generate`; never edit a committed migration.
import { type SQLWrapper, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  customType,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/** TEXT compared case-insensitively (usernames). */
const textNoCase = customType<{ data: string; driverData: string }>({
  dataType: () => "text COLLATE NOCASE",
});

const bool = (name: string) => integer(name, { mode: "boolean" });

export const STREAM_KINDS = ["main", "sub"] as const;
export const POSE_EVENTS = [
  "startup",
  "move_start",
  "move_end",
  "goto_preset",
  "external_move",
] as const;
export const POSE_SOURCES = ["user", "system", "detected"] as const;
export const HEALTH_STATES = ["online", "offline", "idle", "degraded"] as const;
export const AUDIT_ACTORS = ["user", "system"] as const;

export const cameras = sqliteTable(
  "cameras",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    enabled: bool("enabled").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
    /** Set when the camera left cameras.yaml; the row and its footage stay until retention. */
    archivedMs: integer("archived_ms"),
  },
  (t) => [check("cameras_enabled_bool", sql`${t.enabled} IN (0, 1)`)],
);

export const cameraStreams = sqliteTable(
  "camera_streams",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: STREAM_KINDS }).notNull(),
    go2rtcName: text("go2rtc_name").notNull().unique(),
    videoCodec: text("video_codec"),
    width: integer("width"),
    height: integer("height"),
    fps: real("fps"),
    audioCodec: text("audio_codec"),
    audioRate: integer("audio_rate"),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    uniqueIndex("camera_streams_camera_kind").on(t.cameraId, t.kind),
    check("camera_streams_kind", sql`${t.kind} IN ('main', 'sub')`),
  ],
);

export const cameraPresets = sqliteTable(
  "camera_presets",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    onvifToken: text("onvif_token").notNull(),
    name: text("name").notNull(),
    pan: real("pan"),
    tilt: real("tilt"),
    zoom: real("zoom"),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
    deletedMs: integer("deleted_ms"),
  },
  (t) => [
    uniqueIndex("camera_presets_live_token")
      .on(t.cameraId, t.onvifToken)
      .where(sql`${t.deletedMs} IS NULL`),
  ],
);

export const users = sqliteTable("users", {
  id: integer("id").primaryKey(),
  username: textNoCase("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  createdMs: integer("created_ms").notNull(),
  updatedMs: integer("updated_ms").notNull(),
  passwordChangedMs: integer("password_changed_ms").notNull(),
});

export const cameraPoseLog = sqliteTable(
  "camera_pose_log",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    tsMs: integer("ts_ms").notNull(),
    event: text("event", { enum: POSE_EVENTS }).notNull(),
    pan: real("pan"),
    tilt: real("tilt"),
    zoom: real("zoom"),
    presetId: integer("preset_id").references(() => cameraPresets.id, {
      onDelete: "set null",
    }),
    source: text("source", { enum: POSE_SOURCES }).notNull(),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("camera_pose_log_camera_ts").on(t.cameraId, t.tsMs),
    check(
      "camera_pose_log_event",
      sql`${t.event} IN ('startup', 'move_start', 'move_end', 'goto_preset', 'external_move')`,
    ),
    check("camera_pose_log_source", sql`${t.source} IN ('user', 'system', 'detected')`),
  ],
);

export const recordingSegments = sqliteTable(
  "recording_segments",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    streamKind: text("stream_kind", { enum: STREAM_KINDS }).notNull(),
    /** Relative to the recordings dir: <camera>/<YYYY-MM-DD>/<HH-MM-SS>.mp4 (UTC). */
    path: text("path").notNull().unique(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    durationMs: integer("duration_ms").notNull(),
    bytes: integer("bytes").notNull(),
    videoCodec: text("video_codec"),
    audioCodec: text("audio_codec"),
    width: integer("width"),
    height: integer("height"),
    fps: real("fps"),
    hasGap: bool("has_gap").notNull().default(false),
    gapBeforeMs: integer("gap_before_ms"),
    runId: text("run_id").notNull(),
    retainUntilMs: integer("retain_until_ms"),
    createdMs: integer("created_ms").notNull(),
  },
  (t) => [
    index("recording_segments_camera_start").on(t.cameraId, t.startMs),
    index("recording_segments_end").on(t.endMs),
    index("recording_segments_camera_end").on(t.cameraId, t.endMs),
    check("recording_segments_stream_kind", sql`${t.streamKind} IN ('main', 'sub')`),
    check("recording_segments_has_gap_bool", sql`${t.hasGap} IN (0, 1)`),
    check("recording_segments_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
  ],
);

export const streamHealth = sqliteTable(
  "stream_health",
  {
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    streamKind: text("stream_kind", { enum: STREAM_KINDS }).notNull(),
    minuteMs: integer("minute_ms").notNull(),
    state: text("state", { enum: HEALTH_STATES }).notNull(),
    kbps: real("kbps"),
    fps: real("fps"),
    lastSegmentAgeMs: integer("last_segment_age_ms"),
    recorderRestarts: integer("recorder_restarts").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.cameraId, t.streamKind, t.minuteMs] }),
    check("stream_health_stream_kind", sql`${t.streamKind} IN ('main', 'sub')`),
    check("stream_health_state", sql`${t.state} IN ('online', 'offline', 'idle', 'degraded')`),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    /** sha256 hex of the session token; the token itself is never stored. */
    id: text("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdMs: integer("created_ms").notNull(),
    lastSeenMs: integer("last_seen_ms").notNull(),
    expiresMs: integer("expires_ms").notNull(),
    idleExpiresMs: integer("idle_expires_ms").notNull(),
    userAgent: text("user_agent"),
    ip: text("ip"),
  },
  (t) => [index("sessions_expires").on(t.expiresMs)],
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  /** JSON. */
  value: text("value").notNull(),
  updatedMs: integer("updated_ms").notNull(),
});

/** Kept forever. user_id and camera_id are plain values (no FK) so rows outlive what they name. */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: integer("id").primaryKey(),
    tsMs: integer("ts_ms").notNull(),
    actor: text("actor", { enum: AUDIT_ACTORS }).notNull(),
    userId: integer("user_id"),
    action: text("action").notNull(),
    cameraId: text("camera_id"),
    /** JSON, redacted before insert. */
    detail: text("detail"),
    ip: text("ip"),
  },
  (t) => [
    index("audit_log_ts").on(t.tsMs),
    index("audit_log_action_ts").on(t.action, t.tsMs),
    check("audit_log_actor", sql`${t.actor} IN ('user', 'system')`),
  ],
);

/** Outbox for ntfy; kept 90 days. */
export const notifications = sqliteTable(
  "notifications",
  {
    id: integer("id").primaryKey(),
    tsMs: integer("ts_ms").notNull(),
    kind: text("kind").notNull(),
    cameraId: text("camera_id"),
    title: text("title").notNull(),
    body: text("body").notNull(),
    priority: integer("priority").notNull().default(3),
    dedupeKey: text("dedupe_key"),
    sentMs: integer("sent_ms"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
  },
  (t) => [
    index("notifications_dedupe_ts").on(t.dedupeKey, t.tsMs),
    index("notifications_unsent").on(t.sentMs).where(sql`${t.sentMs} IS NULL`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Phase 2: vision analytics (design-4 s15). Tracks come from dd-daemon over the WS protocol;
// events_in de-duplicates replayed envelopes; analytics_coverage records where analysis ran
// so "no events" is only claimed where state = 'analysing'. Recording segments of a track are
// found by time overlap (no join table).

export const TRACK_CLASSES = ["dog", "cat", "person", "bird"] as const;
export const TRACK_END_REASONS = [
  "lost",
  "ptz_move",
  "paused",
  "stream_lost",
  "max_duration",
  "shutdown",
  "disabled",
  "daemon_restart",
] as const;
export const THUMB_STATES = ["pending", "done", "failed", "none"] as const;
export const ZONE_KINDS = ["include", "exclude"] as const;
export const COVERAGE_STATES = [
  "analysing",
  "paused_talk",
  "ptz_moving",
  "stream_error",
  "daemon_down",
  "disabled",
  "error",
] as const;

/** `<col> IN ('a', 'b')` for a CHECK over a fixed list of plain identifiers. */
const oneOf = (column: SQLWrapper, values: readonly string[]) =>
  sql`${column} IN (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;

/** A normalised coordinate or size in [0, 1]. */
const unit = (column: SQLWrapper) => sql`${column} BETWEEN 0 AND 1`;

export const zones = sqliteTable(
  "zones",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    /** NULL: applies at any pose. Presets are soft-deleted, so RESTRICT never fires in practice. */
    presetId: integer("preset_id").references(() => cameraPresets.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    kind: text("kind", { enum: ZONE_KINDS }).notNull(),
    /** JSON [[x, y], ...] in normalised coordinates, 3..32 points (shape validated by zod). */
    polygon: text("polygon").notNull(),
    /** Consecutive frames inside before a track counts as entered. */
    inertia: integer("inertia").notNull().default(3),
    /** JSON array of TRACK_CLASSES, or NULL for every analysed class. */
    classes: text("classes"),
    enabled: bool("enabled").notNull().default(true),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
    /** Soft delete: track_zones keep pointing at the row. */
    deletedMs: integer("deleted_ms"),
  },
  (t) => [
    index("zones_camera_preset").on(t.cameraId, t.presetId),
    check("zones_kind", oneOf(t.kind, ZONE_KINDS)),
    check(
      "zones_polygon_json",
      sql`json_valid(${t.polygon}) AND json_type(${t.polygon}) = 'array' AND json_array_length(${t.polygon}) BETWEEN 3 AND 32`,
    ),
    check(
      "zones_classes_json",
      sql`${t.classes} IS NULL OR (json_valid(${t.classes}) AND json_type(${t.classes}) = 'array')`,
    ),
    check("zones_inertia", sql`${t.inertia} >= 1`),
    check("zones_enabled_bool", sql`${t.enabled} IN (0, 1)`),
  ],
);

export const tracks = sqliteTable(
  "tracks",
  {
    id: integer("id").primaryKey(),
    /** The daemon's track uuid. */
    uuid: text("uuid").notNull().unique(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    class: text("class", { enum: TRACK_CLASSES }).notNull(),
    /** Daemon boot that produced the track; open tracks of an older boot are closed out. */
    bootId: text("boot_id").notNull(),
    presetId: integer("preset_id").references(() => cameraPresets.id, { onDelete: "set null" }),
    poseLogId: integer("pose_log_id").references(() => cameraPoseLog.id, {
      onDelete: "set null",
    }),
    startMs: integer("start_ms").notNull(),
    /** NULL while the track is open. */
    endMs: integer("end_ms"),
    lastSeenMs: integer("last_seen_ms").notNull(),
    endReason: text("end_reason", { enum: TRACK_END_REASONS }),
    maxScore: real("max_score").notNull(),
    medianScore: real("median_score"),
    sampleCount: integer("sample_count").notNull().default(0),
    stationaryMs: integer("stationary_ms").notNull().default(0),
    movingMs: integer("moving_ms").notNull().default(0),
    /** Best detection (thumbnail source): time and normalised box. */
    bestTsMs: integer("best_ts_ms").notNull(),
    bestX: real("best_x").notNull(),
    bestY: real("best_y").notNull(),
    bestW: real("best_w").notNull(),
    bestH: real("best_h").notNull(),
    /** Relative to the thumbnails dir: <camera>/<YYYY-MM-DD>/<uuid>.jpg. */
    thumbPath: text("thumb_path"),
    thumbState: text("thumb_state", { enum: THUMB_STATES }).notNull().default("pending"),
    createdMs: integer("created_ms").notNull(),
  },
  (t) => [
    index("tracks_camera_start").on(t.cameraId, t.startMs),
    index("tracks_camera_class_start").on(t.cameraId, t.class, t.startMs),
    index("tracks_start").on(t.startMs),
    index("tracks_end").on(t.endMs),
    index("tracks_open").on(t.cameraId, t.bootId).where(sql`${t.endMs} IS NULL`),
    check("tracks_class", oneOf(t.class, TRACK_CLASSES)),
    check(
      "tracks_end_reason",
      sql`${t.endReason} IS NULL OR ${oneOf(t.endReason, TRACK_END_REASONS)}`,
    ),
    check("tracks_end_reason_iff_closed", sql`(${t.endMs} IS NULL) = (${t.endReason} IS NULL)`),
    check("tracks_end_after_start", sql`${t.endMs} IS NULL OR ${t.endMs} >= ${t.startMs}`),
    check("tracks_last_seen_after_start", sql`${t.lastSeenMs} >= ${t.startMs}`),
    check("tracks_thumb_state", oneOf(t.thumbState, THUMB_STATES)),
    check("tracks_max_score", unit(t.maxScore)),
    check("tracks_median_score", sql`${t.medianScore} IS NULL OR ${unit(t.medianScore)}`),
    check(
      "tracks_counts",
      sql`${t.sampleCount} >= 0 AND ${t.stationaryMs} >= 0 AND ${t.movingMs} >= 0`,
    ),
    check(
      "tracks_best_box",
      sql`${unit(t.bestX)} AND ${unit(t.bestY)} AND ${unit(t.bestW)} AND ${unit(t.bestH)}`,
    ),
  ],
);

export const trackSamples = sqliteTable(
  "track_samples",
  {
    id: integer("id").primaryKey(),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    tsMs: integer("ts_ms").notNull(),
    x: real("x").notNull(),
    y: real("y").notNull(),
    w: real("w").notNull(),
    h: real("h").notNull(),
    score: real("score").notNull(),
    stationary: bool("stationary").notNull(),
  },
  (t) => [
    index("track_samples_track_ts").on(t.trackId, t.tsMs),
    index("track_samples_ts").on(t.tsMs),
    check(
      "track_samples_box",
      sql`${unit(t.x)} AND ${unit(t.y)} AND ${unit(t.w)} AND ${unit(t.h)}`,
    ),
    check("track_samples_score", unit(t.score)),
    check("track_samples_stationary_bool", sql`${t.stationary} IN (0, 1)`),
  ],
);

export const trackZones = sqliteTable(
  "track_zones",
  {
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    /** Zones are soft-deleted, so RESTRICT keeps history intact. */
    zoneId: integer("zone_id")
      .notNull()
      .references(() => zones.id, { onDelete: "restrict" }),
    enterMs: integer("enter_ms").notNull(),
    /** NULL while the track is still inside. */
    exitMs: integer("exit_ms"),
  },
  (t) => [
    primaryKey({ columns: [t.trackId, t.zoneId, t.enterMs] }),
    index("track_zones_zone_enter").on(t.zoneId, t.enterMs),
    check("track_zones_exit_after_enter", sql`${t.exitMs} IS NULL OR ${t.exitMs} >= ${t.enterMs}`),
  ],
);

/** Per-camera analytics switch and threshold overrides; global defaults live in settings. */
export const detectionSettings = sqliteTable(
  "detection_settings",
  {
    cameraId: text("camera_id")
      .primaryKey()
      .references(() => cameras.id, { onDelete: "cascade" }),
    enabled: bool("enabled").notNull().default(true),
    /** JSON object of per-camera overrides, or NULL. */
    overrides: text("overrides"),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    check("detection_settings_enabled_bool", sql`${t.enabled} IN (0, 1)`),
    check(
      "detection_settings_overrides_json",
      sql`${t.overrides} IS NULL OR (json_valid(${t.overrides}) AND json_type(${t.overrides}) = 'object')`,
    ),
  ],
);

/** Envelope ids already ingested from the daemon (idempotent replay); pruned after 14 days. */
export const eventsIn = sqliteTable(
  "events_in",
  {
    /** Envelope uuid. */
    id: text("id").primaryKey(),
    bootId: text("boot_id").notNull(),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    receivedMs: integer("received_ms").notNull(),
  },
  (t) => [index("events_in_received").on(t.receivedMs)],
);

/** Where analysis ran (or why not); one open row per camera, extended by Node. */
export const analyticsCoverage = sqliteTable(
  "analytics_coverage",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    state: text("state", { enum: COVERAGE_STATES }).notNull(),
  },
  (t) => [
    index("analytics_coverage_camera_start").on(t.cameraId, t.startMs),
    index("analytics_coverage_camera_end").on(t.cameraId, t.endMs),
    index("analytics_coverage_end").on(t.endMs),
    check("analytics_coverage_state", oneOf(t.state, COVERAGE_STATES)),
    check("analytics_coverage_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Phase 3: audio and bark detection (design-5). Bark episodes come from dd-daemon (bark.start,
// bark.end); Node attributes them to dog tracks and marks cross-camera duplicates. audio_labels
// and audio_label_spans are the user's ground truth for the evaluation: never pruned
// automatically. audio_coverage records where the daemon listened, like analytics_coverage.

export const BARK_KINDS = ["bark", "howl", "whine", "growl"] as const;
export const BARK_END_REASONS = [
  "quiet",
  "max_duration",
  "paused",
  "stream_lost",
  "disabled",
  "shutdown",
  "daemon_restart",
] as const;
export const BARK_ATTRIBUTIONS = ["pending", "visible", "other_camera", "unattributed"] as const;
export const BARK_REVIEWS = ["unreviewed", "confirmed", "corrected", "rejected"] as const;
export const AUDIO_LABELS = [
  "bark",
  "howl",
  "whine",
  "growl",
  "not_dog",
  "other_dog",
  "unsure",
] as const;
export const AUDIO_LABEL_SOURCES = ["episode", "manual"] as const;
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

/** A label covers at most 10 minutes; a labelled span at most a day; notes at most 500 chars. */
const AUDIO_LABEL_MAX_MS = 600_000;
const AUDIO_LABEL_SPAN_MAX_MS = 86_400_000;
const AUDIO_NOTE_MAX = 500;

/** NULL or a JSON object. */
const jsonObjectOrNull = (column: SQLWrapper) =>
  sql`${column} IS NULL OR (json_valid(${column}) AND json_type(${column}) = 'object')`;

export const barkEpisodes = sqliteTable(
  "bark_episodes",
  {
    id: integer("id").primaryKey(),
    /** The daemon's episode uuid. */
    uuid: text("uuid").notNull().unique(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    /** Daemon boot that produced the episode; open episodes of an older boot are closed out. */
    bootId: text("boot_id").notNull(),
    startMs: integer("start_ms").notNull(),
    /** NULL while the episode is open (set with end_reason). */
    endMs: integer("end_ms"),
    kind: text("kind", { enum: BARK_KINDS }).notNull(),
    endReason: text("end_reason", { enum: BARK_END_REASONS }),
    // The columns down to scores are NULL until bark.end.
    barkCount: integer("bark_count"),
    windows: integer("windows"),
    positiveWindows: integer("positive_windows"),
    peakScore: real("peak_score"),
    peakMs: integer("peak_ms"),
    meanScore: real("mean_score"),
    confidence: real("confidence"),
    /** JSON KindPeaks {bark, howl, whine, growl, dog}. */
    peaks: text("peaks"),
    peakDbfs: real("peak_dbfs"),
    clipStartMs: integer("clip_start_ms"),
    clipEndMs: integer("clip_end_ms"),
    /** JSON WindowScores {hopMs, firstMs, bark[], howl[], whine[], growl[]} (bytes 0..255). */
    scores: text("scores"),
    /** The tagger that scored it ("yamnet", "tone"). */
    tagger: text("tagger").notNull(),
    headVersion: integer("head_version"),
    /** The episode this one continues after max_duration. */
    continuationOfId: integer("continuation_of_id").references(
      (): AnySQLiteColumn => barkEpisodes.id,
      { onDelete: "set null" },
    ),
    /** Another camera's louder episode of the same sound (skipped by household stats). */
    duplicateOfId: integer("duplicate_of_id").references((): AnySQLiteColumn => barkEpisodes.id, {
      onDelete: "set null",
    }),
    attribution: text("attribution", { enum: BARK_ATTRIBUTIONS }).notNull().default("pending"),
    trackId: integer("track_id").references(() => tracks.id, { onDelete: "set null" }),
    attributionConfidence: real("attribution_confidence"),
    /** Dog tracks that overlapped the episode when it was attributed. */
    attributionCandidates: integer("attribution_candidates").notNull().default(0),
    review: text("review", { enum: BARK_REVIEWS }).notNull().default("unreviewed"),
    createdMs: integer("created_ms").notNull(),
  },
  (t) => [
    index("bark_episodes_camera_start").on(t.cameraId, t.startMs),
    index("bark_episodes_start").on(t.startMs),
    index("bark_episodes_end").on(t.endMs),
    index("bark_episodes_track").on(t.trackId),
    index("bark_episodes_open").on(t.cameraId, t.bootId).where(sql`${t.endMs} IS NULL`),
    // Child-side indexes of the self references, so deleting (pruning) episodes stays cheap.
    index("bark_episodes_continuation")
      .on(t.continuationOfId)
      .where(sql`${t.continuationOfId} IS NOT NULL`),
    index("bark_episodes_duplicate").on(t.duplicateOfId).where(sql`${t.duplicateOfId} IS NOT NULL`),
    check("bark_episodes_kind", oneOf(t.kind, BARK_KINDS)),
    check(
      "bark_episodes_end_reason",
      sql`${t.endReason} IS NULL OR ${oneOf(t.endReason, BARK_END_REASONS)}`,
    ),
    check(
      "bark_episodes_end_reason_iff_closed",
      sql`(${t.endMs} IS NULL) = (${t.endReason} IS NULL)`,
    ),
    check("bark_episodes_end_after_start", sql`${t.endMs} IS NULL OR ${t.endMs} >= ${t.startMs}`),
    check(
      "bark_episodes_clip",
      sql`${t.clipStartMs} IS NULL OR ${t.clipEndMs} IS NULL OR ${t.clipEndMs} >= ${t.clipStartMs}`,
    ),
    check("bark_episodes_attribution", oneOf(t.attribution, BARK_ATTRIBUTIONS)),
    check("bark_episodes_review", oneOf(t.review, BARK_REVIEWS)),
    check(
      "bark_episodes_scores_unit",
      sql`(${t.peakScore} IS NULL OR ${unit(t.peakScore)}) AND (${t.meanScore} IS NULL OR ${unit(t.meanScore)}) AND (${t.confidence} IS NULL OR ${unit(t.confidence)}) AND (${t.attributionConfidence} IS NULL OR ${unit(t.attributionConfidence)})`,
    ),
    check(
      "bark_episodes_counts",
      sql`(${t.barkCount} IS NULL OR ${t.barkCount} >= 0) AND (${t.windows} IS NULL OR ${t.windows} >= 0) AND (${t.positiveWindows} IS NULL OR ${t.positiveWindows} >= 0) AND ${t.attributionCandidates} >= 0`,
    ),
    check("bark_episodes_peaks_json", jsonObjectOrNull(t.peaks)),
    check("bark_episodes_scores_json", jsonObjectOrNull(t.scores)),
  ],
);

export const audioLabels = sqliteTable(
  "audio_labels",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    /** The episode this label reviews; NULL for manual labels or once the episode was pruned. */
    episodeId: integer("episode_id").references(() => barkEpisodes.id, { onDelete: "set null" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    label: text("label", { enum: AUDIO_LABELS }).notNull(),
    barkCount: integer("bark_count"),
    source: text("source", { enum: AUDIO_LABEL_SOURCES }).notNull(),
    note: text("note"),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    uniqueIndex("audio_labels_episode").on(t.episodeId).where(sql`${t.episodeId} IS NOT NULL`),
    index("audio_labels_camera_start").on(t.cameraId, t.startMs),
    check("audio_labels_label", oneOf(t.label, AUDIO_LABELS)),
    check("audio_labels_source", oneOf(t.source, AUDIO_LABEL_SOURCES)),
    check(
      "audio_labels_times",
      sql`${t.endMs} >= ${t.startMs} AND ${t.endMs} - ${t.startMs} <= ${sql.raw(String(AUDIO_LABEL_MAX_MS))}`,
    ),
    check("audio_labels_bark_count", sql`${t.barkCount} IS NULL OR ${t.barkCount} >= 0`),
    check(
      "audio_labels_note",
      sql`${t.note} IS NULL OR length(${t.note}) <= ${sql.raw(String(AUDIO_NOTE_MAX))}`,
    ),
  ],
);

/** Time a person reviewed completely; spans protect their footage from retention. */
export const audioLabelSpans = sqliteTable(
  "audio_label_spans",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    complete: bool("complete").notNull().default(false),
    /** Kept for the final evaluation: never tuned on. */
    heldOut: bool("held_out").notNull().default(false),
    note: text("note"),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    index("audio_label_spans_camera_start").on(t.cameraId, t.startMs),
    check(
      "audio_label_spans_times",
      sql`${t.endMs} > ${t.startMs} AND ${t.endMs} - ${t.startMs} <= ${sql.raw(String(AUDIO_LABEL_SPAN_MAX_MS))}`,
    ),
    check("audio_label_spans_complete_bool", sql`${t.complete} IN (0, 1)`),
    check("audio_label_spans_held_out_bool", sql`${t.heldOut} IN (0, 1)`),
    check(
      "audio_label_spans_note",
      sql`${t.note} IS NULL OR length(${t.note}) <= ${sql.raw(String(AUDIO_NOTE_MAX))}`,
    ),
  ],
);

/** Where the daemon listened (or why not); one open row per camera, extended by Node. */
export const audioCoverage = sqliteTable(
  "audio_coverage",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    state: text("state", { enum: AUDIO_COVERAGE_STATES }).notNull(),
  },
  (t) => [
    index("audio_coverage_camera_start").on(t.cameraId, t.startMs),
    index("audio_coverage_camera_end").on(t.cameraId, t.endMs),
    index("audio_coverage_end").on(t.endMs),
    check("audio_coverage_state", oneOf(t.state, AUDIO_COVERAGE_STATES)),
    check("audio_coverage_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
  ],
);

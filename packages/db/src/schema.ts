// Data model (phase 1 NVR + phase 2 analytics + phase 3 audio + phase 4 identity + phase 5 stats). Conventions (docs: packages/db/README.md):
// - every table is STRICT (added to the generated SQL by scripts/strictify.mjs);
// - column types are only INTEGER / REAL / TEXT / BLOB;
// - times are INTEGER UTC milliseconds with an `_ms` suffix;
// - booleans are INTEGER 0/1 guarded by a CHECK;
// - camera_id is the camera's TEXT slug everywhere.
// Change this file, then run `pnpm db:generate`; never edit a committed migration.
import { type SQLWrapper, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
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
    /**
     * Phase 4: top speed in body lengths per second (track.end); NULL while open or from older
     * daemons. No CHECK: adding one would make drizzle rebuild the table (Node validates >= 0).
     */
    maxSpeed: real("max_speed"),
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
    /** Phase 4: body lengths per second, NULL from older daemons (no CHECK, like max_speed). */
    speed: real("speed"),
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

// ---------------------------------------------------------------------------------------------
// Phase 4: dog identity and activity (design-4, design-5). dd-daemon sends track.embedding
// (DINOv2-S vectors of dog crops); the user's crop labels build a per-lighting gallery; Node
// matches each track against it (track_identities, auto_* never touched by a correction).
// crop_labels and identity_spans are ground truth: never pruned automatically, and a labelled
// embedding cannot be deleted (RESTRICT). Activity rows are derived from ended tracks.

export const IDENTITY_LABELS = ["dog", "not_ours", "unsure", "bad_crop"] as const;
export const POSTURES = ["lying", "sitting", "standing", "other"] as const;
export const LIGHTINGS = ["day", "ir"] as const;
export const EMBED_SOURCES = ["sub", "main"] as const;
export const AUTO_IDENTITY_STATUSES = ["pending", "dog", "not_ours", "unknown"] as const;
export const IDENTITY_CORRECTIONS = ["dog", "not_ours", "mixed", "not_a_dog"] as const;
export const EFFECTIVE_IDENTITY_STATUSES = [
  "pending",
  "dog",
  "not_ours",
  "unknown",
  "mixed",
  "not_a_dog",
] as const;
export const ACTIVITY_STATES = ["stationary", "walking", "running"] as const;
export const INTERACTION_KINDS = ["playing"] as const;

const DOG_NAME_MAX = 40;
/** A span covers at most 8 days (a held-out week plus slack). */
const IDENTITY_SPAN_MAX_MS = 8 * 86_400_000;
const IDENTITY_NOTE_MAX = 500;
/** Embedding dimension bounds (DINOv2-S: 384). */
const EMBED_DIM_MAX = 4096;

/**
 * `<status> IS 'dog'` exactly when `<dogId>` is set. IS (not =) so a NULL status cannot slip a
 * dog id past the CHECK.
 */
const dogIff = (status: SQLWrapper, dogId: SQLWrapper) =>
  sql`(${status} IS 'dog') = (${dogId} IS NOT NULL)`;

/** NULL or one of `values`. */
const oneOfOrNull = (column: SQLWrapper, values: readonly string[]) =>
  sql`${column} IS NULL OR ${oneOf(column, values)}`;

/** Animal keypoints of a pose (AP-10K order); a pose BLOB is POSE_KEYPOINTS x 3 f32 LE. */
export const POSE_KEYPOINTS = 17;
export const POSE_BYTES = POSE_KEYPOINTS * 3 * 4;

/** A pose BLOB of POSE_BYTES with its model, or neither. */
const poseCheck = (pose: SQLWrapper, model: SQLWrapper) =>
  sql`(${pose} IS NULL AND ${model} IS NULL) OR (${pose} IS NOT NULL AND ${model} IS NOT NULL AND length(${pose}) = ${sql.raw(String(POSE_BYTES))} AND length(${model}) BETWEEN 1 AND 100)`;

export const dogs = sqliteTable(
  "dogs",
  {
    id: integer("id").primaryKey(),
    /** User data: never logged (audit details carry the id only). Case-insensitive. */
    name: textNoCase("name").notNull(),
    /** "#rrggbb", lowercase. */
    color: text("color").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
    /** Dogs are never deleted once referenced: archived ones leave the gallery and the UI keys. */
    archivedMs: integer("archived_ms"),
  },
  (t) => [
    uniqueIndex("dogs_active_name").on(t.name).where(sql`${t.archivedMs} IS NULL`),
    check(
      "dogs_name",
      sql`length(${t.name}) BETWEEN 1 AND ${sql.raw(String(DOG_NAME_MAX))} AND trim(${t.name}) = ${t.name}`,
    ),
    check(
      "dogs_color",
      sql`length(${t.color}) = 7 AND ${t.color} GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'`,
    ),
    check("dogs_sort_order", sql`${t.sortOrder} >= 0`),
  ],
);

export const trackEmbeddings = sqliteTable(
  "track_embeddings",
  {
    id: integer("id").primaryKey(),
    /** The daemon's embeddingId (duplicates from a replay are ignored). */
    uuid: text("uuid").notNull().unique(),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    tsMs: integer("ts_ms").notNull(),
    /** The crop's box, normalised to the frame. */
    x: real("x").notNull(),
    y: real("y").notNull(),
    w: real("w").notNull(),
    h: real("h").notNull(),
    source: text("source", { enum: EMBED_SOURCES }).notNull(),
    lighting: text("lighting", { enum: LIGHTINGS }).notNull(),
    /** Box height in pixels of the frame the crop was cut from. */
    pxH: integer("px_h").notNull(),
    score: real("score").notNull(),
    stationary: bool("stationary").notNull(),
    /** "dinov2-s:<sha12>" or "fake": the gallery only uses embeddings of the current model. */
    model: text("model").notNull(),
    dim: integer("dim").notNull(),
    /** dim x f32 little-endian, L2-normalised. */
    vector: blob("vector", { mode: "buffer" }).notNull(),
    /** JSON Posture {lying, sitting, standing, other} from the posture head, or NULL. */
    posture: text("posture"),
    /** Relative to the crops dir: <camera>/<YYYY-MM-DD>/<uuid>.jpg; NULL once pruned or unwritten. */
    cropPath: text("crop_path"),
    createdMs: integer("created_ms").notNull(),
    /** Phase 6: POSE_KEYPOINTS x (x, y, score) f32 LE, x/y normalised to the frame; or NULL. */
    pose: blob("pose", { mode: "buffer" }),
    /** "rtmpose-m-ap10k:<sha12>" or "fake"; set exactly when pose is. */
    poseModel: text("pose_model"),
  },
  (t) => [
    index("track_embeddings_track_ts").on(t.trackId, t.tsMs),
    index("track_embeddings_camera_ts").on(t.cameraId, t.tsMs),
    index("track_embeddings_ts").on(t.tsMs),
    check(
      "track_embeddings_box",
      sql`${unit(t.x)} AND ${unit(t.y)} AND ${unit(t.w)} AND ${unit(t.h)}`,
    ),
    check("track_embeddings_source", oneOf(t.source, EMBED_SOURCES)),
    check("track_embeddings_lighting", oneOf(t.lighting, LIGHTINGS)),
    check("track_embeddings_px_h", sql`${t.pxH} >= 0`),
    check("track_embeddings_score", unit(t.score)),
    check("track_embeddings_stationary_bool", sql`${t.stationary} IN (0, 1)`),
    check(
      "track_embeddings_vector",
      sql`${t.dim} BETWEEN 1 AND ${sql.raw(String(EMBED_DIM_MAX))} AND length(${t.vector}) = ${t.dim} * 4`,
    ),
    check("track_embeddings_posture_json", jsonObjectOrNull(t.posture)),
    check("track_embeddings_pose", poseCheck(t.pose, t.poseModel)),
  ],
);

/** The user's label of one crop: identity and posture are independent, not both NULL. */
export const cropLabels = sqliteTable(
  "crop_labels",
  {
    /** RESTRICT: pruning never deletes a labelled embedding. */
    embeddingId: integer("embedding_id")
      .primaryKey()
      .references(() => trackEmbeddings.id, { onDelete: "restrict" }),
    identity: text("identity", { enum: IDENTITY_LABELS }),
    dogId: integer("dog_id").references(() => dogs.id, { onDelete: "restrict" }),
    posture: text("posture", { enum: POSTURES }),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    index("crop_labels_dog").on(t.dogId).where(sql`${t.dogId} IS NOT NULL`),
    check("crop_labels_identity", oneOfOrNull(t.identity, IDENTITY_LABELS)),
    check("crop_labels_posture", oneOfOrNull(t.posture, POSTURES)),
    check("crop_labels_dog_iff_dog", dogIff(t.identity, t.dogId)),
    check("crop_labels_not_empty", sql`${t.identity} IS NOT NULL OR ${t.posture} IS NOT NULL`),
  ],
);

/** One row per track: the matcher's result (auto_*), the user's correction, and the effective one. */
export const trackIdentities = sqliteTable(
  "track_identities",
  {
    trackId: integer("track_id")
      .primaryKey()
      .references(() => tracks.id, { onDelete: "cascade" }),
    autoStatus: text("auto_status", { enum: AUTO_IDENTITY_STATUSES }).notNull().default("pending"),
    autoDogId: integer("auto_dog_id").references(() => dogs.id, { onDelete: "restrict" }),
    autoConfidence: real("auto_confidence"),
    /** JSON {dogs: {"<id>": n}, notOurs, unknown, total, reason?}. */
    autoVotes: text("auto_votes"),
    /** Embeddings the auto identity was computed from. */
    embeddings: integer("embeddings").notNull().default(0),
    /** The gallery revision of the computation (the re-identify job skips current rows). */
    galleryRev: integer("gallery_rev"),
    computedMs: integer("computed_ms"),
    correction: text("correction", { enum: IDENTITY_CORRECTIONS }),
    correctionDogId: integer("correction_dog_id").references(() => dogs.id, {
      onDelete: "restrict",
    }),
    correctedMs: integer("corrected_ms"),
    /** correction ?? auto, denormalised for the track list filters. */
    effectiveStatus: text("effective_status", { enum: EFFECTIVE_IDENTITY_STATUSES })
      .notNull()
      .default("pending"),
    effectiveDogId: integer("effective_dog_id").references(() => dogs.id, {
      onDelete: "restrict",
    }),
  },
  (t) => [
    index("track_identities_effective_dog").on(t.effectiveDogId),
    index("track_identities_effective_status").on(t.effectiveStatus),
    index("track_identities_corrected").on(t.trackId).where(sql`${t.correction} IS NOT NULL`),
    check("track_identities_auto_status", oneOf(t.autoStatus, AUTO_IDENTITY_STATUSES)),
    check("track_identities_auto_dog", dogIff(t.autoStatus, t.autoDogId)),
    check(
      "track_identities_auto_confidence",
      sql`${t.autoConfidence} IS NULL OR ${unit(t.autoConfidence)}`,
    ),
    check("track_identities_auto_votes_json", jsonObjectOrNull(t.autoVotes)),
    check("track_identities_embeddings", sql`${t.embeddings} >= 0`),
    check("track_identities_correction", oneOfOrNull(t.correction, IDENTITY_CORRECTIONS)),
    check("track_identities_correction_dog", dogIff(t.correction, t.correctionDogId)),
    check(
      "track_identities_corrected_iff",
      sql`(${t.correction} IS NULL) = (${t.correctedMs} IS NULL)`,
    ),
    check(
      "track_identities_effective_status",
      oneOf(t.effectiveStatus, EFFECTIVE_IDENTITY_STATUSES),
    ),
    check("track_identities_effective_dog", dogIff(t.effectiveStatus, t.effectiveDogId)),
  ],
);

/** Time whose dog tracks the user labelled (truth); held-out spans are never tuned on. */
export const identitySpans = sqliteTable(
  "identity_spans",
  {
    id: integer("id").primaryKey(),
    /** NULL: every camera. */
    cameraId: text("camera_id").references(() => cameras.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    complete: bool("complete").notNull().default(false),
    heldOut: bool("held_out").notNull().default(false),
    note: text("note"),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    index("identity_spans_start").on(t.startMs),
    index("identity_spans_camera_start").on(t.cameraId, t.startMs),
    check(
      "identity_spans_times",
      sql`${t.endMs} > ${t.startMs} AND ${t.endMs} - ${t.startMs} <= ${sql.raw(String(IDENTITY_SPAN_MAX_MS))}`,
    ),
    check("identity_spans_complete_bool", sql`${t.complete} IN (0, 1)`),
    check("identity_spans_held_out_bool", sql`${t.heldOut} IN (0, 1)`),
    check(
      "identity_spans_note",
      sql`${t.note} IS NULL OR length(${t.note}) <= ${sql.raw(String(IDENTITY_NOTE_MAX))}`,
    ),
  ],
);

/** What a dog-group track did, in segments (replaced whenever the track is re-derived). */
export const activitySegments = sqliteTable(
  "activity_segments",
  {
    id: integer("id").primaryKey(),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    presetId: integer("preset_id").references(() => cameraPresets.id, { onDelete: "set null" }),
    /** The track's effective dog (denormalised; NULL unless one of the user's dogs). */
    dogId: integer("dog_id").references(() => dogs.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    state: text("state", { enum: ACTIVITY_STATES }).notNull(),
    /** Stationary segments only (posture head); NULL otherwise. */
    posture: text("posture", { enum: POSTURES }),
    /** Body lengths per second. */
    meanSpeed: real("mean_speed").notNull(),
    samples: integer("samples").notNull(),
    /** Phase 6: share of the segment's posed samples with the nose below the withers; NULL unknown. */
    headDownRatio: real("head_down_ratio"),
    /** Phase 6: share of the segment's samples that had a usable pose; NULL before phase 6. */
    poseCoverage: real("pose_coverage"),
  },
  (t) => [
    uniqueIndex("activity_segments_track_start").on(t.trackId, t.startMs),
    index("activity_segments_dog_start").on(t.dogId, t.startMs),
    index("activity_segments_camera_start").on(t.cameraId, t.startMs),
    check("activity_segments_state", oneOf(t.state, ACTIVITY_STATES)),
    check("activity_segments_posture", oneOfOrNull(t.posture, POSTURES)),
    check("activity_segments_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
    check("activity_segments_counts", sql`${t.meanSpeed} >= 0 AND ${t.samples} >= 0`),
    check(
      "activity_segments_pose_ratios",
      sql`(${t.headDownRatio} IS NULL OR ${unit(t.headDownRatio)}) AND (${t.poseCoverage} IS NULL OR ${unit(t.poseCoverage)})`,
    ),
  ],
);

/** Visits of a zone: one known dog's tracks merge across short gaps; others one per track. */
export const zoneVisits = sqliteTable(
  "zone_visits",
  {
    id: integer("id").primaryKey(),
    zoneId: integer("zone_id")
      .notNull()
      .references(() => zones.id, { onDelete: "restrict" }),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    dogId: integer("dog_id").references(() => dogs.id, { onDelete: "restrict" }),
    firstTrackId: integer("first_track_id").references(() => tracks.id, { onDelete: "set null" }),
    enterMs: integer("enter_ms").notNull(),
    /** NULL while the visit is open. */
    exitMs: integer("exit_ms"),
    /** Time actually inside (gaps between merged tracks excluded). */
    dwellMs: integer("dwell_ms").notNull(),
    /** The zone of the same dog's previous visit (a transition). */
    fromZoneId: integer("from_zone_id").references(() => zones.id, {
      onDelete: "restrict",
    }),
    tracks: integer("tracks").notNull().default(1),
  },
  (t) => [
    index("zone_visits_dog_enter").on(t.dogId, t.enterMs),
    index("zone_visits_zone_enter").on(t.zoneId, t.enterMs),
    index("zone_visits_first_track").on(t.firstTrackId).where(sql`${t.firstTrackId} IS NOT NULL`),
    check("zone_visits_exit_after_enter", sql`${t.exitMs} IS NULL OR ${t.exitMs} >= ${t.enterMs}`),
    check("zone_visits_counts", sql`${t.dwellMs} >= 0 AND ${t.tracks} >= 0`),
  ],
);

/** Two dog-group tracks of one camera playing (track_a_id < track_b_id). */
export const interactions = sqliteTable(
  "interactions",
  {
    id: integer("id").primaryKey(),
    kind: text("kind", { enum: INTERACTION_KINDS }).notNull(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    trackAId: integer("track_a_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    trackBId: integer("track_b_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    /** Effective identities (NULL unless one of the user's dogs). */
    dogAId: integer("dog_a_id").references(() => dogs.id, { onDelete: "restrict" }),
    dogBId: integer("dog_b_id").references(() => dogs.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    score: real("score").notNull(),
  },
  (t) => [
    uniqueIndex("interactions_pair_start").on(t.trackAId, t.trackBId, t.startMs),
    index("interactions_track_b").on(t.trackBId),
    index("interactions_camera_start").on(t.cameraId, t.startMs),
    index("interactions_start").on(t.startMs),
    check("interactions_kind", oneOf(t.kind, INTERACTION_KINDS)),
    check("interactions_track_order", sql`${t.trackAId} < ${t.trackBId}`),
    check("interactions_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
    check("interactions_score", unit(t.score)),
  ],
);

// ---------------------------------------------------------------------------------------------
// Phase 5 statistics (migration 0004_stats). Rollups are DERIVED from the source tables above and
// rebuilt idempotently per key range; they are never pruned and carry the history once retention
// has removed the raw rows. Days are LOCAL calendar days ('YYYY-MM-DD') in the stats timezone.

/**
 * dog_key of the rollup tables. A plain INTEGER (no FK, because of the sentinels): > 0 is dogs.id.
 * Mirrored in @doggodash/shared api/stats.ts.
 */
export const DOG_KEY_HOUSEHOLD = 0;
/** Dog-group track not identified (unknown, pending, mixed). */
export const DOG_KEY_UNKNOWN = -1;
/** Held-out span, uncorrected (blind review): never counted under the matcher's dog. */
export const DOG_KEY_HIDDEN = -2;
/** Other animals: effective not_ours, cats, birds. */
export const DOG_KEY_OTHER_ANIMAL = -3;
/** Person (heat_grid only). */
export const DOG_KEY_PERSON = -4;
/** rollup_day.camera_key of the household merge of every camera. */
export const CAMERA_KEY_ALL = "*";
export const HEAT_PERIODS = ["day", "night"] as const;
export const HEAT_COLS = 64;
export const HEAT_ROWS = 36;
const MINUTE_MS = 60_000;
const ROLLUP_REASONS_MAX = 200;

/** 'YYYY-MM-DD' shape (calendar validity is the writer's job). */
const isDay = (column: SQLWrapper) =>
  sql`${column} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'`;

/** Every column BETWEEN lo AND hi. */
const allBetween = (columns: SQLWrapper[], lo: number, hi: number) =>
  sql.join(
    columns.map((c) => sql`${c} BETWEEN ${sql.raw(String(lo))} AND ${sql.raw(String(hi))}`),
    sql` AND `,
  );

/** Every column >= 0 (NULL passes, as in any CHECK). */
const allNonNegative = (columns: SQLWrapper[]) =>
  sql.join(
    columns.map((c) => sql`${c} >= 0`),
    sql` AND `,
  );

const zeroInt = (name: string) => integer(name).notNull().default(0);

/**
 * Per camera, per UTC minute, per dog_key. Dog rows (dog_key != 0) only when non-zero; the camera
 * row (dog_key 0) exists for every closed minute and carries coverage, health and household totals.
 */
export const rollupMinute = sqliteTable(
  "rollup_minute",
  {
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    /** UTC ms, a multiple of 60000. */
    minuteMs: integer("minute_ms").notNull(),
    dogKey: integer("dog_key").notNull(),
    // dog rows
    visibleMs: zeroInt("visible_ms"),
    /** walking + running */
    activeMs: zeroInt("active_ms"),
    runningMs: zeroInt("running_ms"),
    /** stationary */
    restingMs: zeroInt("resting_ms"),
    /** Sum of mean_speed x dt, in body lengths. */
    distanceBl: real("distance_bl").notNull().default(0),
    // dog rows and the camera row (all non-duplicate, non-rejected episodes of the camera)
    barkMs: zeroInt("bark_ms"),
    /** Episodes STARTING in the minute. */
    barkEpisodes: zeroInt("bark_episodes"),
    barkCount: zeroInt("bark_count"),
    // camera row
    onlineMs: zeroInt("online_ms"),
    analysedMs: zeroInt("analysed_ms"),
    listeningMs: zeroInt("listening_ms"),
    personMs: zeroInt("person_ms"),
    otherAnimalMs: zeroInt("other_animal_ms"),
    dogPersonMs: zeroInt("dog_person_ms"),
    togetherMs: zeroInt("together_ms"),
  },
  (t) => [
    primaryKey({ columns: [t.cameraId, t.minuteMs, t.dogKey] }),
    index("rollup_minute_dog_minute").on(t.dogKey, t.minuteMs),
    check("rollup_minute_aligned", sql`${t.minuteMs} % ${sql.raw(String(MINUTE_MS))} = 0`),
    check("rollup_minute_dog_key", sql`${t.dogKey} >= ${sql.raw(String(DOG_KEY_OTHER_ANIMAL))}`),
    check(
      "rollup_minute_ms",
      allBetween(
        [
          t.visibleMs,
          t.activeMs,
          t.runningMs,
          t.restingMs,
          t.barkMs,
          t.onlineMs,
          t.analysedMs,
          t.listeningMs,
          t.personMs,
          t.otherAnimalMs,
          t.dogPersonMs,
          t.togetherMs,
        ],
        0,
        MINUTE_MS,
      ),
    ),
    check("rollup_minute_counts", allNonNegative([t.barkEpisodes, t.barkCount, t.distanceBl])),
  ],
);

/**
 * Per local day, per camera (or '*' = household merge by interval union), per dog_key. JSON
 * columns are NULL or a JSON object (see design: kinds, pairs, zones, hourly).
 */
export const rollupDay = sqliteTable(
  "rollup_day",
  {
    day: text("day").notNull(),
    /** A camera id or '*' (no FK). */
    cameraKey: text("camera_key").notNull(),
    dogKey: integer("dog_key").notNull(),
    // activity
    visibleMs: zeroInt("visible_ms"),
    activeMs: zeroInt("active_ms"),
    runningMs: zeroInt("running_ms"),
    restingMs: zeroInt("resting_ms"),
    distanceBl: real("distance_bl").notNull().default(0),
    longestRestMs: zeroInt("longest_rest_ms"),
    longestRestStartMs: integer("longest_rest_start_ms"),
    firstActiveMs: integer("first_active_ms"),
    lastActiveMs: integer("last_active_ms"),
    // barks
    barkMs: zeroInt("bark_ms"),
    barkEpisodes: zeroInt("bark_episodes"),
    barkCount: zeroInt("bark_count"),
    /** A continuation chain counts as one bout. */
    longestBoutMs: zeroInt("longest_bout_ms"),
    /** Plain id, no FK: episodes are pruned at trackRetentionDays. */
    longestBoutEpisodeId: integer("longest_bout_episode_id"),
    longestBoutCameraId: text("longest_bout_camera_id"),
    longestBoutStartMs: integer("longest_bout_start_ms"),
    /** JSON {bark, howl, whine, growl}: ms each. */
    kinds: text("kinds"),
    // household / camera
    personMs: zeroInt("person_ms"),
    otherAnimalMs: zeroInt("other_animal_ms"),
    dogPersonMs: zeroInt("dog_person_ms"),
    togetherMs: zeroInt("together_ms"),
    /** JSON {"<dogA>-<dogB>": ms} ('*' rows only). */
    pairs: text("pairs"),
    /** JSON {"<zoneId>": {visits, dwellMs, transitionsFrom: {"<fromZoneId>": n}}}. */
    zones: text("zones"),
    /** JSON {visibleMs[24], activeMs[24], restingMs[24], barkMs[24], barkEpisodes[24]} by local wall hour. */
    hourly: text("hourly"),
    // quality (dog_key 0 rows)
    /** Enabled cameras x day length (DST aware). */
    expectedMs: zeroInt("expected_ms"),
    onlineMs: zeroInt("online_ms"),
    analysedMs: zeroInt("analysed_ms"),
    listeningMs: zeroInt("listening_ms"),
    tracks: zeroInt("tracks"),
    tracksIdentified: zeroInt("tracks_identified"),
    tracksUnknown: zeroInt("tracks_unknown"),
    tracksHidden: zeroInt("tracks_hidden"),
    corrections: zeroInt("corrections"),
    embeddings: zeroInt("embeddings"),
    builtMs: integer("built_ms").notNull(),
    /** Bit per column group kept from an older build because its source was pruned. */
    horizonFlags: zeroInt("horizon_flags"),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.cameraKey, t.dogKey] }),
    index("rollup_day_dog_day").on(t.dogKey, t.day),
    check("rollup_day_day", isDay(t.day)),
    check("rollup_day_camera_key", sql`length(${t.cameraKey}) > 0`),
    check("rollup_day_dog_key", sql`${t.dogKey} >= ${sql.raw(String(DOG_KEY_OTHER_ANIMAL))}`),
    check("rollup_day_kinds", jsonObjectOrNull(t.kinds)),
    check("rollup_day_pairs", jsonObjectOrNull(t.pairs)),
    check("rollup_day_zones", jsonObjectOrNull(t.zones)),
    check("rollup_day_hourly", jsonObjectOrNull(t.hourly)),
    check(
      "rollup_day_non_negative",
      allNonNegative([
        t.visibleMs,
        t.activeMs,
        t.runningMs,
        t.restingMs,
        t.distanceBl,
        t.longestRestMs,
        t.barkMs,
        t.barkEpisodes,
        t.barkCount,
        t.longestBoutMs,
        t.personMs,
        t.otherAnimalMs,
        t.dogPersonMs,
        t.togetherMs,
        t.expectedMs,
        t.onlineMs,
        t.analysedMs,
        t.listeningMs,
        t.tracks,
        t.tracksIdentified,
        t.tracksUnknown,
        t.tracksHidden,
        t.corrections,
        t.embeddings,
        t.horizonFlags,
      ]),
    ),
  ],
);

/**
 * Where things were, per camera pose, local day, day/night period and dog_key (0 = all dog-group,
 * > 0 dog, -3 other animals, -4 person): a cols x rows grid of uint32 LE sample-seconds,
 * raw-deflated (apps/server stats/heat-codec.ts).
 */
export const heatGrid = sqliteTable(
  "heat_grid",
  {
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    /** camera_presets.id; 0 = no saved preset ("unsaved pose"). Plain int, no FK. */
    presetKey: integer("preset_key").notNull(),
    day: text("day").notNull(),
    period: text("period", { enum: HEAT_PERIODS }).notNull(),
    dogKey: integer("dog_key").notNull(),
    cols: integer("cols").notNull().default(HEAT_COLS),
    rows: integer("rows").notNull().default(HEAT_ROWS),
    /** Sample-seconds in the grid. */
    samples: integer("samples").notNull(),
    cells: blob("cells", { mode: "buffer" }).notNull(),
    builtMs: integer("built_ms").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.cameraId, t.presetKey, t.day, t.period, t.dogKey] }),
    index("heat_grid_day").on(t.day),
    check("heat_grid_day_shape", isDay(t.day)),
    check("heat_grid_period", oneOf(t.period, HEAT_PERIODS)),
    check(
      "heat_grid_dog_key",
      sql`${t.dogKey} >= ${sql.raw(String(DOG_KEY_HOUSEHOLD))} OR ${t.dogKey} IN (${sql.raw(String(DOG_KEY_OTHER_ANIMAL))}, ${sql.raw(String(DOG_KEY_PERSON))})`,
    ),
    check("heat_grid_preset_key", sql`${t.presetKey} >= 0`),
    check("heat_grid_size", sql`${t.cols} > 0 AND ${t.rows} > 0 AND ${t.samples} >= 0`),
  ],
);

/** Local days whose rollups (minute, day, heat) need a rebuild. */
export const rollupDirty = sqliteTable(
  "rollup_dirty",
  {
    day: text("day").primaryKey(),
    firstMarkedMs: integer("first_marked_ms").notNull(),
    lastMarkedMs: integer("last_marked_ms").notNull(),
    /** Comma list, capped at 200 chars. */
    reasons: text("reasons").notNull().default(""),
  },
  (t) => [
    check("rollup_dirty_day", isDay(t.day)),
    check("rollup_dirty_marked", sql`${t.lastMarkedMs} >= ${t.firstMarkedMs}`),
    check(
      "rollup_dirty_reasons",
      sql`length(${t.reasons}) <= ${sql.raw(String(ROLLUP_REASONS_MAX))}`,
    ),
  ],
);

// ---------------------------------------------------------------------------------------------
// Phase 6 (migration 0005_phase6, docs/phase6-design.md): smarter retention facts, motion from the
// daemon, behaviour samples / windows / segments / labels, and VLM jobs and captions. Nothing here
// hides a bark: captions and behaviours are annotations only.

/** Retention modes and tiers; mirrored in @doggodash/shared api/storage.ts. */
export const RETENTION_MODES = ["all", "motion", "active_objects"] as const;
export const BEHAVIOURS = ["eating", "digging", "toileting"] as const;
/** The head's classes: BEHAVIOURS plus "other". */
export const BEHAVIOUR_CLASSES = [...BEHAVIOURS, "other"] as const;
export const BEHAVIOUR_LABELS = [...BEHAVIOUR_CLASSES, "not_visible"] as const;
export const BEHAVIOUR_LABEL_SOURCES = ["user"] as const;
export const VLM_SUBJECT_KINDS = ["track", "bark"] as const;
export const VLM_JOB_STATES = ["queued", "running", "done", "failed", "skipped"] as const;
/** Who wrote a caption or digest prose (migration 0006); mirrored in shared api/captions.ts. */
export const CAPTION_PROVIDERS = ["local", "gemini"] as const;

/** A behaviour label covers at most 10 minutes. */
const BEHAVIOUR_LABEL_MAX_MS = 600_000;
/** Behaviour sample vectors are f16 (2 bytes per value). */
const F16_BYTES = 2;
const REASON_MAX = 200;
const CAPTION_MAX = 400;
const MODEL_NAME_MAX = 100;

/** A lowercase sha256 hex digest. */
const isSha256 = (column: SQLWrapper) =>
  sql`length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;

/**
 * Raw facts about one closed recording segment, written once by the retention summariser
 * (apps/server retention/summarise.ts). The retention policy combines them with the current
 * settings at pass time, so changing a mode, days or activeClasses stays retroactive. A segment
 * without a row is "unknown" and ranks as motion (safe).
 */
export const segmentActivity = sqliteTable(
  "segment_activity",
  {
    segmentId: integer("segment_id")
      .primaryKey()
      .references(() => recordingSegments.id, { onDelete: "cascade" }),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    /** Overlap with analytics_coverage state 'analysing'. */
    analysedMs: integer("analysed_ms").notNull(),
    /** Overlap with motion_spans activity. */
    motionMs: integer("motion_ms").notNull(),
    /** Highest changed-pixel fraction of an overlapping motion span (0..1). */
    motionPeak: real("motion_peak").notNull().default(0),
    /** JSON {"<class>": {seenMs, movingMs}} of the tracks that overlapped the segment. */
    classes: text("classes").notNull().default("{}"),
    /** Overlap with bark episodes. */
    barkMs: integer("bark_ms").notNull().default(0),
    computedMs: integer("computed_ms").notNull(),
    /** Summariser version; rows of an older version are recomputed lazily. */
    version: integer("version").notNull(),
  },
  (t) => [
    index("segment_activity_camera_start").on(t.cameraId, t.startMs),
    check("segment_activity_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
    check(
      "segment_activity_ms",
      sql`${t.analysedMs} BETWEEN 0 AND ${t.endMs} - ${t.startMs} AND ${t.motionMs} BETWEEN 0 AND ${t.endMs} - ${t.startMs} AND ${t.barkMs} BETWEEN 0 AND ${t.endMs} - ${t.startMs}`,
    ),
    check("segment_activity_motion_peak", unit(t.motionPeak)),
    check(
      "segment_activity_classes_json",
      sql`json_valid(${t.classes}) AND json_type(${t.classes}) = 'object'`,
    ),
    check("segment_activity_version", sql`${t.version} >= 1`),
  ],
);

/** Motion the daemon saw (spooled `motion` messages; adjacent 10 s buckets merged by Node). */
export const motionSpans = sqliteTable(
  "motion_spans",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    /** Time with motion inside the span. */
    activeMs: integer("active_ms").notNull(),
    /** Highest changed-pixel fraction (0..1). */
    peak: real("peak").notNull(),
  },
  (t) => [
    index("motion_spans_camera_start").on(t.cameraId, t.startMs),
    index("motion_spans_start").on(t.startMs),
    check("motion_spans_end_after_start", sql`${t.endMs} > ${t.startMs}`),
    check("motion_spans_active", sql`${t.activeMs} BETWEEN 0 AND ${t.endMs} - ${t.startMs}`),
    check("motion_spans_peak", unit(t.peak)),
  ],
);

/**
 * Behaviour samples of slow dog tracks (track.embedding with purpose "behaviour"). Not identity
 * embeddings: the gallery and matching never read them. Pruned after the behaviour
 * sampleRetentionDays, except inside a behaviour label (training data).
 */
export const behaviourSamples = sqliteTable(
  "behaviour_samples",
  {
    id: integer("id").primaryKey(),
    /** The daemon's embeddingId (duplicates from a replay are ignored). */
    uuid: text("uuid").notNull().unique(),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    tsMs: integer("ts_ms").notNull(),
    /** The crop's box, normalised to the frame. */
    x: real("x").notNull(),
    y: real("y").notNull(),
    w: real("w").notNull(),
    h: real("h").notNull(),
    /** Body lengths per second; NULL when the daemon had none. */
    speed: real("speed"),
    stationary: bool("stationary").notNull(),
    /** JSON Posture {lying, sitting, standing, other}, or NULL. */
    posture: text("posture"),
    /** "dinov2-s:<sha12>" or "fake". */
    model: text("model").notNull(),
    dim: integer("dim").notNull(),
    /** dim x f16 little-endian, L2-normalised. */
    vector: blob("vector", { mode: "buffer" }).notNull(),
    pose: blob("pose", { mode: "buffer" }),
    poseModel: text("pose_model"),
    createdMs: integer("created_ms").notNull(),
  },
  (t) => [
    index("behaviour_samples_track_ts").on(t.trackId, t.tsMs),
    index("behaviour_samples_ts").on(t.tsMs),
    check(
      "behaviour_samples_box",
      sql`${unit(t.x)} AND ${unit(t.y)} AND ${unit(t.w)} AND ${unit(t.h)}`,
    ),
    check("behaviour_samples_speed", sql`${t.speed} IS NULL OR ${t.speed} >= 0`),
    check("behaviour_samples_stationary_bool", sql`${t.stationary} IN (0, 1)`),
    check("behaviour_samples_posture_json", jsonObjectOrNull(t.posture)),
    check(
      "behaviour_samples_vector",
      sql`${t.dim} BETWEEN 1 AND ${sql.raw(String(EMBED_DIM_MAX))} AND length(${t.vector}) = ${t.dim} * ${sql.raw(String(F16_BYTES))}`,
    ),
    check("behaviour_samples_pose", poseCheck(t.pose, t.poseModel)),
    check(
      "behaviour_samples_model",
      sql`length(${t.model}) BETWEEN 1 AND ${sql.raw(String(MODEL_NAME_MAX))}`,
    ),
  ],
);

/** The behaviour head's scores of one window of a track (replaced on re-score). */
export const behaviourWindows = sqliteTable(
  "behaviour_windows",
  {
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    /** sha256 of the head that scored the window; a new head re-scores. */
    headSha: text("head_sha").notNull(),
    /** JSON {"<class>": probability} over BEHAVIOUR_CLASSES. */
    scores: text("scores").notNull(),
    scoredMs: integer("scored_ms").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.trackId, t.startMs] }),
    index("behaviour_windows_start").on(t.startMs),
    index("behaviour_windows_head").on(t.headSha),
    check("behaviour_windows_end_after_start", sql`${t.endMs} > ${t.startMs}`),
    check("behaviour_windows_head_sha", isSha256(t.headSha)),
    check(
      "behaviour_windows_scores_json",
      sql`json_valid(${t.scores}) AND json_type(${t.scores}) = 'object'`,
    ),
  ],
);

/** What a dog track was doing (hysteresis over its windows; re-derived per track). */
export const behaviourSegments = sqliteTable(
  "behaviour_segments",
  {
    id: integer("id").primaryKey(),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    /** The track's effective dog (denormalised; NULL unless one of the user's dogs). */
    dogId: integer("dog_id").references(() => dogs.id, { onDelete: "restrict" }),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    kind: text("kind", { enum: BEHAVIOURS }).notNull(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    /** Mean probability of the kind over the segment's windows. */
    confidence: real("confidence").notNull(),
    headSha: text("head_sha").notNull(),
  },
  (t) => [
    uniqueIndex("behaviour_segments_track_kind_start").on(t.trackId, t.kind, t.startMs),
    index("behaviour_segments_dog_start").on(t.dogId, t.startMs),
    index("behaviour_segments_camera_start").on(t.cameraId, t.startMs),
    index("behaviour_segments_start").on(t.startMs),
    check("behaviour_segments_kind", oneOf(t.kind, BEHAVIOURS)),
    check("behaviour_segments_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
    check("behaviour_segments_confidence", unit(t.confidence)),
    check("behaviour_segments_head_sha", isSha256(t.headSha)),
  ],
);

/** The user's behaviour truth. Never pruned; a label pins its footage and its samples. */
export const behaviourLabels = sqliteTable(
  "behaviour_labels",
  {
    id: integer("id").primaryKey(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    /** The track labelled; NULL for a label of the whole frame or once the track was pruned. */
    trackId: integer("track_id").references(() => tracks.id, { onDelete: "set null" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    label: text("label", { enum: BEHAVIOUR_LABELS }).notNull(),
    source: text("source", { enum: BEHAVIOUR_LABEL_SOURCES }).notNull().default("user"),
    createdMs: integer("created_ms").notNull(),
    updatedMs: integer("updated_ms").notNull(),
  },
  (t) => [
    index("behaviour_labels_camera_start").on(t.cameraId, t.startMs),
    index("behaviour_labels_start").on(t.startMs),
    index("behaviour_labels_track").on(t.trackId).where(sql`${t.trackId} IS NOT NULL`),
    check("behaviour_labels_label", oneOf(t.label, BEHAVIOUR_LABELS)),
    check("behaviour_labels_source", oneOf(t.source, BEHAVIOUR_LABEL_SOURCES)),
    check(
      "behaviour_labels_times",
      sql`${t.endMs} > ${t.startMs} AND ${t.endMs} - ${t.startMs} <= ${sql.raw(String(BEHAVIOUR_LABEL_MAX_MS))}`,
    ),
  ],
);

/** VLM caption jobs: one per subject (a dog track or a bark episode; no FK, prune by time). */
export const vlmJobs = sqliteTable(
  "vlm_jobs",
  {
    id: integer("id").primaryKey(),
    subjectKind: text("subject_kind", { enum: VLM_SUBJECT_KINDS }).notNull(),
    /** tracks.id or bark_episodes.id. */
    subjectId: integer("subject_id").notNull(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    state: text("state", { enum: VLM_JOB_STATES }).notNull().default("queued"),
    /** Why it failed or was skipped (e.g. backlog, footage_gone, timeout); fixed text. */
    reason: text("reason"),
    attempts: integer("attempts").notNull().default(0),
    enqueuedMs: integer("enqueued_ms").notNull(),
    startedMs: integer("started_ms"),
    finishedMs: integer("finished_ms"),
    /** The provider that ran it, set when the job starts (migration 0006); null until then. */
    provider: text("provider", { enum: CAPTION_PROVIDERS }),
  },
  (t) => [
    uniqueIndex("vlm_jobs_subject").on(t.subjectKind, t.subjectId),
    index("vlm_jobs_state_enqueued").on(t.state, t.enqueuedMs),
    index("vlm_jobs_enqueued").on(t.enqueuedMs),
    /** The Gemini daily cap counts started rows per provider. */
    index("vlm_jobs_provider_started").on(t.provider, t.startedMs),
    check("vlm_jobs_provider", oneOfOrNull(t.provider, CAPTION_PROVIDERS)),
    check("vlm_jobs_subject_kind", oneOf(t.subjectKind, VLM_SUBJECT_KINDS)),
    check("vlm_jobs_subject_id", sql`${t.subjectId} >= 1`),
    check("vlm_jobs_state", oneOf(t.state, VLM_JOB_STATES)),
    check("vlm_jobs_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
    check("vlm_jobs_attempts", sql`${t.attempts} >= 0`),
    check(
      "vlm_jobs_reason",
      sql`${t.reason} IS NULL OR length(${t.reason}) <= ${sql.raw(String(REASON_MAX))}`,
    ),
    check(
      "vlm_jobs_finished",
      sql`(${t.state} IN ('done', 'failed', 'skipped')) = (${t.finishedMs} IS NOT NULL)`,
    ),
  ],
);

/** A VLM caption of one subject. An annotation: stats, segments and lists never filter on it. */
export const captions = sqliteTable(
  "captions",
  {
    id: integer("id").primaryKey(),
    subjectKind: text("subject_kind", { enum: VLM_SUBJECT_KINDS }).notNull(),
    subjectId: integer("subject_id").notNull(),
    cameraId: text("camera_id")
      .notNull()
      .references(() => cameras.id, { onDelete: "restrict" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    /** Says "the dog(s)", never a name. */
    text: text("text").notNull(),
    /** JSON {eating, digging, toileting, drinking, playing, sleeping: 0..1}. */
    behaviours: text("behaviours").notNull(),
    dogsVisible: integer("dogs_visible").notNull(),
    model: text("model").notNull(),
    /** The GGUF hash for `local`; null for `gemini` (a hosted model has no file to hash). */
    modelSha256: text("model_sha256"),
    promptVersion: integer("prompt_version").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    createdMs: integer("created_ms").notNull(),
    /** Who wrote it (migration 0006); rows from before 0006 are `local`. */
    provider: text("provider", { enum: CAPTION_PROVIDERS }).notNull().default("local"),
  },
  (t) => [
    uniqueIndex("captions_subject").on(t.subjectKind, t.subjectId),
    index("captions_camera_start").on(t.cameraId, t.startMs),
    index("captions_start").on(t.startMs),
    check("captions_subject_kind", oneOf(t.subjectKind, VLM_SUBJECT_KINDS)),
    check("captions_subject_id", sql`${t.subjectId} >= 1`),
    check("captions_end_after_start", sql`${t.endMs} >= ${t.startMs}`),
    check("captions_text", sql`length(${t.text}) BETWEEN 1 AND ${sql.raw(String(CAPTION_MAX))}`),
    check(
      "captions_behaviours_json",
      sql`json_valid(${t.behaviours}) AND json_type(${t.behaviours}) = 'object'`,
    ),
    check("captions_dogs_visible", sql`${t.dogsVisible} BETWEEN 0 AND 3`),
    check(
      "captions_model",
      sql`length(${t.model}) BETWEEN 1 AND ${sql.raw(String(MODEL_NAME_MAX))}`,
    ),
    check("captions_provider", oneOf(t.provider, CAPTION_PROVIDERS)),
    check(
      "captions_model_sha256",
      sql`(${t.provider} = 'local' AND ${t.modelSha256} IS NOT NULL AND ${isSha256(t.modelSha256)}) OR (${t.provider} = 'gemini' AND ${t.modelSha256} IS NULL)`,
    ),
    check("captions_prompt_version", sql`${t.promptVersion} >= 1`),
    check("captions_latency", sql`${t.latencyMs} >= 0`),
  ],
);

/** Digest prose is at most 600 characters. */
const DIGEST_PROSE_MAX = 600;

/**
 * Optional prose for a closed day's digest (docs/summaries-design.md 8.6), at most one per day and
 * provider. Text only, built from the blind-safe digest text; pruned with the stats rollups.
 */
export const digestProse = sqliteTable(
  "digest_prose",
  {
    /** Local calendar day 'YYYY-MM-DD'. */
    day: text("day").notNull(),
    provider: text("provider", { enum: CAPTION_PROVIDERS }).notNull(),
    model: text("model").notNull(),
    text: text("text").notNull(),
    createdMs: integer("created_ms").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.provider] }),
    check("digest_prose_day", isDay(t.day)),
    check("digest_prose_provider", oneOf(t.provider, CAPTION_PROVIDERS)),
    check(
      "digest_prose_model",
      sql`length(${t.model}) BETWEEN 1 AND ${sql.raw(String(MODEL_NAME_MAX))}`,
    ),
    check(
      "digest_prose_text",
      sql`length(${t.text}) BETWEEN 1 AND ${sql.raw(String(DIGEST_PROSE_MAX))}`,
    ),
  ],
);

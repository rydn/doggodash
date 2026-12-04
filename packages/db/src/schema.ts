// Phase 1 data model. Conventions (docs: packages/db/README.md):
// - every table is STRICT (added to the generated SQL by scripts/strictify.mjs);
// - column types are only INTEGER / REAL / TEXT / BLOB;
// - times are INTEGER UTC milliseconds with an `_ms` suffix;
// - booleans are INTEGER 0/1 guarded by a CHECK;
// - camera_id is the camera's TEXT slug everywhere.
// Change this file, then run `pnpm db:generate`; never edit a committed migration.
import { sql } from "drizzle-orm";
import {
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

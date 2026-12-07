import { z } from "zod";
import { analyticsSettingsPatchSchema, analyticsSettingsSchema } from "./analytics.js";
import { streamHealthStateSchema } from "./cameras.js";
import {
  cameraIdSchema,
  countSchema,
  dbIdSchema,
  defineRoutes,
  msSchema,
  pageQuerySchema,
  queryMsSchema,
  streamKindSchema,
} from "./common.js";
import { defaultStatsSettings, statsSettingsPatchSchema, statsSettingsSchema } from "./stats.js";
import { retentionSettingsSchema } from "./storage.js";
import { defaultVlmSettings, vlmSettingsSchema } from "./vlm.js";

export const STREAM_HEALTH_MAX_SPAN_MS = 7 * 24 * 60 * 60 * 1000;

/** Unauthenticated liveness probe (launchd, monitoring). */
export const healthResponseSchema = z.object({ ok: z.literal(true) });

export const processStateSchema = z.enum([
  "starting",
  "running",
  "backoff",
  "stopping",
  "stopped",
  "failed",
]);

export const processStatusSchema = z.object({
  name: z.string(),
  state: processStateSchema,
  pid: z.number().int().min(1).optional(),
  restarts24h: countSchema,
  lastExitCode: z.number().int().optional(),
  lastSignal: z.string().optional(),
  uptimeMs: countSchema.optional(),
  /** Last lines of output, redacted. */
  recentLog: z.array(z.string()),
});

export const systemStatusSchema = z.object({
  processes: z.array(processStatusSchema),
  go2rtcVersion: z.string().nullable(),
  db: z.object({ bytes: countSchema, lastBackupMs: msSchema.nullable() }),
  /** e.g. { app, node, ffmpeg }. */
  versions: z.record(z.string(), z.string()),
});

export const streamHealthQuerySchema = z
  .object({ cameraId: cameraIdSchema, from: queryMsSchema, to: queryMsSchema })
  .superRefine((q, ctx) => {
    if (q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    } else if (q.to - q.from > STREAM_HEALTH_MAX_SPAN_MS) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "range must be at most 7 days" });
    }
  });

/** One heartbeat minute of one camera stream. A missing minute means the server was down. */
export const streamHealthEntrySchema = z.object({
  minuteMs: msSchema,
  kind: streamKindSchema,
  state: streamHealthStateSchema,
  kbps: z.number().min(0).nullable(),
  fps: z.number().min(0).nullable(),
});

export const streamHealthSchema = z.array(streamHealthEntrySchema);

export const notifyTogglesSchema = z.object({
  cameraOffline: z.boolean(),
  diskLow: z.boolean(),
  recorderDegraded: z.boolean(),
  // Phase 5 stats alerts; settings stored before phase 5 get them on.
  anomalies: z.boolean().default(true),
  longBark: z.boolean().default(true),
  unknownAnimal: z.boolean().default(true),
  /** The evening daily digest (summaries); off by default and for settings stored before it. */
  dailyDigest: z.boolean().default(false),
});

/** Runtime-tunable settings. Precedence: settings row > server config yaml > default. */
export const settingsSchema = z.object({
  retentionDays: z.number().int().min(1).max(365),
  minFreeGib: z.number().min(0).max(100_000),
  minFreePercent: z.number().min(0).max(50),
  notify: notifyTogglesSchema,
  analytics: analyticsSettingsSchema,
  /** Statistics (phase 5); stored settings without it get the defaults. */
  stats: statsSettingsSchema.default(defaultStatsSettings),
  /**
   * Per-camera retention profiles (phase 6). null (the default) follows retentionDays: everything
   * is kept retentionDays, exactly as before phase 6 (resolveRetentionSettings). Changed through
   * PATCH /api/storage/retention only.
   */
  retention: retentionSettingsSchema.nullable().default(null),
  /** The local VLM (phase 6), off by default. Changed through PATCH /api/vlm/settings only. */
  vlm: vlmSettingsSchema.default(defaultVlmSettings),
});

export const settingsPatchSchema = z
  .strictObject({
    retentionDays: settingsSchema.shape.retentionDays.optional(),
    minFreeGib: settingsSchema.shape.minFreeGib.optional(),
    minFreePercent: settingsSchema.shape.minFreePercent.optional(),
    notify: z
      .strictObject({
        cameraOffline: z.boolean().optional(),
        diskLow: z.boolean().optional(),
        recorderDegraded: z.boolean().optional(),
        anomalies: z.boolean().optional(),
        longBark: z.boolean().optional(),
        unknownAnimal: z.boolean().optional(),
        dailyDigest: z.boolean().optional(),
      })
      .optional(),
    analytics: analyticsSettingsPatchSchema.optional(),
    /** Partial: merged into the current stats settings (see mergeStatsSettings). */
    stats: statsSettingsPatchSchema.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one setting");

export const notificationKindSchema = z.enum([
  "camera_offline",
  "camera_online",
  "recorder_degraded",
  "recording_stalled",
  "volume_missing",
  "disk_low",
  "backup_failed",
  "go2rtc_crashloop",
  "test",
  // Phase 5 stats alerts.
  "stats_anomaly",
  "long_bark",
  "unknown_animal",
  // Phase 6: the VLM server failed 3 starts in a row.
  "vlm_failed",
  // Summaries: the evening digest of the day (notify.dailyDigest, off by default).
  "daily_digest",
]);

/** Bodies never contain hosts, URLs or credentials. */
export const notificationSchema = z.object({
  id: dbIdSchema,
  tsMs: msSchema,
  kind: notificationKindSchema,
  cameraId: cameraIdSchema.nullable(),
  title: z.string(),
  body: z.string(),
  /** ntfy priority, 1 (min) to 5 (urgent). */
  priority: z.number().int().min(1).max(5),
  sentMs: msSchema.nullable(),
  attempts: countSchema,
  error: z.string().nullable(),
});

export const notificationsQuerySchema = pageQuerySchema(50, 200);
export const notificationListSchema = z.array(notificationSchema);

export const auditEntrySchema = z.object({
  id: dbIdSchema,
  tsMs: msSchema,
  actor: z.enum(["user", "system"]),
  userId: dbIdSchema.nullable(),
  /** e.g. auth.login, talkback.start, retention.pass. */
  action: z.string().min(1),
  cameraId: cameraIdSchema.nullable(),
  /** Parsed JSON, redacted before it was stored. */
  detail: z.json().nullable(),
  ip: z.string().nullable(),
});

export const auditQuerySchema = pageQuerySchema(100, 500);
export const auditListSchema = z.array(auditEntrySchema);

export type ProcessState = z.infer<typeof processStateSchema>;
export type ProcessStatus = z.infer<typeof processStatusSchema>;
export type SystemStatus = z.infer<typeof systemStatusSchema>;
export type StreamHealthEntry = z.infer<typeof streamHealthEntrySchema>;
export type NotifyToggles = z.infer<typeof notifyTogglesSchema>;
export type Settings = z.infer<typeof settingsSchema>;
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
export type NotificationKind = z.infer<typeof notificationKindSchema>;
export type Notification = z.infer<typeof notificationSchema>;
export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const systemRoutes = defineRoutes({
  health: { method: "GET", path: "/api/health", public: true, response: healthResponseSchema },
  status: { method: "GET", path: "/api/system/status", response: systemStatusSchema },
  streamHealth: {
    method: "GET",
    path: "/api/health/streams",
    query: streamHealthQuerySchema,
    response: streamHealthSchema,
  },
  getSettings: { method: "GET", path: "/api/settings", response: settingsSchema },
  patchSettings: {
    method: "PATCH",
    path: "/api/settings",
    body: settingsPatchSchema,
    response: settingsSchema,
  },
  notifications: {
    method: "GET",
    path: "/api/notifications",
    query: notificationsQuerySchema,
    response: notificationListSchema,
  },
  testNotification: { method: "POST", path: "/api/notify/test", status: 204 },
  audit: {
    method: "GET",
    path: "/api/audit",
    query: auditQuerySchema,
    response: auditListSchema,
  },
});

// System (T12): camera summaries and PATCH, system status, settings and the audit log.
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { cameraStreams, cameras } from "@doggodash/db";
import {
  analyticsSettingsSchema,
  type CameraPatch,
  type CameraSummary,
  cameraRoutes,
  mergeAnalyticsSettings,
  type Settings,
  type SettingsPatch,
  type SystemStatus,
  systemRoutes,
} from "@doggodash/shared";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { BackupService } from "../backup/index.js";
import type { Go2rtcService } from "../go2rtc/index.js";
import type { HealthService } from "../health/index.js";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { NotifyService } from "../notify/index.js";
import type { PtzService } from "../ptz/index.js";
import type { RecorderService } from "../recorder/index.js";
import type { Component, ComponentState, Core, Services } from "../services.js";
import type { TalkbackService } from "../talkback/index.js";
import { listAudit, writeAudit } from "./audit.js";

export interface SystemDeps extends Core {
  go2rtc: Go2rtcService;
  recorder: RecorderService;
  health: HealthService;
  ptz: PtzService;
  talkback: TalkbackService;
  notify: NotifyService;
  backup: BackupService;
}

/** Who made a change, for the audit log. */
export interface Actor {
  userId: number | null;
  ip: string | null;
}

export interface SystemService extends Component {
  /** The CameraSummary of a camera that is in the cameras table and not archived, else null. */
  cameraSummary(cameraId: string): CameraSummary | null;
  /** Every non-archived camera, in sort order. */
  cameraSummaries(): CameraSummary[];
  /**
   * PATCH /api/cameras/:cameraId. Stores the change (audited); a change of `enabled` then
   * stops the recorder and regenerates go2rtc (disable) or regenerates go2rtc and starts the
   * recorder (enable), one change at a time. Null for an unknown or archived camera.
   */
  updateCamera(cameraId: string, patch: CameraPatch, actor: Actor): Promise<CameraSummary | null>;
  /** GET /api/system/status. */
  systemStatus(): SystemStatus;
}

export interface SystemOptions {
  /** How the ffmpeg version is found (default: `<ffmpeg> -version`, once, at start). */
  ffmpegVersion?: () => Promise<string | null>;
}

type CameraRow = typeof cameras.$inferSelect;
type StreamRow = typeof cameraStreams.$inferSelect;

const KINDS = ["main", "sub"] as const;

function readAppVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

const APP_VERSION = readAppVersion();

/** `ffmpeg -version` first line: "ffmpeg version 8.0.1 Copyright ..." -> "8.0.1". */
export function parseFfmpegVersion(output: string): string | null {
  const match = /^ffmpeg version (\S+)/m.exec(output);
  return match?.[1] ?? null;
}

function probeFfmpeg(binary: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      binary,
      ["-hide_banner", "-version"],
      { timeout: 5000, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" } },
      (err, stdout) => resolve(err ? null : parseFfmpegVersion(String(stdout))),
    );
  });
}

export function createSystem(deps: SystemDeps, options: SystemOptions = {}): SystemService {
  const log = deps.log.child({ area: "system" });
  const { db } = deps.db;
  let state: ComponentState = "stopped";
  let ffmpegVersion: string | null = null;
  let applying: Promise<void> = Promise.resolve();

  function summarize(row: CameraRow, streams: StreamRow[]): CameraSummary {
    const id = row.id;
    return {
      id,
      name: row.name,
      enabled: row.enabled,
      sortOrder: row.sortOrder,
      status: deps.health.cameraStatus(id),
      recording: deps.recorder.state(id),
      streams: KINDS.flatMap((kind) => {
        const s = streams.find((r) => r.kind === kind);
        if (!s) return [];
        return [
          {
            kind,
            width: s.width,
            height: s.height,
            fps: s.fps,
            videoCodec: s.videoCodec,
            audioCodec: s.audioCodec,
            state: deps.health.streamState(id, kind),
          },
        ];
      }),
      ptz: { available: deps.ptz.available(id), moving: deps.ptz.isMoving(id) },
      talkback: { available: deps.talkback.available(id) },
    };
  }

  function cameraRow(cameraId: string): CameraRow | undefined {
    return db
      .select()
      .from(cameras)
      .where(and(eq(cameras.id, cameraId), isNull(cameras.archivedMs)))
      .get();
  }

  function cameraSummary(cameraId: string): CameraSummary | null {
    const row = cameraRow(cameraId);
    if (!row) return null;
    const streams = db
      .select()
      .from(cameraStreams)
      .where(eq(cameraStreams.cameraId, cameraId))
      .all();
    return summarize(row, streams);
  }

  /** Serialised: go2rtc reloads are global, and two quick toggles must apply in order. */
  function applyEnabled(cameraId: string, enabled: boolean): Promise<void> {
    const run = applying.then(async () => {
      try {
        if (enabled) {
          await deps.go2rtc.reload();
          await deps.recorder.startCamera(cameraId);
        } else {
          await deps.recorder.stopCamera(cameraId);
          await deps.go2rtc.reload();
        }
        log.info({ cameraId, enabled }, "camera change applied");
      } catch (err) {
        log.error({ err, cameraId, enabled }, "could not apply camera change");
      }
    });
    applying = run;
    return run;
  }

  return {
    name: "system",
    async start() {
      state = "running";
      const probe = options.ffmpegVersion ?? (() => probeFfmpeg(deps.config.ffmpeg.ffmpeg));
      void probe().then(
        (version) => {
          ffmpegVersion = version;
          if (version === null) log.warn("could not read the ffmpeg version");
        },
        () => {},
      );
    },
    async stop() {
      await applying;
      state = "stopped";
    },
    status: () => ({ name: "system", state, detail: null }),
    cameraSummary,
    cameraSummaries() {
      const rows = db
        .select()
        .from(cameras)
        .where(isNull(cameras.archivedMs))
        .orderBy(asc(cameras.sortOrder), asc(cameras.id))
        .all();
      const streams = db.select().from(cameraStreams).all();
      return rows.map((row) =>
        summarize(
          row,
          streams.filter((s) => s.cameraId === row.id),
        ),
      );
    },
    async updateCamera(cameraId, patch, actor) {
      const row = cameraRow(cameraId);
      if (!row) return null;
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const set: Partial<Pick<CameraRow, "name" | "enabled" | "sortOrder">> = {};
      const name = patch.name?.trim();
      if (name !== undefined && name !== row.name) {
        set.name = name;
        changes["name"] = { from: row.name, to: name };
      }
      if (patch.enabled !== undefined && patch.enabled !== row.enabled) {
        set.enabled = patch.enabled;
        changes["enabled"] = { from: row.enabled, to: patch.enabled };
      }
      if (patch.sortOrder !== undefined && patch.sortOrder !== row.sortOrder) {
        set.sortOrder = patch.sortOrder;
        changes["sortOrder"] = { from: row.sortOrder, to: patch.sortOrder };
      }
      if (Object.keys(changes).length > 0) {
        const now = deps.clock.now();
        db.transaction((tx) => {
          tx.update(cameras)
            .set({ ...set, updatedMs: now })
            .where(eq(cameras.id, cameraId))
            .run();
          writeAudit(tx, deps.secrets, {
            tsMs: now,
            actor: "user",
            userId: actor.userId,
            action: "camera.update",
            cameraId,
            detail: { changes },
            ip: actor.ip,
          });
        });
        log.info({ cameraId, fields: Object.keys(changes) }, "camera updated");
      }
      if (set.enabled !== undefined) await applyEnabled(cameraId, set.enabled);
      return cameraSummary(cameraId);
    },
    systemStatus() {
      let bytes = 0;
      try {
        const pages = Number(deps.db.sqlite.pragma("page_count", { simple: true }));
        const pageSize = Number(deps.db.sqlite.pragma("page_size", { simple: true }));
        bytes = pages * pageSize;
        if (deps.db.file !== ":memory:") bytes += statSync(`${deps.db.file}-wal`).size;
      } catch {
        // no WAL file right now
      }
      const versions: Record<string, string> = { app: APP_VERSION, node: process.versions.node };
      if (ffmpegVersion !== null) versions["ffmpeg"] = ffmpegVersion;
      const go2rtcVersion = deps.go2rtc.version();
      if (go2rtcVersion !== null) versions["go2rtc"] = go2rtcVersion;
      return {
        processes: [deps.go2rtc.processStatus(), ...deps.recorder.processes()],
        go2rtcVersion,
        db: { bytes: Number.isFinite(bytes) ? bytes : 0, lastBackupMs: deps.backup.lastBackupMs() },
        versions,
      };
    },
  };
}

/** Leaf-level differences between two settings values, for the audit log. */
export function settingsChanges(
  before: Settings,
  after: Settings,
): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of ["retentionDays", "minFreeGib", "minFreePercent"] as const) {
    if (before[key] !== after[key]) changes[key] = { from: before[key], to: after[key] };
  }
  for (const key of Object.keys(after.notify) as (keyof Settings["notify"])[]) {
    if (before.notify[key] !== after.notify[key]) {
      changes[`notify.${key}`] = { from: before.notify[key], to: after.notify[key] };
    }
  }
  for (const key of Object.keys(after.analytics) as (keyof Settings["analytics"])[]) {
    const from = before.analytics[key];
    const to = after.analytics[key];
    if (JSON.stringify(from) !== JSON.stringify(to)) changes[`analytics.${key}`] = { from, to };
  }
  for (const key of Object.keys(after.stats) as (keyof Settings["stats"])[]) {
    const from = before.stats[key];
    const to = after.stats[key];
    if (JSON.stringify(from) !== JSON.stringify(to)) changes[`stats.${key}`] = { from, to };
  }
  return changes;
}

/**
 * cameraRoutes (list, get, patch) and systemRoutes status, getSettings, patchSettings, audit.
 * (systemRoutes.health is the HTTP layer's, streamHealth is health's, notifications and
 * testNotification are notify's.)
 */
export function registerSystemRoutes(app: FastifyInstance, services: Services): void {
  const notFound = () => new HttpError(404, "camera_not_found", "no such camera");

  registerRoute(app, cameraRoutes.list, () => services.system.cameraSummaries());
  registerRoute(app, cameraRoutes.get, (request) => {
    const summary = services.system.cameraSummary(request.params.cameraId);
    if (!summary) throw notFound();
    return summary;
  });
  registerRoute(app, cameraRoutes.patch, async (request) => {
    const summary = await services.system.updateCamera(request.params.cameraId, request.body, {
      userId: request.user?.id ?? null,
      ip: request.ip,
    });
    if (!summary) throw notFound();
    return summary;
  });

  registerRoute(app, systemRoutes.status, () => services.system.systemStatus());

  registerRoute(app, systemRoutes.getSettings, () => services.settings.get());
  registerRoute(app, systemRoutes.patchSettings, (request) => {
    const before = services.settings.get();
    const patch: SettingsPatch = request.body;
    if (patch.analytics) {
      // Cross-field rules (track >= event retention) apply to the merged result; a partial
      // audio patch merges into the current audio settings.
      const merged = analyticsSettingsSchema.safeParse(
        mergeAnalyticsSettings(before.analytics, patch.analytics),
      );
      if (!merged.success) {
        const issue = merged.error.issues[0];
        throw new HttpError(
          400,
          "invalid_request",
          `analytics.${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}`,
        );
      }
    }
    const after = services.settings.patch(patch);
    const changes = settingsChanges(before, after);
    if (Object.keys(changes).length > 0) {
      writeAudit(services.db.db, services.secrets, {
        tsMs: services.clock.now(),
        actor: "user",
        userId: request.user?.id ?? null,
        action: "settings.update",
        cameraId: null,
        detail: { changes },
        ip: request.ip,
      });
    }
    return after;
  });

  registerRoute(app, systemRoutes.audit, (request) => listAudit(services.db.db, request.query));
}

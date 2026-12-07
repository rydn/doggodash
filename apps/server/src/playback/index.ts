// Playback (design-3): timeline, calendar days, seek resolve, segment files with HTTP Range,
// HLS VOD across segments and clip export. Every file path comes from a database row looked up
// by numeric id (or from the clip job table by a validated clip id), never from the URL.
import { auditLog } from "@doggodash/db";
import { recordingRoutes } from "@doggodash/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { HttpError, sendError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentStatus, Core, Services } from "../services.js";
import { ClipExporter, ClipQueueFullError, clipDownloadName } from "./clips.js";
import { recordingFile } from "./files.js";
import { buildVodPlaylist, LayoutCache, type VodEntry } from "./hls.js";
import {
  cameraExists,
  recordingDays,
  resolveAt,
  type SegmentRow,
  segmentById,
  segmentsInRange,
  timeline,
} from "./timeline.js";

export type PlaybackDeps = Core;

/**
 * start(): hourly cleanup of exports older than 24 h. stop(): kill a running clip job.
 * reply.sendFile(path, root) from @fastify/static is available (registered by the HTTP layer).
 */
export type PlaybackService = Component;

/** Recorded files never change once indexed. */
const SEGMENT_CACHE_CONTROL = "private, max-age=86400, immutable";
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/** What the routes need besides Core (kept off the public PlaybackService type). */
interface PlaybackInternals {
  readonly clips: ClipExporter;
  readonly layouts: LayoutCache;
}

const internals = new WeakMap<PlaybackService, PlaybackInternals>();

export function createPlayback(deps: PlaybackDeps): PlaybackService {
  const log = deps.log.child({ area: "playback" });
  const clips = new ClipExporter({
    exportsDir: deps.paths.exportsDir,
    ffmpeg: deps.config.ffmpeg.ffmpeg,
    log,
    clock: deps.clock,
    redact: (text) => deps.secrets.redact(text),
  });
  const layouts = new LayoutCache();
  let state: ComponentStatus["state"] = "stopped";
  let cleanupTask: ScheduledTask | null = null;

  const cleanup = async () => {
    const deleted = await clips.cleanup();
    if (deleted > 0) log.info({ deleted }, "old exports deleted");
  };

  const service: PlaybackService = {
    name: "playback",
    async start() {
      state = "running";
      cleanupTask = deps.scheduler.every("playback.exports-cleanup", CLEANUP_INTERVAL_MS, cleanup, {
        initialDelayMs: 60_000,
      });
    },
    async stop() {
      cleanupTask?.cancel();
      cleanupTask = null;
      await clips.stop();
      state = "stopped";
    },
    status: () => ({
      name: "playback",
      state,
      detail: clips.runningClipId !== null ? `exporting a clip (${clips.queued} queued)` : null,
    }),
  };
  internals.set(service, { clips, layouts });
  return service;
}

/** Segment ids the clip exports of `service` read right now (retention skips them). */
export function clipSegmentsInUse(service: PlaybackService): Set<number> {
  return internals.get(service)?.clips.inUse() ?? new Set();
}

function requireCamera(services: Services, cameraId: string): void {
  if (!cameraExists(services.db.db, cameraId)) {
    throw new HttpError(404, "not_found", "unknown camera");
  }
}

function segmentPath(services: Services, row: SegmentRow): string | null {
  const file = recordingFile(services.config.recordings.dir, row.path);
  if (file === null) {
    services.log.warn({ area: "playback", segmentId: row.id }, "segment path outside recordings");
  }
  return file;
}

function segmentUrl(id: number): string {
  return `/api/recordings/segments/${id}/file`;
}

/** recordingRoutes: timeline, days, at, vod, segmentFile, createClip, clipStatus, clipFile. */
export function registerPlaybackRoutes(app: FastifyInstance, services: Services): void {
  const inner = internals.get(services.playback);
  if (!inner) throw new Error("registerPlaybackRoutes needs the service from createPlayback");
  const { clips, layouts } = inner;
  const db = services.db.db;

  registerRoute(app, recordingRoutes.timeline, (request) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    const { from, to } = request.query;
    return timeline(db, cameraId, from, to, services.clock.now());
  });

  registerRoute(app, recordingRoutes.days, (request) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    return recordingDays(db, cameraId, request.query.from, request.query.to);
  });

  registerRoute(app, recordingRoutes.at, (request, reply) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    const result = resolveAt(db, cameraId, request.query.t);
    if (result.found) return result.found;
    return reply
      .code(404)
      .type("application/json")
      .send({
        error: { code: "not_found", message: "nothing recorded at that time" },
        ...(result.nextStartMs !== null ? { nextStartMs: result.nextStartMs } : {}),
      });
  });

  registerRoute(app, recordingRoutes.segmentFile, (request, reply) => {
    const row = segmentById(db, request.params.segmentId);
    const file = row ? segmentPath(services, row) : null;
    if (!row || file === null) return sendError(reply, 404, "not_found", "unknown segment");
    // Relative path from the row; @fastify/static (send) serves it below the recordings root
    // with Range / 206 / 416 handling and answers 404 when the file is gone.
    return reply
      .header("cache-control", SEGMENT_CACHE_CONTROL)
      .sendFile(row.path, services.config.recordings.dir, { cacheControl: false });
  });

  registerRoute(app, recordingRoutes.vod, async (request, reply) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    const rows = segmentsInRange(db, cameraId, request.query.from, request.query.to);
    const entries: VodEntry[] = [];
    for (const row of rows) {
      const file = segmentPath(services, row);
      if (file === null) continue;
      try {
        const layout = await layouts.get(row.id, file);
        entries.push({
          url: segmentUrl(row.id),
          startMs: row.startMs,
          durationMs: row.durationMs,
          layout,
        });
      } catch (err) {
        // Missing or unreadable file (retention raced us, volume gone): leave it out; the
        // following file starts with a discontinuity anyway.
        request.log.warn({ err, segmentId: row.id }, "segment left out of the VOD playlist");
      }
    }
    if (entries.length === 0) {
      return sendError(reply, 404, "not_found", "no recordings in that range");
    }
    return reply.header("cache-control", "private, no-cache").send(buildVodPlaylist(entries));
  });

  registerRoute(app, recordingRoutes.createClip, (request, reply) => {
    const { cameraId, fromMs, toMs } = request.body;
    requireCamera(services, cameraId);
    const sources = segmentsInRange(db, cameraId, fromMs, toMs).flatMap((row) => {
      const file = segmentPath(services, row);
      return file === null
        ? []
        : [{ file, startMs: row.startMs, endMs: row.endMs, segmentId: row.id }];
    });
    if (sources.length === 0) {
      return sendError(reply, 404, "no_recordings", "nothing recorded in that range");
    }
    let clipId: string;
    try {
      clipId = clips.submit({ cameraId, fromMs, toMs, sources }).clipId;
    } catch (err) {
      if (err instanceof ClipQueueFullError) {
        return sendError(reply, 429, "clip_queue_full", err.message);
      }
      throw err;
    }
    db.insert(auditLog)
      .values({
        tsMs: services.clock.now(),
        actor: "user",
        userId: request.user?.id ?? null,
        action: "clip.export",
        cameraId,
        detail: JSON.stringify({ clipId, fromMs, toMs, segments: sources.length }),
        ip: request.ip,
      })
      .run();
    return { clipId };
  });

  registerRoute(app, recordingRoutes.clipStatus, (request) => {
    const status = clips.status(request.params.clipId);
    if (!status) throw new HttpError(404, "not_found", "unknown clip");
    return status;
  });

  registerRoute(app, recordingRoutes.clipFile, (request, reply): FastifyReply => {
    const job = clips.get(request.params.clipId);
    if (!job) return sendError(reply, 404, "not_found", "unknown clip");
    if (job.state !== "done") {
      return sendError(reply, 409, "clip_not_ready", `the clip is ${job.state}`);
    }
    return reply
      .header("cache-control", "private, no-store")
      .header("content-disposition", `attachment; filename="${clipDownloadName(job)}"`)
      .sendFile(clips.fileName(job.clipId), services.paths.exportsDir, { cacheControl: false });
  });
}

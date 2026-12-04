// PTZ area (T11): one CameraPtz per configured camera (command queue, movement detection by
// position polling, joystick deadman, preset mirror, pose log) behind ptzRoutes.
import { cameraPoseLog } from "@doggodash/db";
import { type Camera, type PoseLogEntry, ptzRoutes } from "@doggodash/shared";
import { and, desc, eq, gte, lte } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { HttpError, sendError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentState, Core, Services } from "../services.js";
import type { PtzAdapter } from "./adapter.js";
import {
  CameraPtz,
  DEFAULT_PTZ_TIMING,
  type PoseChange,
  PtzError,
  type PtzTiming,
} from "./camera.js";
import { OnvifPtzAdapter } from "./onvif-adapter.js";

export { FakePtzAdapter, type PtzAdapter, type PtzPresetInfo, type PtzVector } from "./adapter.js";
export { CameraPtz, DEFAULT_PTZ_TIMING, PtzError, type PtzTiming } from "./camera.js";
export { OnvifPtzAdapter } from "./onvif-adapter.js";
export type { PoseChange };

/** Background position poll: reconnects and external (Tapo app) moves. */
export const PTZ_BACKGROUND_POLL_MS = 30_000;

export type PtzDeps = Core & {
  /** Adapter per camera (default: OnvifPtzAdapter with the Camera Account). */
  adapterFactory?: (camera: Camera) => PtzAdapter;
  timing?: Partial<PtzTiming>;
};

/** One PtzService for all cameras (a queue and movement detector per camera inside). */
export interface PtzService extends Component {
  /** True when the camera has a usable ONVIF PTZ profile. */
  available(cameraId: string): boolean;
  isMoving(cameraId: string): boolean;
  /** Phase 2 analytics gate; returns an unsubscribe function. */
  onPoseChange(listener: (change: PoseChange) => void): () => void;
  /** The camera's PTZ controller, or undefined for a camera not in the config (optional so
   * test doubles of this service need not provide it; the routes need it). */
  camera?(cameraId: string): CameraPtz | undefined;
}

export function onvifAdapterFor(camera: Camera): PtzAdapter {
  return new OnvifPtzAdapter({
    host: camera.host,
    port: camera.onvif.port,
    username: camera.rtsp.username,
    password: camera.rtsp.password,
  });
}

export function createPtz(deps: PtzDeps): PtzService {
  const log = deps.log.child({ area: "ptz" });
  const timing: PtzTiming = { ...DEFAULT_PTZ_TIMING, ...deps.timing };
  const factory = deps.adapterFactory ?? onvifAdapterFor;
  const listeners = new Set<(change: PoseChange) => void>();
  const onPoseChange = (change: PoseChange) => {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (err) {
        log.error({ err }, "pose change listener failed");
      }
    }
  };
  const cameras = new Map<string, CameraPtz>();
  let started = false;
  let poll: ScheduledTask | null = null;

  const pollAll = () => Promise.all([...cameras.values()].map((c) => c.backgroundPoll()));

  return {
    name: "ptz",
    async start() {
      if (started) return;
      started = true;
      for (const cam of deps.cameras.cameras) {
        cameras.set(
          cam.id,
          new CameraPtz({
            cameraId: cam.id,
            adapter: factory(cam),
            db: deps.db,
            events: deps.events,
            log,
            clock: deps.clock,
            timing,
            onPoseChange,
          }),
        );
      }
      // Connect in the background: an unreachable camera must not hold up the boot.
      for (const c of cameras.values()) void c.ensureReady().catch(() => {});
      poll = deps.scheduler.every("ptz.poll", PTZ_BACKGROUND_POLL_MS, pollAll);
    },
    async stop() {
      if (!started) return;
      started = false;
      poll?.cancel();
      poll = null;
      await Promise.all([...cameras.values()].map((c) => c.close()));
      cameras.clear();
    },
    status() {
      if (!started) return { name: "ptz", state: "stopped", detail: null };
      const all = [...cameras.values()];
      const down = all.filter((c) => !c.ready);
      let state: ComponentState = "running";
      let detail: string | null = null;
      if (down.length > 0) {
        state = "degraded";
        detail = `PTZ unavailable: ${down
          .map((c) => (c.unsupported ? `${c.cameraId} (no PTZ profile)` : c.cameraId))
          .join(", ")}`;
      }
      return { name: "ptz", state, detail };
    },
    available: (cameraId) => cameras.get(cameraId)?.ready ?? false,
    isMoving: (cameraId) => cameras.get(cameraId)?.moving ?? false,
    onPoseChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    camera: (cameraId) => cameras.get(cameraId),
  };
}

const PTZ_ERROR_STATUS = { unavailable: 503, camera_error: 502, preset_not_found: 404 } as const;

function controller(services: Services, cameraId: string): CameraPtz {
  const cam = services.ptz.camera?.(cameraId);
  if (!cam) throw new HttpError(404, "camera_not_found", "no such camera");
  return cam;
}

/**
 * Run a camera command; PtzErrors become {error:{code,message}} with their status (a PtzError
 * reaching the central error handler is not an HttpError and would answer 500 "internal").
 */
async function run<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PtzError) {
      const code = err.code === "unavailable" ? "ptz_unavailable" : err.code;
      return sendError(reply, PTZ_ERROR_STATUS[err.code], code, err.message);
    }
    throw err;
  }
}

/** ptzRoutes: state, move, stop, createPreset, gotoPreset, deletePreset, poseLog. */
export function registerPtzRoutes(app: FastifyInstance, services: Services): void {
  registerRoute(app, ptzRoutes.state, (request) => {
    const cam = controller(services, request.params.cameraId);
    return { position: cam.position, moving: cam.moving, presets: cam.presets() };
  });

  registerRoute(app, ptzRoutes.move, async (request, reply) => {
    const cam = controller(services, request.params.cameraId);
    const { pan, tilt, zoom } = request.body;
    return run(reply, () =>
      cam.move(zoom === undefined ? { pan, tilt } : { pan, tilt, zoom }, request.user?.id ?? null),
    );
  });

  registerRoute(app, ptzRoutes.stop, async (request, reply) => {
    const cam = controller(services, request.params.cameraId);
    return run(reply, () => cam.stop());
  });

  registerRoute(app, ptzRoutes.createPreset, async (request, reply) => {
    const cam = controller(services, request.params.cameraId);
    return run(reply, () => cam.savePreset(request.body.name.trim()));
  });

  registerRoute(app, ptzRoutes.gotoPreset, async (request, reply) => {
    const cam = controller(services, request.params.cameraId);
    return run(reply, () => cam.gotoPreset(request.params.presetId, request.user?.id ?? null));
  });

  registerRoute(app, ptzRoutes.deletePreset, async (request, reply) => {
    const cam = controller(services, request.params.cameraId);
    return run(reply, () => cam.deletePreset(request.params.presetId));
  });

  registerRoute(app, ptzRoutes.poseLog, (request) => {
    const { cameraId } = request.params;
    controller(services, cameraId);
    const { from, to, limit } = request.query;
    const where = [eq(cameraPoseLog.cameraId, cameraId)];
    if (from !== undefined) where.push(gte(cameraPoseLog.tsMs, from));
    if (to !== undefined) where.push(lte(cameraPoseLog.tsMs, to));
    const rows = services.db.db
      .select()
      .from(cameraPoseLog)
      .where(and(...where))
      .orderBy(desc(cameraPoseLog.tsMs), desc(cameraPoseLog.id))
      .limit(limit)
      .all();
    return rows.map(
      (r): PoseLogEntry => ({
        id: r.id,
        tsMs: r.tsMs,
        event: r.event,
        position:
          r.pan === null || r.tilt === null
            ? null
            : { pan: r.pan, tilt: r.tilt, zoom: r.zoom ?? 0 },
        presetId: r.presetId,
        source: r.source,
        userId: r.userId,
      }),
    );
  });
}

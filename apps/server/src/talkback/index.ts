// Push-to-talk: one talk session per camera, proxied to go2rtc's <cameraId>_talk (tapo://)
// stream for at most TALK_SESSION_MAX_MS, with talkback.start/stop audit rows.
import { auditLog } from "@doggodash/db";
import { liveRoutes, TALK_SESSION_MAX_MS } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { enabledCamera, type Go2rtcService } from "../go2rtc/index.js";
import { sendError } from "../http/errors.js";
import {
  CLOSE_SHUTDOWN,
  type LiveService,
  type ProxySession,
  proxyWebSocket,
} from "../live/index.js";
import { registerGuardedWsRoute } from "../live/ws-route.js";
import type { Component, ComponentStatus, Core, Services } from "../services.js";

export interface TalkbackDeps extends Core {
  go2rtc: Go2rtcService;
  live: LiveService;
}

/** Close code when a second talk socket races past the 409 check. */
export const CLOSE_TALK_BUSY = 4409;

export interface TalkbackOptions {
  /** Session cap (default TALK_SESSION_MAX_MS). */
  maxSessionMs?: number;
}

export interface TalkUser {
  userId: number | null;
  ip: string | null;
}

/** stop(): end every talk session. */
export interface TalkbackService extends Component {
  /** The camera has talkback.cloud_password_hash configured. */
  available(cameraId: string): boolean;
  /** A talk session is open for the camera. */
  isActive(cameraId: string): boolean;
  /**
   * Start a talk session on the socket: false (socket closed with CLOSE_TALK_BUSY) when one is
   * already open for the camera. The caller has checked the camera and availability.
   */
  open(socket: WebSocket, cameraId: string, user: TalkUser): boolean;
}

export function createTalkback(deps: TalkbackDeps, options: TalkbackOptions = {}): TalkbackService {
  const log = deps.log.child({ area: "talkback" });
  const maxSessionMs = options.maxSessionMs ?? TALK_SESSION_MAX_MS;
  const configured = new Set(
    deps.cameras.cameras.filter((cam) => cam.talkback !== undefined).map((cam) => cam.id),
  );
  const active = new Map<string, ProxySession>();
  let running = false;

  function audit(action: string, cameraId: string, user: TalkUser, detail?: object): void {
    try {
      deps.db.db
        .insert(auditLog)
        .values({
          tsMs: deps.clock.now(),
          actor: user.userId === null ? "system" : "user",
          userId: user.userId,
          action,
          cameraId,
          detail: detail ? JSON.stringify(detail) : null,
          ip: user.ip,
        })
        .run();
    } catch (err) {
      log.error({ err, action, cameraId }, "could not write audit row");
    }
  }

  return {
    name: "talkback",
    async start() {
      running = true;
    },
    async stop() {
      running = false;
      const open = [...active.values()];
      for (const session of open) session.close(CLOSE_SHUTDOWN, "server stopping");
      await Promise.all(open.map((session) => session.done));
    },
    status: (): ComponentStatus => ({
      name: "talkback",
      state: running ? "running" : "stopped",
      detail: running ? `${active.size} talk session(s)` : null,
    }),
    available: (cameraId) => configured.has(cameraId),
    isActive: (cameraId) => active.has(cameraId),
    open(socket, cameraId, user) {
      if (active.has(cameraId)) {
        socket.close(CLOSE_TALK_BUSY, "another talk session is open");
        return false;
      }
      const startedMs = deps.clock.now();
      // tapo:// may count as another camera session: free the sub stream (design-3).
      // The talk upstream connects only once the sub session is really gone: the in-flight
      // snapshot is aborted and the sub proxies and go2rtc consumers closed, so the camera never
      // has recorder + sub + talk at once.
      const session = proxyWebSocket(socket, deps.go2rtc.wsUrl(cameraId, "talk"), {
        maxMs: maxSessionMs,
        log,
        headers: deps.go2rtc.apiHeaders(),
        ready: deps.live.releaseSub(cameraId),
      });
      active.set(cameraId, session);
      audit("talkback.start", cameraId, user);
      log.info({ cameraId }, "talk session started");
      void session.done.then((reason) => {
        active.delete(cameraId);
        const durationMs = Math.max(0, deps.clock.now() - startedMs);
        audit("talkback.stop", cameraId, user, { durationMs, reason });
        log.info({ cameraId, durationMs, reason }, "talk session ended");
      });
      return true;
    },
  };
}

const RECORDING_SUB = "the recorder is on the sub stream (degraded)";

/**
 * The recorder holds the camera's sub stream (degraded: main failing). closeSubViewers cannot free
 * that session, so a talk session could make three: talk-back is refused until main is back.
 */
function recordingSub(services: Pick<Services, "recorder">, cameraId: string): boolean {
  const recorder = services.recorder.state(cameraId);
  return (
    recorder.state === "degraded" || (recorder.state !== "stopped" && recorder.stream === "sub")
  );
}

/** liveRoutes.talkWs (WS /api/talk/:cameraId/ws). */
export function registerTalkbackRoutes(app: FastifyInstance, services: Services): void {
  registerGuardedWsRoute(
    app,
    liveRoutes.talkWs,
    (request, reply) => {
      const { cameraId } = request.params as { cameraId: string };
      if (!enabledCamera(services, cameraId)) {
        return sendError(reply, 404, "not_found", "unknown or disabled camera");
      }
      if (!services.talkback.available(cameraId)) {
        return sendError(reply, 404, "talkback_unavailable", "talkback is not set up");
      }
      if (services.talkback.isActive(cameraId)) {
        return sendError(reply, 409, "talk_busy", "another talk session is open");
      }
      if (recordingSub(services, cameraId)) {
        return sendError(reply, 409, "camera_busy", RECORDING_SUB);
      }
      return undefined;
    },
    (socket, request) => {
      const { cameraId } = request.params as { cameraId: string };
      // The recorder may have fallen back to sub during the upgrade.
      if (recordingSub(services, cameraId)) {
        socket.close(CLOSE_TALK_BUSY, RECORDING_SUB);
        return;
      }
      services.talkback.open(socket, cameraId, {
        userId: request.user?.id ?? null,
        ip: request.ip,
      });
    },
  );
}

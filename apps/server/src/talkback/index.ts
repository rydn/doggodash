// Push-to-talk: one talk session per camera, proxied to go2rtc's <cameraId>_talk (tapo://)
// stream for at most TALK_SESSION_MAX_MS, with talkback.start/stop audit rows.
import { auditLog } from "@doggodash/db";
import { liveRoutes, TALK_SESSION_MAX_MS } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { type AnalyticsService, PAUSE_FOR_TALK_MAX_MS } from "../analytics/index.js";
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
  /** A talk session pauses analytics on its camera (design-3 s13). */
  analytics: Pick<AnalyticsService, "pauseForTalk" | "resume">;
}

/** Close code when a second talk socket races past the 409 check. */
export const CLOSE_TALK_BUSY = 4409;

export interface TalkbackOptions {
  /** Session cap (default TALK_SESSION_MAX_MS). */
  maxSessionMs?: number;
  /**
   * Backstop for analytics.pauseForTalk, which caps itself at PAUSE_FOR_TALK_MAX_MS: talk never
   * waits longer than this for the pause (default PAUSE_FOR_TALK_MAX_MS).
   */
  pauseMaxMs?: number;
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
  const pauseMaxMs = options.pauseMaxMs ?? PAUSE_FOR_TALK_MAX_MS;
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

  /** analytics.pauseForTalk, capped and never rejecting. */
  async function pauseAnalytics(cameraId: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const capped = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), pauseMaxMs);
    });
    try {
      const outcome = await Promise.race([deps.analytics.pauseForTalk(cameraId), capped]);
      if (outcome === "timeout")
        log.warn({ cameraId }, "analytics did not pause in time; continuing");
    } catch (err) {
      log.warn({ err, cameraId }, "could not pause analytics; continuing");
    } finally {
      clearTimeout(timer);
    }
  }

  function resumeAnalytics(cameraId: string): void {
    try {
      deps.analytics.resume(cameraId);
    } catch (err) {
      log.error({ err, cameraId }, "could not resume analytics");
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
      let ended = false;
      // tapo:// may count as another camera session: free the sub stream (design-3 s13).
      // First analytics pauses the camera (its ffmpeg, a consumer of <camera>_sub, exits), then
      // the in-flight snapshot is aborted and the sub proxies closed until go2rtc lists no sub
      // consumer. Only then does the talk upstream connect, so the camera never has
      // recorder + sub + talk at once. Each step is capped; neither rejects.
      const ready = pauseAnalytics(cameraId).then(() =>
        ended ? undefined : deps.live.releaseSub(cameraId),
      );
      const session = proxyWebSocket(socket, deps.go2rtc.wsUrl(cameraId, "talk"), {
        maxMs: maxSessionMs,
        log,
        headers: deps.go2rtc.apiHeaders(),
        ready,
      });
      active.set(cameraId, session);
      audit("talkback.start", cameraId, user);
      log.info({ cameraId }, "talk session started");
      // Every end (client close, time limit, upstream error/refusal, shutdown) resolves done.
      void session.done.then((reason) => {
        ended = true;
        resumeAnalytics(cameraId);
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

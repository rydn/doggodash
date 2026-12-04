// Live view: an authenticated WebSocket proxy to go2rtc's /api/ws (WebRTC signalling and MSE)
// for the known streams <cameraId>_main|_sub, and cached sub-stream snapshots.
//
// Camera session budget (design-3, the C530WS allows 2): the recorder holds one (main, or sub
// while degraded); a talk session (tapo://) may count as another. So while a camera has a talk
// session open, nothing new may open its sub stream: sub viewers get 409 camera_busy (or
// CLOSE_TALKBACK if they raced past the check), snapshots serve the last cached frame or 409, and
// when the recorder itself is on sub (degraded) main viewers are refused too. Talk-back refuses
// to start while the recorder is degraded (talkback/index.ts).
import { LIVE_SESSION_MAX_MS, liveRoutes } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { enabledCamera, type Go2rtcService, streamName } from "../go2rtc/index.js";
import { sendError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { Component, ComponentStatus, Core, Services } from "../services.js";
import { type ProxySession, proxyWebSocket } from "./proxy.js";
import { registerGuardedWsRoute } from "./ws-route.js";

export { PROXY_HIGH_WATER_BYTES, type ProxySession, proxyWebSocket } from "./proxy.js";
export { registerGuardedWsRoute } from "./ws-route.js";

export interface LiveDeps extends Core {
  go2rtc: Go2rtcService;
}

/** Snapshots are reused for this long (grid posters). */
export const SNAPSHOT_CACHE_MS = 5000;
/** Close code sent to a sub viewer when talkback needs the camera session. */
export const CLOSE_TALKBACK = 4001;
/** Close code when the server shuts down. */
export const CLOSE_SHUTDOWN = 1001;

/** releaseSub gives up waiting for go2rtc to drop the sub consumers after this long. */
export const RELEASE_SUB_MAX_MS = 2000;
const RELEASE_POLL_MS = 50;

export interface LiveOptions {
  /** releaseSub cap (default RELEASE_SUB_MAX_MS). */
  releaseMaxMs?: number;
  fetch?: typeof fetch;
  /** Session cap (default LIVE_SESSION_MAX_MS). */
  maxSessionMs?: number;
}

/** stop(): close every proxied WebSocket. */
export interface LiveService extends Component {
  /** Open live WebSocket sessions. */
  activeSessions(cameraId?: string): number;
  /** Close the _sub viewers of a camera (talkback frees the sub session). */
  closeSubViewers(cameraId: string): void;
  /**
   * Free the camera's sub session before a talk session needs it: abort the in-flight snapshot
   * fetch, close the sub viewers and wait until they are gone (their sockets closed and go2rtc
   * listing no consumer on <cameraId>_sub), capped at RELEASE_SUB_MAX_MS. Never rejects.
   */
  releaseSub(cameraId: string): Promise<void>;
  /** Proxy a browser socket to <cameraId>_<kind>; the caller has checked the camera. */
  open(socket: Parameters<typeof proxyWebSocket>[0], cameraId: string, kind: "main" | "sub"): void;
  /** JPEG of the sub stream, at most SNAPSHOT_CACHE_MS old. */
  snapshot(cameraId: string): Promise<Buffer>;
  /** The last snapshot fetched, whatever its age, without asking go2rtc; null if none. */
  cachedSnapshot(cameraId: string): Promise<Buffer> | null;
}

interface Session {
  cameraId: string;
  kind: "main" | "sub";
  proxy: ProxySession;
}

export function createLive(deps: LiveDeps, options: LiveOptions = {}): LiveService {
  const log = deps.log.child({ area: "live" });
  const doFetch = options.fetch ?? fetch;
  const maxSessionMs = options.maxSessionMs ?? LIVE_SESSION_MAX_MS;
  const sessions = new Set<Session>();
  const snapshots = new Map<string, { atMs: number; body: Promise<Buffer> }>();
  const inflight = new Map<string, AbortController>();
  const releaseMaxMs = options.releaseMaxMs ?? RELEASE_SUB_MAX_MS;
  let running = false;

  async function fetchSnapshot(cameraId: string): Promise<Buffer> {
    const src = encodeURIComponent(streamName(cameraId, "sub"));
    const controller = new AbortController();
    inflight.set(cameraId, controller);
    try {
      const res = await doFetch(deps.go2rtc.apiUrl(`/api/frame.jpeg?src=${src}`), {
        headers: deps.go2rtc.apiHeaders(),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`go2rtc answered ${res.status}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } finally {
      if (inflight.get(cameraId) === controller) inflight.delete(cameraId);
    }
  }

  /** go2rtc lists no consumer on <cameraId>_sub (or cannot be asked: then assume gone). */
  async function subIdle(cameraId: string): Promise<boolean> {
    try {
      const res = await doFetch(deps.go2rtc.apiUrl("/api/streams"), {
        headers: deps.go2rtc.apiHeaders(),
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return true;
      }
      const streams = (await res.json()) as Record<string, { consumers?: unknown[] | null }>;
      return !streams[streamName(cameraId, "sub")]?.consumers?.length;
    } catch {
      return true;
    }
  }

  return {
    name: "live",
    async start() {
      running = true;
    },
    async stop() {
      running = false;
      const open = [...sessions];
      for (const session of open) session.proxy.close(CLOSE_SHUTDOWN, "server stopping");
      await Promise.all(open.map((session) => session.proxy.done));
      snapshots.clear();
    },
    status: (): ComponentStatus => ({
      name: "live",
      state: running ? "running" : "stopped",
      detail: running ? `${sessions.size} viewer(s)` : null,
    }),
    activeSessions(cameraId) {
      let n = 0;
      for (const session of sessions) if (!cameraId || session.cameraId === cameraId) n++;
      return n;
    },
    closeSubViewers(cameraId) {
      for (const session of sessions) {
        if (session.cameraId === cameraId && session.kind === "sub") {
          session.proxy.close(CLOSE_TALKBACK, "camera busy with talkback");
        }
      }
    },
    async releaseSub(cameraId) {
      inflight.get(cameraId)?.abort();
      const closing: Promise<string>[] = [];
      for (const session of sessions) {
        if (session.cameraId === cameraId && session.kind === "sub") {
          session.proxy.close(CLOSE_TALKBACK, "camera busy with talkback");
          closing.push(session.proxy.done);
        }
      }
      const deadline = Date.now() + releaseMaxMs;
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      await Promise.race([Promise.all(closing), wait(releaseMaxMs)]);
      while (!(await subIdle(cameraId))) {
        if (Date.now() >= deadline) {
          log.warn({ cameraId }, "go2rtc still lists sub consumers; continuing");
          return;
        }
        await wait(RELEASE_POLL_MS);
      }
    },
    open(socket, cameraId, kind) {
      const proxy = proxyWebSocket(socket, deps.go2rtc.wsUrl(cameraId, kind), {
        maxMs: maxSessionMs,
        log,
        headers: deps.go2rtc.apiHeaders(),
      });
      const session: Session = { cameraId, kind, proxy };
      sessions.add(session);
      log.debug({ cameraId, kind }, "live viewer connected");
      void proxy.done.then((reason) => {
        sessions.delete(session);
        log.debug({ cameraId, kind, reason }, "live viewer disconnected");
      });
    },
    async snapshot(cameraId) {
      const now = deps.clock.now();
      const cached = snapshots.get(cameraId);
      if (cached && now - cached.atMs < SNAPSHOT_CACHE_MS) return cached.body;
      const body = fetchSnapshot(cameraId);
      snapshots.set(cameraId, { atMs: now, body });
      body.catch(() => {
        if (snapshots.get(cameraId)?.body === body) snapshots.delete(cameraId);
      });
      return body;
    },
    cachedSnapshot: (cameraId) => snapshots.get(cameraId)?.body ?? null,
  };
}

/**
 * Why a new <cameraId>_<kind> session would exceed the camera's session budget (a talk session
 * is open), or null when it may open.
 */
export function liveBusyReason(
  services: Pick<Services, "talkback" | "recorder">,
  cameraId: string,
  kind: "main" | "sub",
): string | null {
  if (!services.talkback.isActive(cameraId)) return null;
  if (kind === "sub") return "camera busy with talkback";
  const recorder = services.recorder.state(cameraId);
  if (
    recorder.state === "degraded" ||
    (recorder.state !== "stopped" && recorder.stream === "sub")
  ) {
    return "camera busy with talkback while recording the sub stream";
  }
  return null;
}

/** liveRoutes.ws (WS /api/live/:cameraId/:kind/ws) and liveRoutes.snapshot. */
export function registerLiveRoutes(app: FastifyInstance, services: Services): void {
  registerGuardedWsRoute(
    app,
    liveRoutes.ws,
    (request, reply) => {
      const { cameraId, kind } = request.params as { cameraId: string; kind: "main" | "sub" };
      if (!enabledCamera(services, cameraId)) {
        return sendError(reply, 404, "not_found", "unknown or disabled camera");
      }
      const busy = liveBusyReason(services, cameraId, kind);
      if (busy) return sendError(reply, 409, "camera_busy", busy);
      return undefined;
    },
    (socket, request) => {
      const { cameraId, kind } = request.params as { cameraId: string; kind: "main" | "sub" };
      // A talk session may have opened during the upgrade.
      const busy = liveBusyReason(services, cameraId, kind);
      if (busy) {
        socket.close(CLOSE_TALKBACK, busy);
        return;
      }
      services.live.open(socket, cameraId, kind);
    },
  );

  registerRoute(app, liveRoutes.snapshot, async (request, reply) => {
    const { cameraId } = request.params;
    if (!enabledCamera(services, cameraId)) {
      return sendError(reply, 404, "not_found", "unknown or disabled camera");
    }
    // Fetching a frame opens <cameraId>_sub: while talking, only the cached one.
    const talking = services.talkback.isActive(cameraId);
    const pending = talking
      ? services.live.cachedSnapshot(cameraId)
      : services.live.snapshot(cameraId);
    if (!pending) return sendError(reply, 409, "camera_busy", "camera busy with talkback");
    let body: Buffer;
    try {
      body = await pending;
    } catch (err) {
      request.log.warn({ cameraId, err: (err as Error).message }, "snapshot failed");
      return sendError(reply, 502, "snapshot_failed", "no frame from the camera");
    }
    return reply.header("cache-control", "private, max-age=5").type("image/jpeg").send(body);
  });
}

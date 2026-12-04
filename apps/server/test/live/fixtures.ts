import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseCameraConfig } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { createGo2rtc } from "../../src/go2rtc/index.js";
import { buildHttpServer } from "../../src/http/server.js";
import { createLive, type LiveOptions } from "../../src/live/index.js";
import type { Services } from "../../src/services.js";
import {
  createTalkback,
  type TalkbackDeps,
  type TalkbackOptions,
} from "../../src/talkback/index.js";
import { TEST_CAMERAS_YAML, tempDir, testServices } from "../helpers.js";

export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
export const TALK_HASH = "0123456789abcdef0123456789abcdef";

/**
 * A stand-in for go2rtc's API: /api/ws echoes, /api/frame.jpeg serves JPEG. Like the real one
 * (api.local_auth), it answers 401 to any request without the expected Authorization header.
 */
export interface FakeGo2rtc {
  port: number;
  /** Request URLs of every upstream WebSocket. */
  wsUrls: string[];
  sockets: WebSocket[];
  frameHits: number;
  frameStatus: number;
  /** The Authorization value go2rtc demands (null: anything goes). */
  auth: string | null;
  /** Hold /api/frame.jpeg responses until releaseFrames() (the request counts as a producer). */
  holdFrames: boolean;
  releaseFrames(): void;
  /** Delay (ms) before an upstream socket stops counting as a consumer after it closes. */
  teardownDelayMs: number;
  /**
   * Camera sessions now held per camera: streams (<cam>_main, _sub, _talk) with a consumer,
   * as go2rtc shares one camera session per stream however many viewers it has.
   */
  concurrent: Map<string, number>;
  /** The most camera sessions any camera has had at once. */
  peak: Map<string, number>;
  /** Requests and upgrades refused for a missing or wrong Authorization. */
  unauthorized: number;
  close(): Promise<void>;
}

export async function startFakeGo2rtc(): Promise<FakeGo2rtc> {
  const fake: FakeGo2rtc = {
    port: 0,
    wsUrls: [],
    sockets: [],
    frameHits: 0,
    frameStatus: 200,
    auth: null,
    holdFrames: false,
    releaseFrames: () => {},
    teardownDelayMs: 0,
    concurrent: new Map(),
    peak: new Map(),
    unauthorized: 0,
    close: async () => {},
  };
  const authorized = (header: string | undefined) => {
    if (fake.auth === null || header === fake.auth) return true;
    fake.unauthorized++;
    return false;
  };
  const held = new Set<() => void>();
  fake.releaseFrames = () => {
    for (const release of [...held]) release();
  };
  const camOf = (src: string) => src.split("_")[0] ?? src;
  // consumers per stream name, for /api/streams
  const consumers = new Map<string, number>();
  const consume = (src: string, by: number) => {
    consumers.set(src, (consumers.get(src) ?? 0) + by);
    const cam = camOf(src);
    let n = 0;
    for (const [name, count] of consumers) if (camOf(name) === cam && count > 0) n++;
    fake.concurrent.set(cam, n);
    fake.peak.set(cam, Math.max(fake.peak.get(cam) ?? 0, n));
  };
  const server: Server = createServer((req, res) => {
    if (!authorized(req.headers.authorization)) {
      res.writeHead(401).end();
      return;
    }
    if (req.url?.startsWith("/api/streams")) {
      const body: Record<string, { consumers: object[] | null }> = {};
      for (const [src, n] of consumers) {
        body[src] = { consumers: n > 0 ? Array.from({ length: n }, () => ({})) : null };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      return;
    }
    if (req.url?.startsWith("/api/frame.jpeg")) {
      fake.frameHits++;
      const src = new URL(req.url, "http://x").searchParams.get("src") ?? "";
      const answer = () => {
        res.writeHead(fake.frameStatus, { "content-type": "image/jpeg" });
        res.end(fake.frameStatus === 200 ? JPEG : undefined);
      };
      if (!fake.holdFrames) return answer();
      consume(src, 1);
      let over = false;
      const finish = () => {
        if (over) return;
        over = true;
        held.delete(release);
        consume(src, -1);
      };
      const release = () => {
        finish();
        if (!res.destroyed) answer();
      };
      held.add(release);
      req.on("close", finish);
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    server,
    path: "/api/ws",
    verifyClient: (info, done) =>
      authorized(info.req.headers.authorization) ? done(true) : done(false, 401),
  });
  wss.on("connection", (socket, req) => {
    fake.wsUrls.push(req.url ?? "");
    fake.sockets.push(socket);
    const src = new URL(req.url ?? "", "http://x").searchParams.get("src") ?? "";
    consume(src, 1);
    socket.on("close", () => {
      setTimeout(() => consume(src, -1), fake.teardownDelayMs);
    });
    socket.on("message", (data: RawData, isBinary) => {
      // Echo, tagging text so the test sees it went through the upstream.
      if (isBinary) socket.send(data, { binary: true });
      else socket.send(`echo:${data.toString()}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.port = (server.address() as AddressInfo).port;
  fake.close = async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return fake;
}

export interface LiveHarness {
  services: Services;
  app: FastifyInstance;
  fake: FakeGo2rtc;
  base: string;
  origin: string;
  close(): Promise<void>;
}

/**
 * The real HTTP server with real live/talkback areas, talking to a fake go2rtc. fake-1 has
 * talkback; cookie dd_session=good is a session of user 1.
 */
export async function startLiveHarness(
  options: {
    live?: LiveOptions;
    talkback?: TalkbackOptions;
    /** What talkback pauses (default: an analytics that is not connected). */
    analytics?: TalkbackDeps["analytics"];
  } = {},
): Promise<LiveHarness> {
  const { dir, cleanup } = tempDir();
  const fake = await startFakeGo2rtc();
  const cameras = parseCameraConfig(
    TEST_CAMERAS_YAML.replace(
      "onvif: { port: 12020 }",
      `onvif: { port: 12020 }\n    talkback: { cloud_password_hash: "${TALK_HASH}" }`,
    ),
  );
  const services = testServices(dir, {
    areas: (core) => {
      const real = createGo2rtc(core);
      const go2rtc = {
        ...real,
        apiUrl: (path: string) => `http://127.0.0.1:${fake.port}${path}`,
        wsUrl: (cameraId: string, kind: string) =>
          `ws://127.0.0.1:${fake.port}/api/ws?src=${encodeURIComponent(`${cameraId}_${kind}`)}`,
      };
      const withTalk = { ...core, cameras, go2rtc };
      const live = createLive(withTalk, options.live);
      const analytics = options.analytics ?? { pauseForTalk: async () => {}, resume: () => {} };
      const talkback = createTalkback({ ...withTalk, live, analytics }, options.talkback);
      const auth = {
        ...createAuth(core),
        async authenticate(request: { headers: { cookie?: string | undefined } }) {
          return request.headers.cookie?.includes("dd_session=good")
            ? { id: 1, username: "admin" }
            : null;
        },
      };
      return { go2rtc, live, talkback, auth };
    },
  });
  fake.auth = services.go2rtc.apiHeaders()["authorization"] ?? null;
  // Same cameras (and talkback) as the areas see.
  Object.assign(services, { cameras });
  reconcileCameras(services.db.db, services.cameras, Date.now());
  await services.live.start();
  await services.talkback.start();
  const app = await buildHttpServer(services, { webRoot: null });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;
  return {
    services,
    app,
    fake,
    base: `ws://127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
    async close() {
      await services.talkback.stop();
      await services.live.stop();
      await app.close();
      await fake.close();
      services.db.sqlite.close();
      cleanup();
    },
  };
}

export type Connected = { ws: WebSocket; status?: undefined } | { ws?: undefined; status: number };

/** Open a WebSocket; resolves with the socket once open, or the HTTP status it was refused with. */
export function connect(url: string, headers: Record<string, string>): Promise<Connected> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
      ws.terminate();
    });
    ws.once("error", (err) => {
      if (ws.readyState !== WebSocket.CLOSED) reject(err);
    });
  });
}

export function nextMessage(ws: WebSocket): Promise<{ data: Buffer; isBinary: boolean }> {
  return new Promise((resolve) => {
    ws.once("message", (data: RawData, isBinary) => resolve({ data: data as Buffer, isBinary }));
  });
}

export function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve({ code: 0, reason: "" });
  return new Promise((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

export async function until(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

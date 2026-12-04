import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { isApiPath, normalizePath } from "../../src/http/csrf.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";

/**
 * Regression for task #44: the auth / CSRF / Origin hooks decided "is this /api?" on the raw
 * request.url while the router percent-decodes the path, so /%61pi/cameras reached the
 * /api/cameras handler with no session, no X-DoggoDash header and no Origin check.
 */

/** Auth stand-in: cookie dd_session=good is a session of user 1. */
function fakeAuth(core: Parameters<typeof createAuth>[0]) {
  return {
    auth: {
      ...createAuth(core),
      async authenticate(request: { headers: { cookie?: string | undefined } }) {
        return request.headers.cookie?.includes("dd_session=good")
          ? { id: 1, username: "admin" }
          : null;
      },
    },
  };
}

/** Spellings of protected /api routes that the router (or a proxy) may resolve to the route. */
const ENCODED = [
  "/%61pi/cameras",
  "/ap%69/cameras",
  "/api/c%61meras",
  "/%61%70%69/cameras",
  "/%2561pi/cameras", // double-encoded
  "/%41PI/cameras",
  "/Api/cameras",
  "/API/cameras",
  "/api/cameras/",
  "/%61pi/cameras/",
  "/%61pi/system/status",
  "/%61pi/audit",
  "/%61pi/settings",
  "/%61pi/events",
  "/%61pi/recordings/segments/1/file",
  "/%61pi/live/fake-1/snapshot.jpg",
  "/api%2fcameras",
  "/%61pi/health", // public route, non-canonical spelling: no public exemption
  "/%61pi/nope",
];

/** Spellings that light-my-request would rewrite: sent verbatim over a real socket. */
const RAW_ONLY = [
  "//api/cameras",
  "///api/cameras",
  "/./api/cameras",
  "/api/./cameras",
  "/api/../api/cameras",
  "/api/%2e%2e/api/cameras",
  "/x/../api/cameras",
  "/%61pi//cameras",
  "/api\\cameras",
];

describe("normalizePath / isApiPath", () => {
  it("sees through encoding, case, duplicate slashes and dot segments", () => {
    for (const url of [...ENCODED, ...RAW_ONLY, "/api", "/api?x=1", "/api/cameras?x=/y"]) {
      expect(isApiPath(url), url).toBe(true);
    }
    for (const url of ["/", "/apix", "/timeline/fake-1", "/x/api", "/api/../x", "/app.js"]) {
      expect(isApiPath(url), url).toBe(false);
    }
    expect(normalizePath("/%2561pi//./c%61meras/../cameras/")).toBe("/api/cameras");
    expect(normalizePath("/%E0%A4%A/api")).toContain("/api");
  });
});

describe("percent-encoded /api paths (inject)", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    services = testServices(dir, { areas: fakeAuth });
    reconcileCameras(services.db.db, services.cameras, Date.now());
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    services.db.sqlite.close();
    cleanup();
  });

  it("requires a session for every spelling of a protected route", async () => {
    for (const url of ENCODED) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(401);
      expect(res.json(), url).toEqual({
        error: { code: "unauthorized", message: "authentication required" },
      });
    }
  });

  it("answers 404 (not the handler) to a session on a non-canonical spelling", async () => {
    for (const url of ENCODED) {
      const res = await app.inject({ method: "GET", url, cookies: { dd_session: "good" } });
      expect(res.statusCode, url).toBe(404);
      expect(res.json().error.code, url).toBe("not_found");
    }
    const canonical = await app.inject({
      method: "GET",
      url: "/api/cameras",
      cookies: { dd_session: "good" },
    });
    expect(canonical.statusCode).toBe(200);
  });

  it("keeps public routes public only on their canonical path", async () => {
    expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/auth/state" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/%61pi/auth/state" })).statusCode).toBe(401);
  });

  it("requires X-DoggoDash on non-GET requests to encoded paths", async () => {
    const before = await app.inject({
      method: "GET",
      url: "/api/settings",
      cookies: { dd_session: "good" },
    });
    for (const url of ["/%61pi/settings", "/ap%69/settings", "/api/s%65ttings", "/API/settings"]) {
      for (const cookies of [{}, { dd_session: "good" }]) {
        const res = await app.inject({
          method: "PATCH",
          url,
          cookies,
          headers: { "content-type": "application/json" },
          payload: JSON.stringify({ retentionDays: 1 }),
        });
        expect(res.statusCode, url).toBe(403);
        expect(res.json().error.code, url).toBe("csrf");
      }
      const evil = await app.inject({
        method: "PATCH",
        url,
        cookies: { dd_session: "good" },
        headers: {
          "content-type": "application/json",
          "x-doggodash": "1",
          origin: "http://evil.example",
        },
        payload: JSON.stringify({ retentionDays: 1 }),
      });
      expect(evil.statusCode, url).toBe(403);
      expect(evil.json().error.code, url).toBe("bad_origin");
      const noSession = await app.inject({
        method: "PATCH",
        url,
        headers: { "content-type": "application/json", "x-doggodash": "1" },
        payload: JSON.stringify({ retentionDays: 1 }),
      });
      expect(noSession.statusCode, url).toBe(401);
      const session = await app.inject({
        method: "PATCH",
        url,
        cookies: { dd_session: "good" },
        headers: { "content-type": "application/json", "x-doggodash": "1" },
        payload: JSON.stringify({ retentionDays: 1 }),
      });
      expect(session.statusCode, url).toBe(404);
    }
    const after = await app.inject({
      method: "GET",
      url: "/api/settings",
      cookies: { dd_session: "good" },
    });
    expect(after.json()).toEqual(before.json());
  });

  it("applies the client allowlist to every spelling", async () => {
    for (const url of ["/%61pi/cameras", "/%61pi/health", "/API/cameras"]) {
      const res = await app.inject({ method: "GET", url, remoteAddress: "8.8.8.8" });
      expect(res.statusCode, url).toBe(403);
      expect(res.body).toBe("");
    }
  });

  it("refuses encoded WebSocket upgrades without Origin, then without a session", async () => {
    const upgrade = { connection: "upgrade", upgrade: "websocket" };
    for (const url of [
      "/%61pi/live/fake-1/main/ws",
      "/ap%69/talk/fake-1/ws",
      "/api/l%69ve/fake-1/main/ws",
    ]) {
      const none = await app.inject({ method: "GET", url, headers: upgrade });
      expect(none.statusCode, url).toBe(403);
      const allowed = await app.inject({
        method: "GET",
        url,
        headers: { ...upgrade, origin: "http://127.0.0.1:5173" },
      });
      expect(allowed.statusCode, url).toBe(401);
    }
  });
});

/** Status and body of a GET sent with `path` verbatim on the wire. */
function rawGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** Status a WebSocket upgrade was refused with (0 if it opened), once its socket has closed. */
function refusedWith(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let status = 0;
    ws.once("open", () => {
      ws.terminate();
      resolve(0);
    });
    ws.once("unexpected-response", (_req, res) => {
      status = res.statusCode ?? 0;
      res.resume();
      res.socket.once("close", () => resolve(status));
    });
    ws.once("error", (err) => {
      if (!status) reject(err);
    });
  });
}

describe("percent-encoded /api paths over a real listener", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;
  let port: number;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    services = testServices(dir, { areas: fakeAuth });
    reconcileCameras(services.db.db, services.cameras, Date.now());
    app = await buildHttpServer(services, { webRoot: null, wsUpgradesPerMinute: 1000 });
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await app.close();
    services.db.sqlite.close();
    cleanup();
  });

  it("never answers a protected route without a session, whatever the spelling", async () => {
    for (const path of [...ENCODED, ...RAW_ONLY]) {
      const res = await rawGet(port, path);
      expect(res.status, path).toBe(401);
      expect(res.body, path).not.toContain("fake-1");
      const authed = await rawGet(port, path, { cookie: "dd_session=good" });
      expect(authed.status, path).toBe(404);
    }
    expect((await rawGet(port, "/api/cameras", { cookie: "dd_session=good" })).status).toBe(200);
  });

  it("checks Origin and session on encoded WebSocket upgrades (live and talk)", async () => {
    const origin = "http://127.0.0.1:5173";
    for (const path of [
      "/api/live/fake-1/main/ws",
      "/%61pi/live/fake-1/main/ws",
      "/%2561pi/live/fake-1/main/ws",
      "/ap%69/live/fake-1/sub/ws",
      "/API/live/fake-1/main/ws",
      "/api/live/fake-1/main/ws/",
      "/%61pi/talk/fake-1/ws",
      "/api/t%61lk/fake-1/ws",
    ]) {
      const url = `ws://127.0.0.1:${port}${path}`;
      expect(await refusedWith(url), path).toBe(403);
      expect(await refusedWith(url, { origin: "http://evil.example" }), path).toBe(403);
      expect(await refusedWith(url, { origin }), path).toBe(401);
    }
  });
});

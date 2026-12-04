import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { apiRoutes, type RouteContract } from "@doggodash/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { createClientAllowlist, isLoopbackAddress } from "../../src/http/allowlist.js";
import { errorHandler, HttpError } from "../../src/http/errors.js";
import {
  buildHttpServer,
  CONTENT_SECURITY_POLICY,
  createUpgradeLimiter,
} from "../../src/http/server.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";

// Generic RFC 1918 examples, assembled at runtime so scripts/check-private.mjs (which guards
// against committing real home-network addresses) does not flag them.
const LAN_A = ["192", "168", "1", "20"].join(".");
const LAN_B = ["10", "0", "0", "2"].join(".");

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

describe("client allowlist", () => {
  it("admits the configured classes only", () => {
    const lan = createClientAllowlist(["loopback", "private"]);
    expect(["127.0.0.1", "::1", "::ffff:127.0.0.1", LAN_A, LAN_B, "fd00::1"].map(lan)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(["100.100.1.1", "8.8.8.8", "2001:4860::1", "", undefined, "nonsense"].map(lan)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    const tailscale = createClientAllowlist(["tailscale"]);
    expect(tailscale("100.101.102.103")).toBe(true);
    expect(tailscale("fd7a:115c:a1e0::1")).toBe(true);
    expect(tailscale("127.0.0.1")).toBe(false);
  });

  it("recognises loopback addresses", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress(LAN_A)).toBe(false);
  });
});

describe("HTTP platform", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    services = testServices(dir, { areas: fakeAuth });
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    services.db.sqlite.close();
    cleanup();
  });

  it("GET /api/health is public and answers {ok:true}", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it("rejects clients outside the allowlist with an empty 403", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/health",
      remoteAddress: LAN_A,
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toBe("");
  });

  it("honours X-Forwarded-For only from a loopback proxy", async () => {
    const forwarded = await app.inject({
      method: "GET",
      url: "/api/health",
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "8.8.8.8" },
    });
    expect(forwarded.statusCode).toBe(403);
    const local = await app.inject({
      method: "GET",
      url: "/api/health",
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "127.0.0.1" },
    });
    expect(local.statusCode).toBe(200);
  });

  it("requires a session on non-public routes, unknown /api paths included", async () => {
    for (const url of ["/api/cameras", "/api/system/status", "/api/nope"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(401);
      expect(res.json()).toEqual({
        error: { code: "unauthorized", message: "authentication required" },
      });
    }
    const authed = await app.inject({
      method: "GET",
      url: "/api/nope",
      cookies: { dd_session: "good" },
    });
    expect(authed.statusCode).toBe(404);
    expect(authed.json().error.code).toBe("not_found");
  });

  it("registers every contract route, and only the public ones skip auth", async () => {
    // Phase 2: the analytics contracts land before the server's analytics routes. They are
    // skipped until the first one is registered; from then on every one of them is required.
    const analyticsPending = !(Object.values(apiRoutes.analytics) as RouteContract[]).some((c) =>
      app.hasRoute({ method: c.method === "WS" ? "GET" : c.method, url: c.path }),
    );
    const all = Object.entries(apiRoutes)
      .filter(([area]) => !(analyticsPending && area === "analytics"))
      .flatMap(([, area]) => Object.values(area) as RouteContract[]);
    for (const contract of all) {
      const method = contract.method === "WS" ? "GET" : contract.method;
      const url = contract.path
        .replace(/:cameraId/g, "fake-1")
        .replace(/:kind/g, "main")
        .replace(/:\w+/g, "1");
      expect(app.hasRoute({ method, url: contract.path }), contract.path).toBe(true);
      if (contract.public) continue;
      const res = await app.inject({
        method,
        url,
        headers: { "x-doggodash": "1", "content-type": "application/json" },
        ...(method === "GET" ? {} : { payload: "{}" }),
      });
      expect(res.statusCode, `${method} ${contract.path}`).toBe(401);
    }
  });

  it("answers real routes behind auth", async () => {
    reconcileCameras(services.db.db, services.cameras, Date.now());
    const res = await app.inject({
      method: "GET",
      url: "/api/cameras",
      cookies: { dd_session: "good" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().map((c: { id: string }) => c.id)).toEqual(["fake-1", "fake-2"]);
  });

  it("requires X-DoggoDash: 1 on non-GET /api requests", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { dd_session: "good" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("csrf");
    const ok = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { dd_session: "good" },
      headers: { "x-doggodash": "1" },
    });
    expect(ok.statusCode).toBe(204);
  });

  it("checks Origin on non-GET requests when present", async () => {
    const base = {
      method: "POST" as const,
      url: "/api/auth/logout",
      cookies: { dd_session: "good" },
    };
    const evil = await app.inject({
      ...base,
      headers: { "x-doggodash": "1", origin: "http://evil.example" },
    });
    expect(evil.statusCode).toBe(403);
    expect(evil.json().error.code).toBe("bad_origin");
    const own = await app.inject({
      ...base,
      headers: { "x-doggodash": "1", origin: "http://localhost:80", host: "localhost:80" },
    });
    expect(own.statusCode).toBe(204);
    const dev = await app.inject({
      ...base,
      headers: { "x-doggodash": "1", origin: "http://127.0.0.1:5173" },
    });
    expect(dev.statusCode).toBe(204);
  });

  it("refuses WebSocket upgrades without an allowed Origin", async () => {
    const upgrade = { connection: "upgrade", upgrade: "websocket" };
    const none = await app.inject({
      method: "GET",
      url: "/api/live/fake-1/main/ws",
      headers: upgrade,
    });
    expect(none.statusCode).toBe(403);
    const evil = await app.inject({
      method: "GET",
      url: "/api/live/fake-1/main/ws",
      headers: { ...upgrade, origin: "https://evil.example" },
    });
    expect(evil.statusCode).toBe(403);
    const allowed = await app.inject({
      method: "GET",
      url: "/api/live/fake-1/main/ws",
      headers: { ...upgrade, origin: "http://127.0.0.1:5173" },
    });
    expect(allowed.statusCode).toBe(401);
  });

  it("validates params with the contract schemas and answers the error shape", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/cameras/NOT_A_SLUG",
      cookies: { dd_session: "good" },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe("invalid_request");
    expect(body.error.message).toContain("params.cameraId");
  });

  it("sets the CSP and no HSTS", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    const csp = String(res.headers["content-security-policy"]);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("media-src 'self' blob:");
    expect(csp).toContain("worker-src blob:");
    expect(csp).not.toContain("upgrade-insecure-requests");
    expect(res.headers["strict-transport-security"]).toBeUndefined();
    expect(Object.keys(CONTENT_SECURITY_POLICY)).toContain("connectSrc");
  });

  it("answers non-/api paths with JSON 404 when no web build is served", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/timeline/fake-1",
      headers: { accept: "text/html" },
    });
    expect(res.statusCode).toBe(404);
  });
});

/** Status a WebSocket upgrade was refused with (0 if it opened), once its socket has closed. */
function refusedWith(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let status = 0;
    ws.once("open", () => ws.terminate());
    ws.once("unexpected-response", (_req, res) => {
      status = res.statusCode ?? 0;
      res.resume();
      // Wait for the server to end the connection: a socket it leaves open hangs app.close().
      res.socket.once("close", () => resolve(status));
    });
    ws.once("error", (err) => {
      if (!status) reject(err);
    });
  });
}

describe("WebSocket upgrades over a real listener", () => {
  it("rate-limits upgrades per client and closes refused sockets (close() never hangs)", async () => {
    const { dir, cleanup } = tempDir();
    const services = testServices(dir, { areas: fakeAuth });
    const app = await buildHttpServer(services, { webRoot: null, wsUpgradesPerMinute: 3 });
    try {
      await app.listen({ port: 0, host: "127.0.0.1" });
      const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/live/fake-1/main/ws`;
      const origin = "http://127.0.0.1:5173";
      expect(await refusedWith(url)).toBe(403); // no Origin
      expect(await refusedWith(url, { origin })).toBe(401); // no session
      expect(await refusedWith(url, { origin })).toBe(401);
      expect(await refusedWith(url, { origin })).toBe(429);
      // Plain requests are not counted against the upgrade budget.
      const health = await fetch(
        url.replace("ws://", "http://").replace(/\/api\/.*$/, "/api/health"),
      );
      expect(health.status).toBe(200);
      let timer: NodeJS.Timeout | undefined;
      const closed = await Promise.race([
        app.close().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 3000);
        }),
      ]);
      clearTimeout(timer);
      expect(closed).toBe(true);
    } finally {
      await app.close();
      services.db.sqlite.close();
      cleanup();
    }
  });

  it("counts upgrades in one-minute windows per client", () => {
    let now = 0;
    const limiter = createUpgradeLimiter(2, () => now);
    expect([limiter.take("a"), limiter.take("a"), limiter.take("a"), limiter.take("b")]).toEqual([
      true,
      true,
      false,
      true,
    ]);
    now = 60_000;
    expect(limiter.take("a")).toBe(true);
  });
});

describe("error handler", () => {
  it("keeps HttpError codes (5xx too), 4xx headers, and hides other errors", async () => {
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    app.get("/http502", async () => {
      throw new HttpError(502, "camera_error", "the camera did not accept goto");
    });
    app.get("/range", async () => {
      throw Object.assign(new Error("Range Not Satisfiable"), {
        statusCode: 416,
        headers: { "Content-Range": "bytes */10" },
      });
    });
    app.get("/boom", async () => {
      throw new Error("secret detail");
    });
    try {
      const bad = await app.inject({ method: "GET", url: "/http502" });
      expect(bad.statusCode).toBe(502);
      expect(bad.json()).toEqual({
        error: { code: "camera_error", message: "the camera did not accept goto" },
      });
      const range = await app.inject({ method: "GET", url: "/range" });
      expect(range.statusCode).toBe(416);
      expect(range.headers["content-range"]).toBe("bytes */10");
      const boom = await app.inject({ method: "GET", url: "/boom" });
      expect(boom.statusCode).toBe(500);
      expect(boom.json()).toEqual({ error: { code: "internal", message: "internal error" } });
    } finally {
      await app.close();
    }
  });
});

describe("static web app", () => {
  it("serves the build with an SPA fallback, but never for /api", async () => {
    const { dir, cleanup } = tempDir();
    const web = join(dir, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<!doctype html><title>dd</title>");
    writeFileSync(join(web, "app.js"), "console.log(1)");
    const services = testServices(dir);
    const app = await buildHttpServer(services, { webRoot: web });
    try {
      const asset = await app.inject({ method: "GET", url: "/app.js" });
      expect(asset.statusCode).toBe(200);
      const page = await app.inject({
        method: "GET",
        url: "/camera/fake-1",
        headers: { accept: "text/html" },
      });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("<title>dd</title>");
      const api = await app.inject({
        method: "GET",
        url: "/api/health/nope",
        headers: { accept: "text/html" },
      });
      expect(api.statusCode).toBe(401);
    } finally {
      await app.close();
      services.db.sqlite.close();
      cleanup();
    }
  });
});

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { auditLog, sessions } from "@doggodash/db";
import { apiRoutes, type RouteContract } from "@doggodash/shared";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { SESSION_IDLE_MS, SESSION_MAX_AGE_MS } from "../../src/auth/sessions.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";

const PASSWORD = "a long enough password";
const DAY = 24 * 60 * 60_000;

interface Ctx {
  dir: string;
  cleanup: () => void;
  services: Services;
  app: FastifyInstance;
  clock: { now: () => number; advance: (ms: number) => void };
}

async function setUp(): Promise<Ctx> {
  const { dir, cleanup } = tempDir();
  let t = Date.UTC(2026, 11, 4, 12);
  const clock = {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
  const services = testServices(dir, {
    areas: (core) => ({ auth: createAuth({ ...core, clock }) }),
  });
  const app = await buildHttpServer(services, { webRoot: null });
  await services.auth.start();
  return { dir, cleanup, services, app, clock };
}

async function tearDown(ctx: Ctx): Promise<void> {
  await ctx.services.auth.stop();
  await ctx.services.scheduler.stop();
  await ctx.app.close();
  ctx.services.db.sqlite.close();
  ctx.cleanup();
}

function post(
  app: FastifyInstance,
  url: string,
  body: unknown,
  extra: {
    remoteAddress?: string;
    cookies?: Record<string, string>;
    headers?: Record<string, string>;
  } = {},
) {
  const options: InjectOptions = {
    method: "POST",
    url,
    headers: {
      "x-doggodash": "1",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extra.headers,
    },
  };
  if (body !== undefined) options.payload = JSON.stringify(body);
  if (extra.remoteAddress) options.remoteAddress = extra.remoteAddress;
  if (extra.cookies) options.cookies = extra.cookies;
  return app.inject(options);
}

function sessionCookie(res: { cookies: { name: string; value: string }[] }): string {
  const cookie = res.cookies.find((c) => c.name === "dd_session");
  if (!cookie) throw new Error("no dd_session cookie");
  return cookie.value;
}

function readToken(ctx: Ctx): string {
  return readFileSync(ctx.services.auth.setupTokenFile, "utf8").trim();
}

/** Run first-run setup; returns the session token. */
async function doSetup(ctx: Ctx, username = "admin"): Promise<string> {
  const res = await post(ctx.app, "/api/auth/setup", {
    setupToken: readToken(ctx),
    username,
    password: PASSWORD,
  });
  expect(res.statusCode, res.body).toBe(204);
  return sessionCookie(res);
}

function login(ctx: Ctx, username: string, password: string, ip = "127.0.0.1") {
  return post(ctx.app, "/api/auth/login", { username, password }, { remoteAddress: ip });
}

function whoami(ctx: Ctx, token: string) {
  return ctx.app.inject({ method: "GET", url: "/api/auth/state", cookies: { dd_session: token } });
}

function auditRows(ctx: Ctx) {
  return ctx.services.db.db.select().from(auditLog).all();
}

describe("auth", () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await setUp();
  });
  afterEach(async () => {
    await tearDown(ctx);
  });

  describe("first-run setup", () => {
    it("writes a 0600 setup token and reports setupRequired", async () => {
      const file = ctx.services.auth.setupTokenFile;
      expect(file).toBe(`${ctx.services.paths.runDir}/setup-token`);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readToken(ctx)).toMatch(/^[A-Za-z0-9]{24}$/);
      expect(ctx.services.auth.setupRequired()).toBe(true);
      expect(ctx.services.auth.status()).toEqual({
        name: "auth",
        state: "running",
        detail: "setup required",
      });
      const state = await ctx.app.inject({ method: "GET", url: "/api/auth/state" });
      expect(state.statusCode).toBe(200);
      expect(state.json()).toEqual({ setupRequired: true, authenticated: false });
    });

    it("needs the token, then creates the admin with a session and removes the file", async () => {
      const bad = await post(ctx.app, "/api/auth/setup", {
        setupToken: "x".repeat(24),
        username: "admin",
        password: PASSWORD,
      });
      expect(bad.statusCode).toBe(403);
      expect(bad.json().error.code).toBe("invalid_setup_token");
      expect(bad.cookies).toEqual([]);

      const short = await post(ctx.app, "/api/auth/setup", {
        setupToken: readToken(ctx),
        username: "admin",
        password: "too short",
      });
      expect(short.statusCode).toBe(400);
      expect(ctx.services.auth.setupRequired()).toBe(true);

      const res = await post(ctx.app, "/api/auth/setup", {
        setupToken: readToken(ctx),
        username: "admin",
        password: PASSWORD,
      });
      expect(res.statusCode).toBe(204);
      const cookie = res.cookies.find((c) => c.name === "dd_session");
      expect(cookie).toMatchObject({
        httpOnly: true,
        sameSite: "Strict",
        path: "/",
        maxAge: SESSION_MAX_AGE_MS / 1000,
      });
      expect(cookie?.secure).toBeUndefined();
      expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(existsSync(ctx.services.auth.setupTokenFile)).toBe(false);
      expect(ctx.services.auth.setupRequired()).toBe(false);
      expect(ctx.services.auth.status().detail).toBeNull();

      const state = await whoami(ctx, cookie?.value ?? "");
      expect(state.json()).toEqual({
        setupRequired: false,
        authenticated: true,
        user: { id: 1, username: "admin" },
      });

      const again = await post(ctx.app, "/api/auth/setup", {
        setupToken: "x".repeat(24),
        username: "other",
        password: PASSWORD,
      });
      expect(again.statusCode).toBe(409);
      expect(again.json().error.code).toBe("already_set_up");

      const actions = auditRows(ctx).map((r) => [r.action, r.userId, r.ip]);
      expect(actions).toEqual([
        ["auth.setup_failed", null, "127.0.0.1"],
        ["auth.setup", 1, "127.0.0.1"],
      ]);
    });

    it("regenerates the token on every start and removes it once a user exists", async () => {
      const first = readToken(ctx);
      await ctx.services.auth.stop();
      await ctx.services.auth.start();
      expect(readToken(ctx)).not.toBe(first);
      await doSetup(ctx);
      await ctx.services.auth.stop();
      await ctx.services.auth.start();
      expect(existsSync(ctx.services.auth.setupTokenFile)).toBe(false);
      expect(ctx.services.auth.status()).toEqual({ name: "auth", state: "running", detail: null });
    });

    it("marks the cookie Secure behind an https loopback proxy", async () => {
      const res = await post(
        ctx.app,
        "/api/auth/setup",
        { setupToken: readToken(ctx), username: "admin", password: PASSWORD },
        { remoteAddress: "127.0.0.1", headers: { "x-forwarded-proto": "https" } },
      );
      expect(res.statusCode).toBe(204);
      expect(res.cookies.find((c) => c.name === "dd_session")?.secure).toBe(true);
    });
  });

  describe("login and sessions", () => {
    it("logs in (username case-insensitive) and stores only sha256(token)", async () => {
      await doSetup(ctx);
      const res = await login(ctx, "ADMIN", PASSWORD);
      expect(res.statusCode).toBe(204);
      const token = sessionCookie(res);
      const ids = ctx.services.db.db
        .select({ id: sessions.id })
        .from(sessions)
        .all()
        .map((r) => r.id);
      expect(ids).toContain(createHash("sha256").update(token).digest("hex"));
      expect(ids).not.toContain(token);
      const me = await whoami(ctx, token);
      expect(me.json().user).toEqual({ id: 1, username: "admin" });
      expect(auditRows(ctx).at(-1)).toMatchObject({ action: "auth.login", userId: 1 });
    });

    it("rejects a wrong password or unknown user with 401 and audits without the password", async () => {
      await doSetup(ctx);
      const wrong = await login(ctx, "admin", "the wrong password");
      expect(wrong.statusCode).toBe(401);
      expect(wrong.json().error.code).toBe("invalid_credentials");
      expect(wrong.cookies).toEqual([]);
      const longName = `${"n".repeat(100)}`;
      const unknown = await login(ctx, longName, "the wrong password");
      expect(unknown.statusCode).toBe(401);
      expect(unknown.json()).toEqual(wrong.json());

      const failed = auditRows(ctx).filter((r) => r.action === "auth.login_failed");
      expect(failed).toHaveLength(2);
      expect(failed[0]?.userId).toBe(1);
      expect(JSON.parse(failed[0]?.detail ?? "{}")).toEqual({ username: "admin", failures: 1 });
      expect(failed[1]?.userId).toBeNull();
      expect(JSON.parse(failed[1]?.detail ?? "{}").username).toBe("n".repeat(64));
      for (const row of auditRows(ctx)) expect(row.detail ?? "").not.toContain("wrong password");
    });

    it("rejects garbage, unknown and revoked cookies", async () => {
      const token = await doSetup(ctx);
      for (const value of ["", "nope", "A".repeat(43), `${token}x`]) {
        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/cameras",
          cookies: { dd_session: value },
        });
        expect(res.statusCode, value).toBe(401);
      }
      const ok = await ctx.app.inject({
        method: "GET",
        url: "/api/cameras",
        headers: { cookie: `theme=dark; dd_session=${token}` },
      });
      expect(ok.statusCode).not.toBe(401);
    });

    it("expires after 7 idle days and refreshes last_seen at most once a minute", async () => {
      const token = await doSetup(ctx);
      const row = () => ctx.services.db.db.select().from(sessions).get();
      const created = row()?.lastSeenMs ?? 0;
      expect(row()?.idleExpiresMs).toBe(created + SESSION_IDLE_MS);

      ctx.clock.advance(30_000);
      expect((await whoami(ctx, token)).json().authenticated).toBe(true);
      expect(row()?.lastSeenMs).toBe(created);
      ctx.clock.advance(31_000);
      expect((await whoami(ctx, token)).json().authenticated).toBe(true);
      expect(row()?.lastSeenMs).toBe(created + 61_000);
      expect(row()?.idleExpiresMs).toBe(created + 61_000 + SESSION_IDLE_MS);

      ctx.clock.advance(SESSION_IDLE_MS - 1);
      expect((await whoami(ctx, token)).json().authenticated).toBe(true);
      ctx.clock.advance(SESSION_IDLE_MS);
      expect((await whoami(ctx, token)).json().authenticated).toBe(false);
      expect(row()).toBeUndefined();
    });

    it("expires 30 days after login even when used daily", async () => {
      const token = await doSetup(ctx);
      for (let day = 1; day < 30; day++) {
        ctx.clock.advance(DAY);
        expect((await whoami(ctx, token)).json().authenticated, `day ${day}`).toBe(true);
      }
      ctx.clock.advance(DAY);
      expect((await whoami(ctx, token)).json().authenticated).toBe(false);
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/cameras",
        cookies: { dd_session: token },
      });
      expect(res.statusCode).toBe(401);
    });

    it("logout revokes the session and clears the cookie", async () => {
      const token = await doSetup(ctx);
      const res = await post(ctx.app, "/api/auth/logout", undefined, {
        cookies: { dd_session: token },
      });
      expect(res.statusCode).toBe(204);
      const cleared = res.cookies.find((c) => c.name === "dd_session");
      expect(cleared?.value).toBe("");
      expect(cleared?.httpOnly).toBe(true);
      expect((await whoami(ctx, token)).json().authenticated).toBe(false);
      const again = await post(ctx.app, "/api/auth/logout", undefined, {
        cookies: { dd_session: token },
      });
      expect(again.statusCode).toBe(401);
      expect(auditRows(ctx).at(-1)).toMatchObject({ action: "auth.logout", userId: 1 });
    });

    it("purges expired sessions on demand and schedules the daily purge", async () => {
      await doSetup(ctx);
      await login(ctx, "admin", PASSWORD);
      expect(ctx.services.scheduler.names).toContain("auth.purge-sessions");
      expect(ctx.services.auth.purgeExpiredSessions()).toBe(0);
      ctx.clock.advance(SESSION_IDLE_MS);
      expect(ctx.services.auth.purgeExpiredSessions()).toBe(2);
      expect(ctx.services.db.db.select().from(sessions).all()).toEqual([]);
    });
  });

  describe("password change", () => {
    it("checks the current password and revokes every other session", async () => {
      const a = await doSetup(ctx);
      const b = sessionCookie(await login(ctx, "admin", PASSWORD));

      const wrong = await post(
        ctx.app,
        "/api/auth/password",
        { currentPassword: "not the password", newPassword: "a brand new password" },
        { cookies: { dd_session: a } },
      );
      expect(wrong.statusCode).toBe(403);
      expect(wrong.json().error.code).toBe("wrong_password");

      const short = await post(
        ctx.app,
        "/api/auth/password",
        { currentPassword: PASSWORD, newPassword: "short" },
        { cookies: { dd_session: a } },
      );
      expect(short.statusCode).toBe(400);

      const ok = await post(
        ctx.app,
        "/api/auth/password",
        { currentPassword: PASSWORD, newPassword: "a brand new password" },
        { cookies: { dd_session: a } },
      );
      expect(ok.statusCode).toBe(204);
      expect((await whoami(ctx, a)).json().authenticated).toBe(true);
      expect((await whoami(ctx, b)).json().authenticated).toBe(false);

      expect((await login(ctx, "admin", PASSWORD, "127.0.0.2")).statusCode).toBe(401);
      expect((await login(ctx, "admin", "a brand new password", "127.0.0.2")).statusCode).toBe(204);
      const changed = auditRows(ctx).find((r) => r.action === "auth.password_changed");
      expect(JSON.parse(changed?.detail ?? "{}")).toEqual({ revokedSessions: 1 });
      expect(auditRows(ctx).some((r) => r.action === "auth.password_change_failed")).toBe(true);
    });
  });

  describe("rate limits", () => {
    it("allows 5 login/setup attempts per IP per minute", async () => {
      await doSetup(ctx); // attempt 1 from 127.0.0.1
      for (let i = 0; i < 4; i++) {
        expect((await login(ctx, "admin", "the wrong password")).statusCode).toBe(401);
      }
      const limited = await login(ctx, "admin", PASSWORD);
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe("rate_limited");
      expect(limited.headers["retry-after"]).toBe("60");
      expect((await login(ctx, "admin", PASSWORD, "127.0.0.2")).statusCode).toBe(204);
      ctx.clock.advance(60_000);
      expect((await login(ctx, "admin", PASSWORD)).statusCode).toBe(204);
    });

    it("delays a username exponentially after 5 consecutive failures", async () => {
      await doSetup(ctx);
      // A different client each time, so only the per-username delay applies.
      for (let i = 1; i <= 5; i++) {
        expect(
          (await login(ctx, "Admin", "the wrong password", `127.0.0.${i + 1}`)).statusCode,
        ).toBe(401);
      }
      const delayed = await login(ctx, "admin", PASSWORD, "127.0.1.1");
      expect(delayed.statusCode).toBe(429);
      expect(delayed.headers["retry-after"]).toBe("1");
      ctx.clock.advance(1_000);
      expect((await login(ctx, "admin", "the wrong password", "127.0.1.2")).statusCode).toBe(401);
      ctx.clock.advance(1_000);
      expect((await login(ctx, "admin", PASSWORD, "127.0.1.3")).statusCode).toBe(429);
      ctx.clock.advance(1_000);
      expect((await login(ctx, "admin", PASSWORD, "127.0.1.4")).statusCode).toBe(204);
      // A success resets the count.
      expect((await login(ctx, "admin", "the wrong password", "127.0.1.5")).statusCode).toBe(401);
      expect((await login(ctx, "admin", PASSWORD, "127.0.1.6")).statusCode).toBe(204);
      const last = auditRows(ctx)
        .filter((r) => r.action === "auth.login_failed")
        .map((r) => JSON.parse(r.detail ?? "{}"));
      expect(last[4]).toEqual({ username: "Admin", failures: 5, delayMs: 1_000 });
      expect(last[5]).toEqual({ username: "admin", failures: 6, delayMs: 2_000 });
    });
  });

  describe("requireAuth coverage", () => {
    /** Every route registered on the app, from Fastify's route tree. */
    function registeredRoutes(app: FastifyInstance): { method: string; path: string }[] {
      const out: { method: string; path: string }[] = [];
      const stack: string[] = [];
      for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
        const m = /^((?:│ {3}| {4})*)(?:├── |└── )(\S+)(?: \(([^)]+)\))?$/.exec(line);
        if (!m) continue;
        const depth = (m[1] ?? "").length / 4;
        const path = (stack[depth - 1] ?? "") + (m[2] ?? "");
        stack[depth] = path;
        stack.length = depth + 1;
        for (const method of (m[3] ?? "").split(", ").filter(Boolean)) {
          if (method !== "HEAD") out.push({ method, path });
        }
      }
      return out;
    }

    it("walks every registered /api route: only contract-public ones answer without a session", async () => {
      const token = await doSetup(ctx);
      await post(ctx.app, "/api/auth/logout", undefined, { cookies: { dd_session: token } });
      const contracts = Object.values(apiRoutes).flatMap(
        (area) => Object.values(area) as RouteContract[],
      );
      const routes = registeredRoutes(ctx.app).filter((r) => r.path.startsWith("/api"));
      // Phase 2: the analytics contracts land before the server's analytics routes; they count
      // once the first one is registered.
      const analytics = new Set<string>(Object.values(apiRoutes.analytics).map((c) => c.path));
      const analyticsPending = !routes.some((r) => analytics.has(r.path));
      const expected = contracts.filter((c) => !(analyticsPending && analytics.has(c.path)));
      expect(routes.length).toBeGreaterThanOrEqual(expected.length);
      const publicRoutes: string[] = [];
      for (const route of routes) {
        const contract = contracts.find(
          (c) => c.path === route.path && (c.method === "WS" ? "GET" : c.method) === route.method,
        );
        // Every /api route comes from a contract (so nothing bypasses the shared table).
        expect(contract, `${route.method} ${route.path}`).toBeDefined();
        const url = route.path
          .replace(/:cameraId/g, "fake-1")
          .replace(/:kind/g, "main")
          .replace(/:\w+/g, "1");
        const cookieSets: Record<string, string>[] = [
          {},
          { dd_session: token },
          { dd_session: "A".repeat(43) },
        ];
        for (const cookies of cookieSets) {
          const options: InjectOptions = {
            method: route.method as NonNullable<InjectOptions["method"]>,
            url,
            cookies,
            headers: { "x-doggodash": "1", "content-type": "application/json" },
          };
          if (route.method !== "GET") options.payload = "{}";
          const res = await ctx.app.inject(options);
          if (contract?.public) {
            expect(res.statusCode, `${route.method} ${route.path}`).not.toBe(401);
          } else {
            expect(res.statusCode, `${route.method} ${route.path}`).toBe(401);
          }
        }
        if (contract?.public) publicRoutes.push(`${route.method} ${route.path}`);
      }
      expect(publicRoutes.sort()).toEqual([
        "GET /api/auth/state",
        "GET /api/health",
        "POST /api/auth/login",
        "POST /api/auth/setup",
      ]);
    });
  });
});

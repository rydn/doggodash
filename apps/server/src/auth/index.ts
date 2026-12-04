// Auth (T6): single admin, first-run setup token, argon2id, cookie sessions, login limits, audit.
import { auditLog, users } from "@doggodash/db";
import {
  type AuthUser,
  authRoutes,
  type ChangePasswordRequest,
  type LoginRequest,
  type SetupRequest,
} from "@doggodash/shared";
import { count, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentState, Core, Services } from "../services.js";
import { FailureDelay, type LimitCheck, WindowLimiter } from "./limits.js";
import { burnVerify, hashPassword, verifyPassword } from "./password.js";
import {
  clearSessionCookie,
  createSession,
  deleteOtherSessions,
  deleteSession,
  lookupSession,
  purgeExpiredSessions,
  readSessionToken,
  setSessionCookie,
} from "./sessions.js";
import {
  generateSetupToken,
  removeSetupToken,
  setupTokenMatches,
  setupTokenPath,
  writeSetupToken,
} from "./setup-token.js";

export type { AuthUser };

export type AuthDeps = Core;

/** Login, setup and password-change attempts per client IP per minute. */
export const AUTH_ATTEMPTS_PER_MINUTE = 5;
/** Submitted login names are truncated to this in audit rows (the password is never logged). */
export const AUDIT_USERNAME_MAX = 64;
/** Local time of the daily purge of expired sessions. */
export const SESSION_PURGE_AT = { hour: 3, minute: 20 } as const;

/** Who is asking, for rate limits, sessions and audit rows. */
export interface AuthContext {
  ip: string | null;
  userAgent: string | null;
}

/** 429 with a Retry-After (seconds) the routes put on the reply. */
export class RateLimitedError extends HttpError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, message = "too many attempts, try again later") {
    super(429, "rate_limited", message);
    this.retryAfterMs = retryAfterMs;
  }
}

export interface AuthService extends Component {
  /**
   * The user of a valid session cookie (dd_session), or null. Called by the HTTP layer's
   * requireAuth hook for every non-public /api request, WebSocket upgrades included; it also
   * refreshes last_seen (at most once a minute).
   */
  authenticate(request: FastifyRequest): Promise<AuthUser | null>;
  /** True while the users table is empty (first-run setup with the setup token). */
  setupRequired(): boolean;
  /** Where the setup token is written (<data>/run/setup-token, 0600) while setup is required. */
  readonly setupTokenFile: string;
  /** First-run setup: create the admin and a session. Returns the session token. */
  setup(input: SetupRequest, ctx: AuthContext): Promise<string>;
  /** Returns the new session token; 401 for a wrong name or password, 429 when limited. */
  login(input: LoginRequest, ctx: AuthContext): Promise<string>;
  /** Revoke the session of `token` (if any). */
  logout(user: AuthUser | null, token: string | null, ctx: AuthContext): void;
  /** Change the password and revoke every other session of the user (keeps `currentToken`'s). */
  changePassword(
    user: AuthUser,
    currentToken: string | null,
    input: ChangePasswordRequest,
    ctx: AuthContext,
  ): Promise<void>;
  /** Delete expired sessions now (also runs daily); returns how many. */
  purgeExpiredSessions(): number;
}

export function createAuth(deps: AuthDeps): AuthService {
  const { db, clock } = deps;
  const log = deps.log.child({ area: "auth" });
  const tokenFile = setupTokenPath(deps.paths.runDir);
  const attempts = new WindowLimiter(AUTH_ATTEMPTS_PER_MINUTE, 60_000, clock);
  const failures = new FailureDelay(clock);

  let state: ComponentState = "stopped";
  let detail: string | null = null;
  let hasUsers = false;
  let setupToken: string | null = null;
  let purgeTask: ScheduledTask | null = null;

  function setupRequired(): boolean {
    if (!hasUsers) {
      hasUsers = (db.db.select({ n: count() }).from(users).get()?.n ?? 0) > 0;
    }
    return !hasUsers;
  }

  function audit(
    userId: number | null,
    action: string,
    data: Record<string, unknown> | null,
    ctx: AuthContext,
  ): void {
    db.db
      .insert(auditLog)
      .values({
        tsMs: clock.now(),
        actor: "user",
        userId,
        action,
        cameraId: null,
        detail: data === null ? null : deps.secrets.redact(JSON.stringify(data)),
        ip: ctx.ip,
      })
      .run();
  }

  function enforce(check: LimitCheck, message?: string): void {
    if (!check.ok) throw new RateLimitedError(check.retryAfterMs, message);
  }

  function limitClient(ctx: AuthContext): void {
    enforce(attempts.consume(ctx.ip ?? "unknown"));
  }

  function purge(): number {
    const n = purgeExpiredSessions(db.db, clock.now());
    if (n > 0) log.info({ purged: n }, "expired sessions purged");
    return n;
  }

  return {
    name: "auth",
    setupTokenFile: tokenFile,

    async start() {
      state = "running";
      detail = null;
      try {
        purge();
      } catch (err) {
        log.error({ err }, "session purge failed");
      }
      purgeTask ??= deps.scheduler.dailyAt("auth.purge-sessions", SESSION_PURGE_AT, purge);
      try {
        if (setupRequired()) {
          setupToken = generateSetupToken();
          writeSetupToken(tokenFile, setupToken);
          detail = "setup required";
          log.info({ path: tokenFile }, `setup token written to ${tokenFile}`);
        } else {
          removeSetupToken(tokenFile);
        }
      } catch (err) {
        state = "degraded";
        detail = "setup token could not be written";
        log.error({ err, path: tokenFile }, "setup token could not be written");
      }
    },

    async stop() {
      purgeTask?.cancel();
      purgeTask = null;
      state = "stopped";
    },

    status: () => ({ name: "auth", state, detail }),

    async authenticate(request) {
      const token = readSessionToken(request);
      if (token === null) return null;
      return lookupSession(db.db, token, clock.now());
    },

    setupRequired,

    async setup(input, ctx) {
      limitClient(ctx);
      if (!setupRequired()) throw new HttpError(409, "already_set_up", "setup is already done");
      if (setupToken === null || !setupTokenMatches(setupToken, input.setupToken)) {
        audit(null, "auth.setup_failed", null, ctx);
        throw new HttpError(403, "invalid_setup_token", "invalid setup token");
      }
      const passwordHash = await hashPassword(input.password);
      const now = clock.now();
      // Synchronous from here on: no other request can run between the check and the insert.
      const created = db.sqlite.transaction(() => {
        if ((db.db.select({ n: count() }).from(users).get()?.n ?? 0) > 0) return null;
        const user = db.db
          .insert(users)
          .values({
            username: input.username,
            passwordHash,
            createdMs: now,
            updatedMs: now,
            passwordChangedMs: now,
          })
          .returning({ id: users.id })
          .get();
        const token = createSession(db.db, {
          userId: user.id,
          nowMs: now,
          ip: ctx.ip,
          userAgent: ctx.userAgent,
        });
        audit(user.id, "auth.setup", { username: input.username }, ctx);
        return token;
      })();
      if (created === null) throw new HttpError(409, "already_set_up", "setup is already done");
      hasUsers = true;
      setupToken = null;
      if (detail === "setup required") detail = null;
      try {
        removeSetupToken(tokenFile);
      } catch (err) {
        log.warn({ err, path: tokenFile }, "setup token file could not be removed");
      }
      log.info("admin user created");
      return created;
    },

    async login(input, ctx) {
      limitClient(ctx);
      const key = input.username.toLowerCase();
      enforce(failures.check(key), "too many failed logins, try again later");
      const user = db.db.select().from(users).where(eq(users.username, input.username)).get();
      const ok = user
        ? await verifyPassword(user.passwordHash, input.password)
        : await burnVerify(input.password);
      if (!user || !ok) {
        const delayMs = failures.fail(key);
        audit(
          user?.id ?? null,
          "auth.login_failed",
          {
            username: input.username.slice(0, AUDIT_USERNAME_MAX),
            failures: failures.failures(key),
            ...(delayMs > 0 ? { delayMs } : {}),
          },
          ctx,
        );
        throw new HttpError(401, "invalid_credentials", "wrong username or password");
      }
      failures.reset(key);
      const token = createSession(db.db, {
        userId: user.id,
        nowMs: clock.now(),
        ip: ctx.ip,
        userAgent: ctx.userAgent,
      });
      audit(user.id, "auth.login", null, ctx);
      return token;
    },

    logout(user, token, ctx) {
      if (token !== null) deleteSession(db.db, token);
      audit(user?.id ?? null, "auth.logout", null, ctx);
    },

    async changePassword(user, currentToken, input, ctx) {
      limitClient(ctx);
      const key = `#password:${user.id}`;
      enforce(failures.check(key), "too many failed attempts, try again later");
      const row = db.db.select().from(users).where(eq(users.id, user.id)).get();
      if (!row) throw new HttpError(401, "unauthorized", "authentication required");
      if (!(await verifyPassword(row.passwordHash, input.currentPassword))) {
        failures.fail(key);
        audit(user.id, "auth.password_change_failed", null, ctx);
        throw new HttpError(403, "wrong_password", "current password is wrong");
      }
      failures.reset(key);
      const passwordHash = await hashPassword(input.newPassword);
      const now = clock.now();
      const revoked = db.sqlite.transaction(() => {
        db.db
          .update(users)
          .set({ passwordHash, updatedMs: now, passwordChangedMs: now })
          .where(eq(users.id, user.id))
          .run();
        const n = deleteOtherSessions(db.db, user.id, currentToken);
        audit(user.id, "auth.password_changed", { revokedSessions: n }, ctx);
        return n;
      })();
      log.info({ revokedSessions: revoked }, "password changed");
    },

    purgeExpiredSessions: purge,
  };
}

function authContext(request: FastifyRequest): AuthContext {
  const ua = request.headers["user-agent"];
  return { ip: request.ip || null, userAgent: typeof ua === "string" ? ua : null };
}

/** Run `fn`; a RateLimitedError also sets Retry-After (whole seconds, at least 1). */
async function withRetryAfter<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof RateLimitedError) {
      reply.header("retry-after", String(Math.max(1, Math.ceil(err.retryAfterMs / 1000))));
    }
    throw err;
  }
}

/** authRoutes: state, setup, login, logout, changePassword. */
export function registerAuthRoutes(app: FastifyInstance, services: Services): void {
  const { auth } = services;

  // Public: the auth hook does not run here, so look the session up directly.
  registerRoute(app, authRoutes.state, async (request) => {
    const user = request.user ?? (await auth.authenticate(request));
    const setupRequired = auth.setupRequired();
    return user
      ? { setupRequired, authenticated: true, user }
      : { setupRequired, authenticated: false };
  });

  registerRoute(app, authRoutes.setup, async (request, reply) => {
    const token = await withRetryAfter(reply, () => auth.setup(request.body, authContext(request)));
    setSessionCookie(reply, request, token);
    return undefined;
  });

  registerRoute(app, authRoutes.login, async (request, reply) => {
    const token = await withRetryAfter(reply, () => auth.login(request.body, authContext(request)));
    setSessionCookie(reply, request, token);
    return undefined;
  });

  registerRoute(app, authRoutes.logout, async (request, reply) => {
    auth.logout(request.user, readSessionToken(request), authContext(request));
    clearSessionCookie(reply, request);
    return undefined;
  });

  registerRoute(app, authRoutes.changePassword, async (request, reply) => {
    const user = request.user;
    if (!user) throw new HttpError(401, "unauthorized", "authentication required");
    await withRetryAfter(reply, () =>
      auth.changePassword(user, readSessionToken(request), request.body, authContext(request)),
    );
    return undefined;
  });
}

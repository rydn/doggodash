import { createHash, randomBytes } from "node:crypto";
import { type Db, sessions, users } from "@doggodash/db";
import { SESSION_COOKIE } from "@doggodash/shared";
import { and, eq, lte, ne, or } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";

/** Absolute session lifetime. */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** A session unused for this long expires. */
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60_000;
/** last_seen_ms (and the idle expiry) are written at most this often per session. */
export const SESSION_TOUCH_MS = 60_000;

/** 32 random bytes, base64url: 43 characters. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The database key of a session: sha256(token) hex. The token itself is never stored. */
export function sessionId(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The session token from the dd_session cookie, or null when absent or malformed. Parses the
 * Cookie header itself as well: the auth hook runs before @fastify/cookie's own onRequest hook.
 */
export function readSessionToken(request: FastifyRequest): string | null {
  let value: string | undefined = request.cookies?.[SESSION_COOKIE];
  if (value === undefined) {
    const header = request.headers.cookie;
    if (typeof header !== "string") return null;
    for (const part of header.split(";")) {
      const eqAt = part.indexOf("=");
      if (eqAt < 0) continue;
      if (part.slice(0, eqAt).trim() === SESSION_COOKIE) {
        value = part.slice(eqAt + 1).trim();
        break;
      }
    }
  }
  return value !== undefined && TOKEN_PATTERN.test(value) ? value : null;
}

/** Secure only when the request came over https (directly, or via a trusted loopback proxy). */
function cookieOptions(request: FastifyRequest) {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    path: "/",
    secure: request.protocol === "https",
  };
}

export function setSessionCookie(reply: FastifyReply, request: FastifyRequest, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    ...cookieOptions(request),
    maxAge: Math.floor(SESSION_MAX_AGE_MS / 1000),
  });
}

export function clearSessionCookie(reply: FastifyReply, request: FastifyRequest) {
  reply.clearCookie(SESSION_COOKIE, cookieOptions(request));
}

export interface SessionUser {
  id: number;
  username: string;
}

export interface NewSession {
  userId: number;
  nowMs: number;
  ip: string | null;
  userAgent: string | null;
}

/** Store a new session; returns its token (for the cookie). */
export function createSession(db: Db, input: NewSession): string {
  const token = newSessionToken();
  db.insert(sessions)
    .values({
      id: sessionId(token),
      userId: input.userId,
      createdMs: input.nowMs,
      lastSeenMs: input.nowMs,
      expiresMs: input.nowMs + SESSION_MAX_AGE_MS,
      idleExpiresMs: input.nowMs + SESSION_IDLE_MS,
      userAgent: input.userAgent?.slice(0, 256) ?? null,
      ip: input.ip,
    })
    .run();
  return token;
}

/**
 * The user of a live session, or null. An expired session (absolute or idle) is deleted. Use
 * refreshes last_seen_ms and the idle expiry, at most once per SESSION_TOUCH_MS.
 */
export function lookupSession(db: Db, token: string, nowMs: number): SessionUser | null {
  const id = sessionId(token);
  const row = db
    .select({
      userId: sessions.userId,
      lastSeenMs: sessions.lastSeenMs,
      expiresMs: sessions.expiresMs,
      idleExpiresMs: sessions.idleExpiresMs,
      username: users.username,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.id, id))
    .get();
  if (!row) return null;
  if (nowMs >= row.expiresMs || nowMs >= row.idleExpiresMs) {
    db.delete(sessions).where(eq(sessions.id, id)).run();
    return null;
  }
  if (nowMs - row.lastSeenMs >= SESSION_TOUCH_MS) {
    db.update(sessions)
      .set({
        lastSeenMs: nowMs,
        idleExpiresMs: Math.min(nowMs + SESSION_IDLE_MS, row.expiresMs),
      })
      .where(eq(sessions.id, id))
      .run();
  }
  return { id: row.userId, username: row.username };
}

export function deleteSession(db: Db, token: string): void {
  db.delete(sessions)
    .where(eq(sessions.id, sessionId(token)))
    .run();
}

/** Revoke every session of the user except `keepToken`'s (all of them when null). */
export function deleteOtherSessions(db: Db, userId: number, keepToken: string | null): number {
  const where =
    keepToken === null
      ? eq(sessions.userId, userId)
      : and(eq(sessions.userId, userId), ne(sessions.id, sessionId(keepToken)));
  return db.delete(sessions).where(where).run().changes;
}

/** Delete expired sessions (absolute or idle); returns how many. */
export function purgeExpiredSessions(db: Db, nowMs: number): number {
  return db
    .delete(sessions)
    .where(or(lte(sessions.expiresMs, nowMs), lte(sessions.idleExpiresMs, nowMs)))
    .run().changes;
}

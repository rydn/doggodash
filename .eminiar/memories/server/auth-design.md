---
name: server/auth-design
kind: decision
tags: []
related: [file:apps/server/src/auth/index.ts, file:apps/server/src/auth/sessions.ts, file:apps/server/src/auth/limits.ts, file:apps/server/src/auth/password.ts, file:apps/server/src/auth/setup-token.ts]
created: 2026-12-03T22:22:49.331Z
updated: 2026-12-03T22:22:49.331Z
---

Auth (apps/server/src/auth, phase 1 T6, 2026-12-04): a single admin. Passwords use argon2id via @node-rs/argon2 (m=19456, t=2, p=1). Algorithm is an ambient const enum, so the code passes `2 as Algorithm`. On start, when the users table is empty, a 24-char [A-Za-z0-9] setup token is generated on every start and written to <data>/run/setup-token (0600, tmp+rename). The log gives the path, never the token. The file is removed after setup, or at start once a user exists. Sessions: a 32-byte base64url cookie dd_session (HttpOnly, SameSite=Strict, Path=/, Secure when request.protocol is https). The DB stores sha256 hex only. Sessions expire after 30 days absolute or 7 days idle. last_seen and idle_expires are written at most once a minute. A daily 03:20 purge runs (scheduler task auth.purge-sessions). A password change revokes all other sessions. Limits are in memory and live in the auth service rather than in @fastify/rate-limit, because registerRoute cannot pass per-route config: 5 setup/login/password attempts per IP per minute, plus a per-username exponential delay (1 s, 2 s, 4 s ... capped at 15 min) after 5 consecutive failures, reset on success. 429 responses carry Retry-After. An unknown username still runs an argon2 verify (no timing probe). Audit actions: auth.setup, auth.setup_failed, auth.login, auth.login_failed (name truncated to 64, never the password), auth.logout, auth.password_changed, auth.password_change_failed. The requireAuth hook runs before @fastify/cookie parses cookies, so readSessionToken parses the Cookie header itself. createAuth returns a plain object rather than a class instance, so tests can spread it.

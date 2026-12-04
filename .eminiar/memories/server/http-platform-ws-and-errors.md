---
name: server/http-platform-ws-and-errors
kind: decision
tags: []
related: [file:apps/server/src/http/server.ts, file:apps/server/src/http/errors.ts, file:apps/server/src/retention/pass.ts, file:apps/server/test/http/http.test.ts]
created: 2026-12-03T22:50:15.747Z
updated: 2026-12-03T22:50:15.747Z
---

HTTP platform (apps/server/src/http/server.ts, 2026-12-04): @fastify/websocket is registered BEFORE the central onRequest hooks (allowlist, WS upgrade limit, Origin/X-DoggoDash, requireAuth). Its onRequest marks upgrade requests and its onResponse destroys the socket of an upgrade a later hook refused; registered after the hooks, refused upgrades kept their socket open and app.close() hung (bug #11; regression test in test/http/http.test.ts "WebSocket upgrades over a real listener"). WS upgrades are limited to 30 per client IP per minute (createUpgradeLimiter, fixed windows, HttpOptions.wsUpgradesPerMinute), counted before the Origin and auth checks, answered 429 rate_limited. errorHandler (http/errors.ts): an HttpError keeps its status and code even for 5xx (502 camera_error / notify_failed are not masked as "internal"); 4xx errors carrying `headers` (e.g. Content-Range on a 416 from @fastify/static) keep them. Retention's segmentFilePath refuses anything under <recordings>/_quarantine. The live and recorder RUN_INT tests use separate fake-camera ports (live 18854/18855/12284/12285/12320, recorder 18754/18755/12184/12185/12220) so they can run in the same vitest pass.

---
name: server/http-api-scope-from-matched-route
kind: decision
tags: []
related: [file:apps/server/src/http/csrf.ts, file:apps/server/src/http/server.ts, file:apps/server/test/http/path-bypass.test.ts]
created: 2026-12-03T23:51:39.432Z
updated: 2026-12-03T23:51:39.432Z
---

HTTP auth/CSRF/Origin classification (task #44, 2026-12-04): never decide "is this /api?" from the raw request.url. find-my-way percent-decodes the path before routing, so /%61pi/cameras reached /api/cameras with no session/X-DoggoDash/Origin. apps/server/src/http/csrf.ts apiScope(request) returns {api, routed}: api = matched route (routeOptions.url) starts with /api OR normalizePath(url) does (decode until stable, backslash->slash, lowercase, collapse //, resolve ./.., regex /^\/api(?:[/;?#]|$)/i); routed = matched an /api route AND isCanonicalPath(raw url) (no %, \, ;, #, empty or dot segments). Public contract routes are public only when routed. The auth hook answers 404 to an authenticated api request that is not routed (non-canonical spelling, unknown path, or the static wildcard). Consequence: any percent-escape in an /api path is refused (401 without session, 404 with), before zod validation; the web app never sends escapes in paths. Regression tests: apps/server/test/http/path-bypass.test.ts (inject + real listener for raw //, /./, /../ spellings and WS live/talk).

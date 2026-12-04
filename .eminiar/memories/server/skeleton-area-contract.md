---
name: server/skeleton-area-contract
kind: decision
tags: []
related: [file:apps/server/src/services.ts, file:apps/server/src/http/server.ts, file:apps/server/src/http/routes.ts, file:apps/server/src/main.ts, file:apps/server/src/app.ts, file:apps/server/src/secrets.ts, file:apps/server/src/supervisor/supervisor.ts]
created: 2026-12-03T22:15:03.109Z
updated: 2026-12-03T22:15:03.109Z
---

apps/server skeleton (phase 1 T5, 2026-12-03). Each area lives in src/<area>/index.ts and exports createX(deps) plus registerXRoutes(app, services). Deps are Core (config, cameras, paths, db, log, secrets, events, scheduler, settings, clock) plus the other area services it needs; createAreas in src/services.ts builds them in dependency order. START_ORDER and STOP_ORDER are in services.ts: shutdown closes HTTP, then the scheduler, then the areas (recorder before go2rtc), then the DB, within 25 s because launchd's ExitTimeOut is 30 s. requireAuth is central: an onRequest hook in src/http/server.ts calls services.auth.authenticate unless the route's shared contract is public, and unknown /api paths are denied by default. Routes are always registered from the @doggodash/shared contracts with registerRoute/registerWsRoute (src/http/routes.ts). Production runs `node dist/main.js`, which works because main.ts registers a node:module resolve hook mapping ".js" to ".ts" for the workspace TS-source packages. Secrets shorter than 6 chars are not literal-masked (dev/dev would shred logs); they are still masked as URL userinfo.

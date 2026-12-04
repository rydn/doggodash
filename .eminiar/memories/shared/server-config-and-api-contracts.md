---
name: shared/server-config-and-api-contracts
kind: decision
tags: [config, api, contracts, phase1]
related: [file:packages/shared/src/server-config.ts, file:packages/shared/src/api/index.ts, file:packages/shared/src/api/common.ts, file:packages/shared/test/api.test.ts, file:packages/shared/test/server-config.test.ts, file:config/server.example.yaml, file:config/server.dev.yaml, file:config/cameras.dev.yaml]
created: 2026-12-03T21:57:50.808Z
updated: 2026-12-03T21:57:50.808Z
---

Phase 1 shared contracts (2026-12-03, packages/shared). Server config: config/server.local.yaml (gitignored; template config/server.example.yaml, dev config/server.dev.yaml + config/cameras.dev.yaml for the fake cameras), loaded by loadServerConfig() (arg > $DOGGODASH_SERVER_CONFIG > default), strict zod schema in src/server-config.ts with snake_case keys. Paths come back absolute (~ expanded, relative to the config file); a bare executable name stays bare (PATH lookup). go2rtc.webrtc_listen (default ":8555", the user's WebRTC decision) replaces design-1's webrtc_port; go2rtc.binary defaults to <data_dir>/bin/go2rtc; recordings.dir is required and must be inside recordings.require_mount when set; webrtc_candidates rejects "stun:" (would query public STUN); config errors never echo values. serverDataPaths() fixes the data_dir layout (db/doggodash.sqlite, backups, run, exports, bin; logs live in ~/Library/Logs/DoggoDash). API contracts live in src/api/<area>.ts as zod schemas plus per-area route tables (apiRoutes) that the server registers from and the web client calls through, with :cameraId as the camera path param everywhere. src/api is browser safe (zod only, enforced by a test); the web app should import "@doggodash/shared/api" (subpath export requested from T0). Every exported API schema must have a round-trip fixture in packages/shared/test/api.test.ts (a coverage test fails otherwise).

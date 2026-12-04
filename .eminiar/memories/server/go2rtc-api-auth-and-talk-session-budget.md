---
name: server/go2rtc-api-auth-and-talk-session-budget
kind: decision
tags: []
related: [file:apps/server/src/go2rtc/config.ts, file:apps/server/src/go2rtc/index.ts, file:apps/server/src/live/index.ts, file:apps/server/src/live/proxy.ts, file:apps/server/src/talkback/index.ts, file:apps/server/src/health/index.ts]
created: 2026-12-03T23:54:37.304Z
updated: 2026-12-03T23:54:37.304Z
---

(2026-12-04, swarm tasks #45/#46) go2rtc 1.10.0 does not check Host and, with only api.username/password, still lets loopback clients in. So the generated go2rtc.yaml sets api {listen 127.0.0.1, username "${DOGGODASH_API_USER}", password "${DOGGODASH_API_PASS}", local_auth: true, allow_paths [/api, /api/streams, /api/frame.jpeg, /api/ws]}. The login is random per server start (go2rtc/config.ts randomApiAuth, created in createGo2rtc), passed only via the child env, registered with Secrets. Every Node caller sends Go2rtcService.apiHeaders() (probe, health /api/streams, live snapshot, live/talk WS upgrade via proxyWebSocket `headers`). Verified against the real binary: no auth / foreign Host -> 401, /api/config -> 404 even with auth. Talk session budget (camera allows 2 sessions): while a talk session is open, sub viewers get 409 camera_busy (or close 4001 when racing), snapshots serve the cached frame or 409 (never fetch go2rtc); talk is refused (409 camera_busy) while the recorder is degraded/on sub; main viewers are refused during talk if the recorder is on sub. See liveBusyReason in live/index.ts.

---
name: server/go2rtc-live-talkback-impl
kind: decision
tags: []
related: [file:apps/server/src/go2rtc/index.ts, file:apps/server/src/go2rtc/config.ts, file:apps/server/src/live/index.ts, file:apps/server/src/live/proxy.ts, file:apps/server/src/live/ws-route.ts, file:apps/server/src/talkback/index.ts]
created: 2026-12-03T22:25:22.716Z
updated: 2026-12-03T22:25:22.716Z
---

T7 (2026-12-04) go2rtc/live/talkback implementation in apps/server. go2rtc/config.ts generateGo2rtcConfig(cameras, config) -> {yaml, env}: all strings double-quoted (":8555" plain would be fragile YAML), api/rtsp on 127.0.0.1, webrtc.listen = go2rtc.webrtc_listen (default ":8555"), candidates from config, ice_servers [], srtp/rtmp listen "", ffmpeg.bin, log text. Stream URLs reference ${DD_<ID>_USER}/${DD_<ID>_PASS}/${DD_<ID>_TAPO} (id uppercased, non-alnum -> _), values URL-encoded in the child env only; verified against go2rtc 1.10.0: it expands env refs in the raw config, and the fake camera's Digest auth accepts them (live.int.test). go2rtc's /api/streams masks userinfo as rtsp://***@. Service: config written 0600 atomically to <run>/go2rtc.yaml, ProcessSupervisor with pidfile + GET /api watchdog (10 s, 3 failures), readiness wait 15 s, `go2rtc -version` parsed (format "go2rtc version 1.10.0 (sha) darwin/arm64"), mismatch -> state degraded. Missing binary -> state error, start() never throws. enabledCameras(core) = yaml cameras minus rows with enabled=0 or archived; reload() regenerates and restarts. Live/talk WS routes are registered with registerGuardedWsRoute (live/ws-route.ts): a preHandler refuses before upgrade (404 unknown/disabled camera, 409 talk busy, 400 for ?src= or ?dst=). Central onRequest refusals (401/403) of WS upgrades leak the socket because @fastify/websocket is registered after those hooks (reported to T5 as requests #11).

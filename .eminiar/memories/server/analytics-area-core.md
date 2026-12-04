---
name: server/analytics-area-core
kind: decision
tags: [analytics, phase2, supervisor, protocol, talkback]
related: [file:apps/server/src/analytics/index.ts, file:apps/server/src/analytics/client.ts, file:apps/server/src/analytics/ingest.ts, file:apps/server/src/analytics/coverage.ts, file:apps/server/src/analytics/daemon-config.ts, file:apps/server/src/services.ts, file:apps/server/src/http/server.ts, file:apps/server/test/analytics/fake-daemon.ts]
created: 2026-12-04T02:07:11.420Z
updated: 2026-12-04T02:07:11.420Z
---

Node analytics area (apps/server/src/analytics, phase 2 P9, swarm run 20261204-137eb2 task #68, 2026-12-04).

Supervision:
- dd-daemon runs under ProcessSupervisor with pidfile <run>/dd-daemon.pid, backoff 2 s -> 60 s, SIGKILL after 8 s.
- Watchdog: GET http://127.0.0.1:<port>/v1/health with `Authorization: Bearer <token>` every 10 s; 3 misses -> restart.
- The token (32 random bytes, base64url) is created per server start. It reaches the child only through env DD_DAEMON_TOKEN and is registered with Secrets only when the daemon is launched. Registering it earlier would break app.test's count of 3 secrets.
- argv is `--config <run>/dd-daemon.json`.
- That config file is written 0600 via temp file + rename and holds no secrets: {version, protocolVersion, listen, model, ep, hwaccel, ffmpeg, logLevel, coremlCacheDir, spoolDir, runtime: ConfigUpdate}.
- A missing binary (path, or bare name looked up in PATH) or model file leaves the area degraded. The files are checked again on every 10 s tick, and the area launches as soon as both exist; start() never throws.

Close-out of a previous boot's tracks (the design said "after the replay"):
- Envelopes carry no bootId, so a replayed track.start of an older boot is stored under the boot of the connection that delivered it.
- Tracks are therefore closed (end = last_seen_ms, reason daemon_restart) when open AND (boot_id != current OR start_ms < the time Node last spawned the daemon).
- This runs on every live message (health/paused, which come after the replay) and every 60 s.
- A later real track.end replaces daemon_restart without a second SSE event.

Poses:
- PTZ logs its startup pose without firing onPoseChange. The tick therefore reconciles each camera that is not moving with its latest settled pose-log row (startup/move_end) and sends a pose message when they differ.
- Test fakes of PtzService must log pose rows before announcing a change, as CameraPtz does.

Config messages:
- A `config` message (rev+1) is sent only when settings, zones or cameras change. Poses and pauses have their own messages but always rewrite the file.
- After every hello the full config is sent.

Talk-back pause:
- pauseForTalk(cameraId) waits for `paused`, capped at 2 s. It resolves at once when the daemon is not connected and never rejects.
- resume(cameraId) is idempotent.
- services.ts hands `analytics` to createTalkback through a variable, so TalkbackDeps can add the field without excess-property errors.

Routes:
- The analytics routes are not registered by P9.
- http/server.ts calls registerAnalyticsRoutes from analytics/index.ts, which is an empty placeholder until P10's routes.ts (all 11 contracts at once, as the auth/http coverage tests require).

Tests: apps/server/test/analytics/fake-daemon.ts is a P5-protocol fake daemon with a spawn seam.

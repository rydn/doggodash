---
name: server/main-stream-gate
kind: decision
tags: [phase2b, analytics, config, gating]
related: [file:apps/server/src/analytics/daemon-config.ts, file:apps/server/src/analytics/index.ts, file:apps/server/src/services.ts, file:packages/shared/src/server-config.ts, file:packages/shared/src/api/analytics.ts, file:config/server.example.yaml]
created: 2026-12-04T04:44:00.796Z
updated: 2026-12-04T04:44:00.796Z
---

Node side of Phase 2b small-dog detection (swarm run 20261204-f70dd2, task #91 T6, 2026-12-04).

Main stream gate:
- MainStreamGate (apps/server/src/analytics/daemon-config.ts) sets CameraConfig.mainInputUrl = go2rtc.rtspUrl(cam,"main") + "?video" (MAIN_INPUT_QUERY).
- It is set only after Node has seen the recorder state "recording" with stream "main" for MAIN_GATE_HOLD_MS (30 s). Any other state (degraded, starting, backoff, stopped, error, or recording on sub) closes it at once and restarts the hold.
- Reason: the daemon's main reader must ride on the recorder's go2rtc main producer. Reading main while the recorder is on sub or restarting would open an extra camera session or churn sessions.
- The analytics area reads deps.recorder.state(cameraId). AnalyticsDeps.recorder is new, and services.ts passes the recorder in.
- The gate is updated in buildRuntime (every applyConfig). A recorder.state event therefore closes it synchronously.
- The 10 s tick calls applyConfig when a gate opened. It checks even before the daemon is launched, so the hold is already running at launch.
- AnalyticsOptions.mainGateHoldMs shortens the hold in tests.

Server config (analytics):
- tile_fps: 0|0.5|1|2, default 1; 0 = off.
- crop_fps: 2|2.5|5, default 5.
- main_hwaccel: none|videotoolbox, default videotoolbox.
- main_on_cpu: default false.
- tile_fps and crop_fps go into the runtime DetectionSettings. main_hwaccel and main_on_cpu go into the daemon config file as mainHwaccel and mainOnCpu, which T5a's config.rs reads (both serde-optional there).

Per-camera overrides:
- detectionOverridesSchema (packages/shared/src/api/analytics.ts) accepts tileFps and cropFps. tileFps 0 turns the main pass off for that camera.
- A camera whose only overrides are rates still gets its own `detection` object.

Constants:
- TILE_FPS, CROP_FPS, DEFAULT_TILE_FPS and DEFAULT_CROP_FPS now live in packages/shared/src/api/analytics.ts (browser safe). packages/shared/src/daemon/index.ts re-exports them.
- AnalyticsSettings (runtime settings) has NO global tileFps; the global value is yaml only, like idle_fps.

TrackStats.hits:
- The tracks table has no stats JSON column, so per the design Node validates hits (zod) and does not store them. No migration was added.

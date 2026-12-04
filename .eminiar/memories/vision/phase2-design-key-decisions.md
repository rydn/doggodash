---
name: vision/phase2-design-key-decisions
kind: decision
status: accepted
tags: []
related: [file:crates/dd-daemon/Cargo.toml, file:apps/server/src/talkback/index.ts, file:apps/server/src/retention/pass.ts, file:packages/db/src/schema.ts]
created: 2026-12-04T01:18:26.261Z
updated: 2026-12-04T01:19:22.707Z
---

Phase 2 design (swarm run 20261204-137eb2, task #57, blackboard keys design-1..design-7), proposed: dd-daemon is a Node-supervised child, WS+health server on 127.0.0.1:1986 with a per-start bearer token in env DD_DAEMON_TOKEN; config file <run>/dd-daemon.json 0600 without secrets. Reads <cam>_sub from go2rtc loopback RTSP (go2rtc 1.10.0 cannot authenticate loopback RTSP, so same as the recorder; user decision D1 pending), ffmpeg-sidecar (default-features off) outputs 10 fps 384x384 rgb24 stretched, sampler 5 fps idle / 10 fps with a dog track. One shared ort session: CPU first, CoreML MLProgram (model cache dir) hot-swapped in; PreferCPU always. No usls; in-house ByteTrack with a stationary state (60 s lost timeout). Spool-first at-least-once delivery with persistent seq acks and UUID v7 idempotency (events_in). Talk-back pauses analytics on that camera before releaseSub (keeps <= 2 camera sessions), recorded in analytics_coverage. Thumbnails cut by Node from closed main recording segments. Retention protection is a query over dog tracks (±10 s, eventRetentionDays 90). Zones per preset; none off-preset.

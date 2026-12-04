---
name: vision/phase2b-small-dog-design
kind: decision
status: proposed
tags: [phase2b, tiles, rfdetr, design]
related: [file:crates/dd-daemon/src/pipeline.rs, file:crates/dd-ingest/src/args.rs, file:crates/dd-vision/src/track/camera.rs, file:apps/server/src/analytics/index.ts, file:apps/server/src/analytics/daemon-config.ts, file:crates/dd-daemon/src/protocol.rs]
created: 2026-12-04T04:25:54.065Z
updated: 2026-12-04T04:25:54.065Z
---

Phase 2b small-dog design (swarm run 20261204-f70dd2 task #84, 2026-12-04; blackboard p2b-design, p2b-design-2, p2b-design-tasks).

Main reader:
- dd-daemon adds a second ffmpeg per camera on go2rtc loopback <cam>_main?video: VideoToolbox, fps=5, a 1280x720 rgb24 canvas.
- It adds no camera session because the recorder already holds the main producer.
- Node gates it: CameraConfig.mainInputUrl is set only after the recorder has been "recording" on main for 30 s, and is null at once when the recorder is degraded.
- It runs only on the CoreML EP (main_on_cpu overrides).

Tiles and crops:
- 2x2 tiles, 704x396 each with 10% overlap (the offline-detect.py formula), merged by dd-vision/src/tiling.rs: cut-edge flag, class-agnostic NMS at 0.5, seam union, drop h>0.45.
- A tile pass runs at tileFps 1 by default, then a square crop (3x the box, side 192-720 px) follows a dog track with h<0.22 at cropFps 5.

Tracker:
- CameraTracker::update_view with a View {region, miss_min_h, miss_max_h}: the sub misses only tracks with h>=0.18, tiles only h<=0.45, crops only inside their rect.
- Timestamps are clamped monotone per camera; a frame more than 300 ms stale is dropped.

Governor: EWMA busy above 0.75 skips tile passes, above 0.9 skips crops.

Static false positives:
- Main-only tracks (never matched by the sub, all boxes h<0.18) must move at least 0.03 of the diagonal to confirm. The hold is 60 s, then the box goes into a StaticMask (TTL 30 min, per preset).
- Exclude zones are reused.

Protocol v2 adds mainInputUrl, tileFps/cropFps, CameraHealth.main and TrackStats.hits{sub,tile,crop}.

Budget estimate: 2 cams idle about 32% of a core (18 inf/s), versus 18.6% before.

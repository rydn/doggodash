---
name: vision/daemon-protocol-v2
kind: decision
tags: [protocol, ts-rs, zod, phase2b]
related: [file:crates/dd-daemon/src/protocol.rs, file:packages/shared/src/daemon/index.ts, file:apps/server/test/analytics/fake-daemon.ts, file:packages/shared/src/daemon/generated/fixtures.json]
created: 2026-12-04T04:34:32.461Z
updated: 2026-12-04T04:34:32.461Z
---

Node <-> dd-daemon protocol v2 (Phase 2b small-dog detection; swarm run 20261204-f70dd2, task #88 T4, 2026-12-04). PROTOCOL_VERSION is 2 in crates/dd-daemon/src/protocol.rs and packages/shared/src/daemon/index.ts. The daemon and Node ship together; hello catches a stale installed binary. All the v1 wire rules (memory vision/daemon-protocol-wire) still apply: Option is always serialized as null, there are no absent fields, and zod is `satisfies` plus Mutual with the ts-rs types.

What v2 adds:
- CameraConfig.mainInputUrl (string | null). The loopback go2rtc `<cam>_main?video` URL. Node sets it only after the recorder has been recording on main for >=30 s; null gates the main pass off.
- DetectionSettings.tileFps and cropFps. They are required, with no serde default.
  - tileFps must be one of TILE_FPS [0, 0.5, 1, 2]; 0 turns the main pass off for the camera.
  - cropFps must be one of CROP_FPS [2, 2.5, 5].
  - Defaults are DEFAULT_TILE_FPS 1 and DEFAULT_CROP_FPS 5, exported from @doggodash/shared/daemon.
- CameraHealth.main (MainHealth | null). Fields:
  - state: MainState (off|gated|starting|analysing|stream_error|cpu_ep)
  - reason
  - rates: fpsIn, tilePassesPerS, cropsPerS, inferPerS
  - tilePassesSkipped (governor), staleFrames (ts behind the camera's last one)
  - staticMasked (static-FP mask entries in force)
- TrackStats.hits: TrackHits {sub, tile, crop} (u32). These are detections by source frame, used for tuning and the dog-outside soak.

Fixtures (fixtures.json):
- health has three camera shapes: main analysing, main null, and main gated with a reason.
- the config's garden override has tileFps 0, and porch has mainInputUrl null.

Tooling gotcha: cargo hashes path-crate artifacts relative to the workspace root. A scratch copy of the workspace built with CARGO_TARGET_DIR=<repo>/target therefore overwrites the repo's own rlibs. Give a scratch copy its own target dir.

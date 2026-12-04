---
name: vision/fake-camera-small-dog-scene
kind: decision
tags: [phase2b, fake-camera, testing, integration]
related: [file:tools/fake-camera/src/scenes.ts, file:tools/fake-camera/src/cameras.ts, file:tools/fake-camera/src/cli.ts, file:tools/fake-camera/src/faults.ts, file:tools/fake-camera/src/rtsp-proxy.ts, file:tools/fake-camera/src/fake-camera.ts, file:apps/server/src/services.ts, file:apps/server/test/integration/analytics.int.test.ts]
created: 2026-12-04T05:51:21.243Z
updated: 2026-12-04T05:51:21.243Z
---

Phase 2b T7 (swarm run 20261204-f70dd2, task #93, 2026-12-04): the fake camera and the small-dog integration suite.

Fake camera (tools/fake-camera):
- Scene "dog-walk-small": `pnpm fake-camera --light --scene dog-walk-small`, or startFakeCamera({dogWalk:{image, scene:"dog-walk-small"}}). Defined in scenes.ts DOG_WALK_SCENES / dogWalkLayout.
  - Same 44 s DOG_WALK timeline as "dog-walk" (dropout included).
  - The dog is 12% of the frame height (86 px on a 720-line main, 44 on the sub).
  - It walks along the middle and rests at the frame centre, y=(H-h)/2: the cross where the daemon's 2x2 tiles overlap.
  - The "dog-walk" filter graph is byte-identical to before.
- `--dog-height F` (CLI, needs --scene) or dogWalk.heightFraction resizes the dog of either scene. Valid range 0 < F <= 1; anything else throws.
- Per-stream faults: FaultRequest.stream "main"|"sub", e.g. POST /faults {camera, kind, seconds, stream}.
  - The RTSP proxy passes the go2rtc stream name to admission/isFrozen, and dropCamera(camera, streamName) cuts only that stream.
  - isActive(camera, kind) without a stream counts whole-camera faults only, so ONVIF stays up during a stream fault.
  - A main-only drop is how the integration test makes the recorder degrade for real.

Server test seam: createAreas(core, {recorder?, analytics?}) (AreaOptions in apps/server/src/services.ts) passes RecorderOptions/AnalyticsOptions. Production passes none.

Integration test: apps/server/test/integration/analytics.int.test.ts, second describe (after the dog-walk one).
- Ports: fake 19154/19155/12584/12585/12620; server go2rtc 35984/39854/39855; analytics 22096.
- Settings: execution_provider cpu, main_on_cpu true, tile_fps 1, crop_fps 5, GATE_HOLD_MS 5 s, recorder degrade after 2 failed starts over 3 s, main probe every 10 s.
- Cases:
  1. per-camera override tileFps 0 -> main "off" ("tileFps 0"), no dog track for a whole cycle;
  2. override cleared -> main "analysing", the server go2rtc main has 2 consumers, the fake has 2 sessions; exactly one dog track per cycle for 2 cycles, through the dropout;
  3. main-only drop -> recorder "degraded" (sub), main "gated", 0 main consumers, 1 camera session; after clearing it, back to "analysing";
  4. talk pause stops the main reader too (main consumers 1), and the resume brings it back;
  5. frame timestamps never ahead of the wall clock. This one FAILS until task #97 is fixed (see vision/go2rtc-rtp-discontinuity-burst).
- Runtime: about 6.5 min for this describe and 1-1.5 min for the dog-walk one.
- Measured on the dev M4 Pro, CPU EP, 1 camera: tile passes about 1/s, crops up to 5.3/s, 0 tile passes skipped.

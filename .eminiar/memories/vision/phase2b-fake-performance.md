---
name: vision/phase2b-fake-performance
kind: fact
tags: [phase2b, performance, videotoolbox, fake-camera]
related: [file:apps/server/test/real/results-phase2b.md, file:apps/server/test/real/fake-perf.ts]
created: 2026-12-04T07:40:09.225Z
updated: 2026-12-04T07:40:09.225Z
---

Phase 2b T9 (swarm run 20261204-f70dd2, task #95, 2026-12-04): the tiles and crops measured on fake cameras. Dev M4 Pro; 2 full-size fakes (fake-1 dog-walk-small, fake-2 dog-walk); CoreML; tile_fps 1, crop_fps 5, main_hwaccel videotoolbox. Results are in apps/server/test/real/results-phase2b.md, "Performance on fake cameras". The script is apps/server/test/real/fake-perf.ts. It runs each fake camera in its own process, counts VTDecoderXPCService processes with the stack, and writes perf.json.

Whole stack:
- 47.4% of one core p50 (51.8 p95), 1.53 GB, with tiles on;
- 28.0% and 941 MB with tiles off (the phase 2 level).
- CPU fits the design's 45-55%. RSS is about 0.4 GB over the design's +150 MB: each main reader ffmpeg holds about 270 MB.

dd-daemon: 30.2% at 25.9 inferences/s. CoreML p50 about 19 ms. The governor skipped 0 tile passes.

Main VT decode per camera: 5.7% on fake content, 12.8% on busy synthetic content at 1.5 Mbit/s (software decode 20.1%). The scale_vt variant (-hwaccel_output_format videotoolbox_vld, scale_vt + hwdownload) cuts about 105 MB RSS and 1.5-2.6 points per camera. It was proposed, not applied.

Risk 8: a 4-tile pass takes 73 ms (max 86). A sub frame behind a tile pass waits +17-26 ms at the median and up to +80 ms. The 10 fps camera drops 0-1.33 sub frames/s, depending on frame alignment.

VideoToolbox runs out of process: its CPU is in a VTDecoderXPCService per client, so count those when measuring.

Main readers join mid-GOP and log 'vt decoder cb: output image buffer is null' at each start. This is harmless.

Recorder 12 s watchdog stalls were seen twice in about 35 min. Filed as task #108; the cause is open.

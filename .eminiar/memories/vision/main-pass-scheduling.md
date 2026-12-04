---
name: vision/main-pass-scheduling
kind: decision
tags: [phase2b, pipeline, governor]
related: [file:crates/dd-daemon/src/smalldog.rs, file:crates/dd-daemon/src/pipeline.rs, file:crates/dd-daemon/tests/pipeline.rs]
created: 2026-12-04T04:57:59.727Z
updated: 2026-12-04T04:57:59.727Z
---

Phase 2b main stream pass scheduling in dd-daemon (swarm run 20261204-f70dd2 task #90 T5b, 2026-12-04). Code: crates/dd-daemon/src/smalldog.rs (SmallDog schedule, Passes, Governor) and pipeline.rs (infer_main, main_passes).
- Sub and main mailboxes ALTERNATE in infer_one (Worker.main_turn), not strict sub priority: under saturation strict priority starved main frames entirely, so skip counters never moved. Priority comes from the governor instead: busy-ratio EWMA (tau 2 s, folded at most every 50 ms, busy = time inside infer_one that did work) skips tile passes above 0.75 (tilePassesSkipped) and crops above 0.9. A skipped main frame costs almost nothing.
- A main frame: if a tile pass is due (every 1000/tileFps ms, 100 ms slack) it runs (4 inferences, merge_tiles, update_view(View::tile())); then, on the SAME frame, 1-2 crops of the crop targets (CropPlanner, update_view(View::crop(rect)) per crop). So crops run at the full cropFps (measured 5.1/s) with tiles on top, matching the design budget.
- Crop targets: Dog tracks (any state) with bbox.h < 0.22 to enter, < 0.24 to stay; confirmed first then most recently seen; 5 empty crops in a row park a target until its last_seen advances; stationary > 30 s -> cropped once per tile period. SmallDog::refresh runs again after the passes so a track found by this frame's tile pass switches the main sampler to cropFps at once (otherwise a new tentative track waited 1 s for the next idle frame and nearly expired).
- The sub uses View::sub() only while the camera's main ingest runs; otherwise View::full(Source::Sub), byte-identical to phase 2. The sub sampler's active cue ignores dog tracks under SUB_MIN_VISIBLE_H while main runs.
- MainHealth.staleFrames/staticMasked come from the tracker (CameraTracker::stale_frames/static_masked, stale counts every source). drop_stale is called before inference on both paths.
- Tests (crates/dd-daemon/tests/pipeline.rs): lavfi scene = overlay of a 72x72 magenta square on 1280x720 (sub = same graph + scale=640:360), FakeDetector::color_blob(min_px_h 64). Health counters publish once a second, so rate assertions need windows of several seconds.

---
name: vision/main-scale-vt-and-learnt-preset
kind: decision
tags: [phase2b, videotoolbox, ptz, tracking]
related: [file:crates/dd-ingest/src/args.rs, file:crates/dd-ingest/src/supervise.rs, file:crates/dd-ingest/src/stderr.rs, file:crates/dd-vision/src/track/camera.rs, file:crates/dd-daemon/src/pipeline.rs]
created: 2026-12-04T07:49:23.799Z
updated: 2026-12-04T07:49:23.799Z
---

Task #109 (swarm run 20261204-f70dd2, 2026-12-04).
(1) Main canvas with main_hwaccel videotoolbox (RTSP input only) keeps frames on the GPU: `-hwaccel videotoolbox -hwaccel_output_format videotoolbox_vld` and `-vf fps=5,scale_vt=w=1280:h=720,hwdownload,format=nv12,format=rgb24` (verified on ffmpeg 8.0.1, M-series: 1280x720 rgb24, mean abs diff ~1 level vs the bilinear software scale). CommandSpec has `fallback_args: Option<Vec<String>>` (the previous chain: -hwaccel videotoolbox decode + software scale). The supervisor switches to it once (logged once) when a run ends with no frame after a stderr line classified LineKind::HwChain (No such filter / Filter not found / scale_vt / hwdownload / videotoolbox / Impossible to convert between the formats / Error reinitializing filters). Sub stream and main_hwaccel none are unchanged; lavfi inputs never take the GPU chain.
(2) Spurious ptz_move ends at start: Node learns the startup preset from the PTZ pose log (reconcilePoses on tick) and sends a stationary pose with another preset; Tracker::set_pose counted any preset change as a move. New Tracker::report_pose (dd-vision camera.rs): stationary -> stationary preset change only relabels (zones of the new preset apply, tracks keep ids, no settle gate); anything else delegates to set_pose. The daemon's live `pose` message path (pipeline apply_pose) uses report_pose; the config resync path (reconfigure) keeps set_pose because a pose changed while Node was disconnected may hide a real move. No Node change was needed.

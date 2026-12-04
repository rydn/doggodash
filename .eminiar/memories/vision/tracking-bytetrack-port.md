---
name: vision/tracking-bytetrack-port
kind: decision
tags: [rust, tracking, bytetrack, phase2]
related: [file:crates/dd-vision/src/track/mod.rs, file:crates/dd-vision/src/track/camera.rs, file:crates/dd-vision/src/track/bytetrack.rs, file:crates/dd-vision/src/track/lifecycle.rs, file:crates/dd-vision/src/track/assign.rs, file:crates/dd-vision/src/track/kalman.rs, file:crates/dd-vision/src/track/zones.rs, file:crates/dd-vision/src/track/events.rs, file:crates/dd-vision/src/track/filters.rs, file:crates/dd-vision/src/track/geometry.rs, file:crates/dd-vision/tests/tracking.rs]
created: 2026-12-04T02:09:51.870Z
updated: 2026-12-04T02:09:51.870Z
---

In-house ByteTrack port in crates/dd-vision/src/track (phase 2 task P3, swarm run 20261204-137eb2, 2026-12-04). Pure, no I/O or clock, generic over the class type C (Copy + Eq), so it does not depend on the detector module. P6 maps detector::Detection (f32) to track::Observation<ObjectClass> (f64).

Decisions where the design left room:
- Association order per frame: (1) high scores (>= 0.5) vs tracked + lost-moving tracks, cost 1 - IoU x score on the Kalman prediction, limit 0.8; (2) low scores (0.25-0.5) vs still-unmatched tracked tracks, 1 - IoU, limit 0.5; (3) ADDED: lost stationary tracks vs every leftover detection (high or low) by IoU >= 0.3 with the LAST SEEN box, before tentatives; (4) tentatives vs leftover high scores, limit 0.7; (5) leftover high scores >= class min_score start tentatives. Same class only. ByteTrack's remove_duplicate_stracks is omitted: pass order already gives overlapping detections to lost tracks.
- Assignment: Hungarian on the lapjv-style extended (rows + cols) square matrix with limit/2 dummies, the same semantics as lap.lapjv(extend_cost=True, cost_limit).
- Tentative: literal reading of the design. A track must be confirmed (>= 3 hits and median of the last 10 scores >= threshold) within 1.5 s of its FIRST detection or it is dropped unreported. Track start_ms is still the first detection.
- The lost timeout (3 s moving, 60 s stationary) is measured from the last sighting for confirmed tracks too, so a stalled stream ends tracks on the next frame. A lost stationary track's Kalman velocity is zeroed. A lost moving track only has vh zeroed, as in ByteTrack.
- Kalman: ByteTrack noise per 1/30 s reference frame, scaled by the real dt (random-walk variance proportional to dt), velocities per second.
- end_ms is the last sighting for every end reason. The max-duration split ends the old track and starts the new one at the same detection.
- Zone inertia counts only frames where the track was detected. Enter and exit times are back-dated to the first frame of the run. Every zone gets an exit before Ended. Zones are active when zone.preset_id == pose.preset_id.
- PTZ: moving or a preset change ends all tracks (ptz_move) and gates frames until 1 s after the stop. An epoch-only change does not reset, so a Node restart that renumbers epochs does not cut tracks.
- Samples: Started carries the first detection. After that, the best detection of each whole-second window while moving, and of each 10 s window while stationary. The pending window is flushed at the end.
- median_score in stats is over every detection, using a 101-bin histogram.

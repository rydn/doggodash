---
name: vision/tracker-views-and-static-rule
kind: decision
tags: [phase2b, tracking, static-mask, tiles]
related: [file:crates/dd-vision/src/track/camera.rs, file:crates/dd-vision/src/track/lifecycle.rs, file:crates/dd-vision/src/track/static_mask.rs, file:crates/dd-vision/src/track/events.rs, file:crates/dd-vision/tests/tracking.rs]
created: 2026-12-04T04:37:48.871Z
updated: 2026-12-04T04:37:48.871Z
---

Phase 2b tracker (swarm run 20261204-f70dd2, task #87 T3, 2026-12-04): how CameraTracker (crates/dd-vision/src/track) takes the substream, main-stream tile passes and crops.

Views:
- update_view(ts, obs, View{region: Option<BBox>, miss_min_h, miss_max_h, source}).
- update() = View::full(Source::Sub), the exact phase 2 behaviour.
- An unmatched track is missed (Lost) only if the view could have seen it: the Kalman-predicted centre is inside the region (None = whole frame, off-frame predictions included) AND the LAST-DETECTED box h (not the Kalman h, which drifts while untouched) is within [miss_min_h, miss_max_h].
- Otherwise the track is untouched: still Confirmed, Kalman not stopped, expiry by last_seen as before.
- Preset views: View::sub() min_h 0.18 (SUB_MIN_VISIBLE_H), View::tile() max_h 0.45 (TILE_MAX_H), View::crop(rect).

Timestamps:
- The clamp lives in the tracker, not the pipeline.
- drop_stale(ts) drops and counts frames more than stale_frame_ms (300) behind the newest processed frame. Later frames are clamped to max(ts, newest).
- The reference resets when all tracks end (end_all or a PTZ move), so a wall-clock step back cannot stall a camera forever.

Static rule (main-only = never matched by a Sub detection and every box h < 0.18):
- A main-only track that meets the score rule but has not moved 0.03 of the diagonal from its first centre is HELD (a sticky flag). It stays tentative for static_hold_ms (60 s) from its first detection.
  - If it moves, it confirms with start_ms = first detection, and its held samples and zones are released.
  - If it never moves, it is dropped and its last box goes into the StaticMask.
- Main-only tracks that are dropped without being held keep the normal 1.5 s window. Each such drop counts towards the 3-drops-at-IoU>0.5-within-2-min mask.
  - Why: a 60 s window for every main-only tentative would make the 3-drop rule unreachable.
- The StaticMask (track/static_mask.rs) is class-agnostic. TTL 30 min (not refreshed by masked detections), at most 32 entries (the oldest is evicted).
  - It is cleared on EVERY PTZ move, not only on a preset change.
  - It discards Tile/Crop detections with IoU>0.4 before association. Sub detections are never masked.

TrackStats has a new field hits_by_source: SourceHits{sub,tile,crop}; the total `hits` is kept. dd-daemon maps it to protocol TrackHits.

A small box (w 0.06) moving 0.03 of the width per frame at 5 fps falls under the tentative IoU 1/3 match limit (cost 1 - IoU*score <= 0.7). So fast small objects re-spawn tentatives. This is fine for real distant dogs, which move far fewer normalised units per frame.

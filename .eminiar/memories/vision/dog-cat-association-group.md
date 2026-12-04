---
name: vision/dog-cat-association-group
kind: decision
tags: []
related: [file:crates/dd-vision/src/track/camera.rs, file:crates/dd-vision/src/track/lifecycle.rs, file:crates/dd-vision/src/track/events.rs, file:crates/dd-vision/src/classes.rs, file:crates/dd-daemon/src/pipeline.rs, file:crates/dd-daemon/src/protocol.rs, file:apps/server/src/analytics/ingest.ts, file:packages/shared/src/daemon/index.ts]
created: 2026-12-04T06:21:35.143Z
updated: 2026-12-04T06:21:35.143Z
---

Dog and cat share one tracker association group (swarm run 20261204-f70dd2 task #98, 2026-12-04). Why: RF-DETR N calls small, distant dogs "cat" on the sub stream (below the 16-20% size cliff), which made a parallel cat track next to the tile/crop dog track.

How it works:
- CameraTracker::with_association_group(&[C]) (dd-vision track/camera.rs). The daemon calls it with ObjectClass::SMALL_ANIMALS = [Dog, Cat] (dd-vision classes.rs) in pipeline.rs Cam::new. ByteTrack itself is unchanged: camera.rs maps classes to an AssocKey (group index or the class) before associate().
- Each track's class is a score-weighted vote (lifecycle.rs, Track::vote). Sub detections with h < SUB_MIN_VISIBLE_H go into a separate small_sub sum, which counts only while the track has no reliable vote (main-stream tile/crop detections, or sub detections at least 0.18 high). The class switches only when another class is strictly ahead.
- Why the small_sub rule: the sub runs at 5 fps and the tiles at 1 fps. Before the rule, a sub-confirmed "cat" track outvoted the tiles forever, and pipeline crops only follow dog-class tracks, so the track stayed cat. The integration run showed this.
- Events and protocol (v2, no version bump):
  - Started carries the class at confirmation.
  - New TrackEvent::ClassChanged{track_id, class}, emitted only for confirmed tracks, becomes track.update.class (TrackClass | null, null = unchanged). An update is flushed for a class change even with no samples.
  - TrackEvent::Ended and track.end carry the final class (required field).
  - Node ingest sets tracks.class on track.update (non-null) and on track.end.
  - ts-rs bindings regenerated; zod: trackUpdateSchema.class nullable, trackEndSchema.class required.
- Person and bird stay ungrouped.
- Known limit: with no main pass (tileFps 0, main gated, CPU EP), a small dog seen only by the sub still produces a "cat" track, because there is no dog evidence at all.
- Tests: tests/tracking.rs grouped_* (6 tests), ingest.test.ts "follows the class of a dog/cat track…". The small-dog integration suite now asserts exactly one track of any class, classed dog, per tileFps 1 cycle.

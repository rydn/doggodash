---
name: vision/dog-cat-group-nms
kind: decision
tags: [dd-vision, tracker, dd-ingest, flaky-test]
related: [file:crates/dd-vision/src/track/camera.rs, file:crates/dd-vision/src/track/geometry.rs, file:crates/dd-vision/src/track/lifecycle.rs, file:crates/dd-ingest/src/supervise.rs, file:crates/dd-vision/tests/tracking.rs, file:crates/dd-daemon/tests/pipeline.rs]
created: 2026-12-04T07:17:00.265Z
updated: 2026-12-04T07:17:00.265Z
---

Cross-class NMS inside tracker association groups (swarm run 20261204-f70dd2 task #107, 2026-12-04). CameraTracker::update_view (crates/dd-vision/src/track/camera.rs, suppress_group_duplicates) runs before association on the admitted detections of every source (sub, tile, crop): two boxes of DIFFERENT classes of one group (dog/cat) with IoU >= GROUP_NMS_IOU (0.5) or containment (intersection / smaller area) >= GROUP_NMS_CONTAINMENT (0.9) are one animal; the higher score is kept, the lower one is not associated but its score is added to the class vote of the track the kept box feeds (Track::vote is pub(crate)), or of the new track it starts. Same-class duplicates and ungrouped classes are untouched (no groups = no-op). Effect: one animal boxed as dog 0.75 + cat 0.85 makes one track; class is deterministic by summed votes. New BBox::intersection and BBox::containment in geometry.rs.

Spawn-leak test (crates/dd-ingest/src/supervise.rs serialised_spawns_do_not_leak_pipes_into_each_other): the old version kept every holder child (zombies) and saturated the per-user process limit (measured ~3400 of maxprocperuid 4000 within seconds), so a spawn failed with EAGAIN and .unwrap() panicked under load. New version: holders reap (try_wait) and keep <= 6x200 live `sleep 3`, close their pipe ends; up to 8000 /dev/null fds (3/4 of `ulimit -n`) widen the macOS pipe()/CLOEXEC race; EAGAIN retried; failure = a non-EAGAIN spawn error or a read > 1.5 s; 10 s budget, stops at first failure. Mutation check without spawn_serialised's lock: 10/10 runs fail (mostly within 3.5 s); with the fix it passed 3 concurrent copies and under 14 busy CPU hogs.

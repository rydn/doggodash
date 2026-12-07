---
name: vision/daemon-protocol-v5
kind: decision
tags: [protocol, phase6, motion, pose, behaviour]
related: [file:crates/dd-daemon/src/protocol.rs, file:packages/shared/src/daemon/index.ts, file:crates/dd-vision/src/motion.rs, file:crates/dd-daemon/src/pipeline.rs, file:crates/dd-daemon/src/server.rs, file:apps/server/test/analytics/fake-daemon.ts]
created: 2026-12-07T18:34:22.412Z
updated: 2026-12-07T18:34:22.412Z
---

Node <-> dd-daemon protocol v5 (Phase 6 T2, swarm run 20261207-ec5d04 task #206, 2026-12-07). PROTOCOL_VERSION 5 in crates/dd-daemon/src/protocol.rs and packages/shared/src/daemon/index.ts.
Added: track.embedding.purpose ("identity"|"behaviour"; behaviour => cropPath null) and .pose (BodyPose {model, keypoints [x,y,score] x17, x/y normalised to the frame, AP-10K order}); spooled `motion` {cameraId, startMs, endMs, activeMs, peak} in 10 s aligned buckets, only buckets with motion; hello.poseModel (ModelInfo|null; named poseModel not "pose" for consistency with audioModel/embedModel) and hello.behaviourHead {version, sha256, classes, windowSteps, stepHz}|null; health.embed.pose {state ready|no_model|wrong_model|error, reason, inferMs, errors}|null plus behaviourQueued/behaviourDropped; DetectionSettings.behaviour {sampleHz 0..4, maxPerSecond, maxSpeed} default {2,4,0.5}; Node->daemon behaviour.score {requestId, windows [{windowId, steps (BehaviourStep|null)[]}]} with BehaviourStep {vector base64 f32 x384, keypoints normalised to the BOX |null, kinematics[8]}, max 64 windows / 16 steps; live behaviour.result {requestId, status ok|no_head|busy|invalid, reason, headSha256, results [{windowId, scores|null}]}.
Hello lost its Eq derive (stepHz is f32).
Motion: crates/dd-vision/src/motion.rs (MotionDetector: 96x96 grey area-average, EWMA alpha 0.05, |diff|>15, 3x3 erosion, motion when fraction > 0.5 %, brightness jump > 25 % (floor 16) resets background; MotionBuckets credits min(frame gap, 1 s) per motion frame, 200 ms for the first frame, closes on next bucket / flush / 2 s after bucket end). Pipeline feeds every sub frame the tracker accepts (none while PTZ moves); end_motion (flush + reset) on PTZ move, stream error, stop_ingest; stale flush each publish (1 s).
Bindings: regenerate with `cargo test -p dd-daemon --locked export_bindings` (not `pnpm bindings` while others work: it deletes the directory first).

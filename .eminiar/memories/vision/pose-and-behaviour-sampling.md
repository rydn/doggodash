---
name: vision/pose-and-behaviour-sampling
kind: decision
tags: []
related: [file:crates/dd-vision/src/embed/pose.rs, file:crates/dd-daemon/src/embed.rs, file:crates/dd-daemon/src/config.rs, file:crates/dd-daemon/src/lifecycle.rs, file:apps/server/src/analytics/daemon-config.ts]
created: 2026-12-07T18:52:11.181Z
updated: 2026-12-07T18:52:11.181Z
---

Phase 6 T4 (swarm run 20261207-ec5d04 task #209, 2026-12-07): pose and behaviour sampling in dd-daemon.
- crates/dd-vision/src/embed/pose.rs: RtmPose (ort, contract input [1,3,256,256] (v-mean)/std on 0..255; simcc_x/simcc_y [1,17,512]), decode_simcc (first max wins, score=min(maxX,maxY), <=0 invalid -> [-1,-1,s]), pose_crop (square of longer box side x1.25 centred on the box, black outside the frame, bicubic to 256), PoseCrop::to_frame (normalised + clamped; invalid -> [0,0,0]; score clamped <=1), FakePose (fixed template, score from crop brightness 0.05..0.95). Parity test crates/dd-vision/tests/pose.rs vs rtmpose_reference.json: max abs 6e-8, all argmaxes equal (skips without models/rtmpose-m-ap10k.onnx or DD_RTMPOSE_MODEL).
- Pose runs on dd-embed after the embedder on a pose crop cut on the pipeline thread; load failures map ModelMissing->no_model, HashMismatch->wrong_model, else error; embeddings always continue. CoreML cache under <coreml>/pose.
- Behaviour sampling: EMA speed (tau 1 s, trusted after 1 s; a fresh track with no history must not be sampled, it caused a false sample at a turnaround in testing), < maxSpeed body lengths/s, 1/sampleHz per track, own global bucket, at most QUEUE/2 behaviour jobs queued, identity wins on ties, no crop JPEG.
- Config: dd-daemon.json embedder.pose and embedder.behaviourHead; Node maps analytics.pose*, behaviour_head*, and settings.behaviour {sampleHz,maxPerSecond} (maxSpeed fixed 0.5). Not gated: T7 ingest routes purpose behaviour.
- The behaviour head is checked against RAW pose info (fake sha "fake"), while hello.poseModel sends zeros for the fake.

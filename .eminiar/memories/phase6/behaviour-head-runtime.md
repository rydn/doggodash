---
name: phase6/behaviour-head-runtime
kind: decision
tags: []
related: [file:crates/dd-vision/src/embed/behaviour.rs, file:crates/dd-daemon/src/behaviour.rs, file:crates/dd-daemon/src/server.rs]
created: 2026-12-07T18:43:33.222Z
updated: 2026-12-07T18:43:33.222Z
---

Behaviour head runtime (phase 6 T8, swarm run 20261207-ec5d04 task #213, 2026-12-07). crates/dd-vision/src/embed/behaviour.rs implements tools/behaviour-head/head.py in f64 (parity test crates/dd-vision/tests/behaviour.rs against tests/fixtures/behaviour_reference.json, tol 1e-4). crates/dd-daemon/src/behaviour.rs: load_head, BehaviourWorker (thread dd-behaviour, one request in flight, `busy` otherwise, replies through HubIn::Event), score_request; Hub::with_behaviour in server.rs; no head -> no_head; >64 windows -> invalid. Decisions: a null step in behaviour.score is SKIPPED, not zero-filled (the GRU runs over present steps exactly as trained); a window needs windowSteps-1..=windowSteps present steps else scores null; a head trained without poses (pose null) ignores keypoints; a head whose embedding or pose name/sha differs from the loaded models is refused. Head config field (embedder.behaviourHead) and lifecycle wiring were left to T4 (config.rs/lifecycle.rs owner), see blackboard behaviour-runtime.

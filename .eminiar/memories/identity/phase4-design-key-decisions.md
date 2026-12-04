---
name: identity/phase4-design-key-decisions
kind: decision
status: proposed
tags: [phase4, identity, dinov2, activity, design]
related: [file:docs/implementation_plan.md, file:crates/dd-daemon/src/protocol.rs, file:crates/dd-daemon/src/pipeline.rs, file:packages/db/src/schema.ts, file:apps/server/src/analytics/ingest.ts]
created: 2026-12-04T11:49:36.995Z
updated: 2026-12-04T11:49:36.995Z
---

Phase 4 design (dog identity and activity; swarm run 20261204-fc4d4d task #133, 2026-12-04; blackboard design-1..design-8 + tasks), proposed:
- Embeddings: DINOv2-S (HF facebook/dinov2-small, Apache-2.0, pinned revision, tools/export-dinov2, models/dinov2-s.onnx, sha256 in MODELS.md + DINOV2_S_SHA256), input 224x224 ImageNet-normalised, output pooler_output CLS 384-d, L2-normalised in Rust. Run in dd-daemon on a separate "dd-embed" thread with its own ort session, CPU EP by default (ep auto = CoreML option), global cap 2 embeds/s; FakeEmbedder (colour features) for tests.
- Crops: detection box +5 % letterboxed onto 224 mean-grey; prefer main canvas frames; min 64 px, not at the edge, no overlap with another dog track; schedule 2 s x5 then 10 s (30 s stationary), max 24 per track. The daemon writes the exact crop JPEG to <analyticsDir>/crops (0600); Node prunes.
- Lighting day/IR from frame chroma in Rust; separate galleries; a lighting decides only when every active dog has a centroid there.
- Matching in NODE from stored embeddings (track_embeddings BLOB): nearest centroid per (class, lighting), minScore 0.5, minMargin 0.05, minVotes 2, minShare 0.6, minGallery 3; else unknown. Re-identifies history on gallery change; leave-one-out tuning sweep.
- track_identities: auto_* beside correction_* (never overwritten), effective_* written by one function; corrections are evaluation truth and (optionally) gallery input. activity_segments/zone_visits/interactions carry the effective dog_id, updated on identity change.
- Kinematics: Rust adds Sample.speed (body lengths/s from Kalman velocity, EWMA 1 s); Node segments stationary/walking(0.3)/running(2.0). Posture: optional JSON logistic head (tools/posture-head, gitignored models/posture-head*.json). Playing: two dog tracks <= 2 body lengths apart with relative speed >= 1 BL/s, 3 of 5, >= 4 s.
- Held-out: identity_spans (camera nullable); held-out content excluded at query time from gallery, tuning and export (400 held_out_span); held-out review is blind. Evaluation headline: per-track accuracy, unknown counts as wrong, target 0.9.
- Protocol v4 (track.embedding spooled, Sample.speed, TrackStats.max_speed, DetectionSettings.embed, Hello.embedModel, Health.embed); migration 0003_identity.
- Int test identity.int.test.ts uses fake camera scene two-dogs (dog photo + recoloured mirrored copy), ports 19654/13084/41984/22496 (real-DINOv2 sub-suite 19754/13184/42984/22596).

---
name: identity/daemon-embed-wiring
kind: decision
tags: []
related: [file:crates/dd-daemon/src/embed.rs, file:crates/dd-daemon/src/pipeline.rs, file:crates/dd-daemon/src/lifecycle.rs, file:crates/dd-daemon/src/config.rs, file:crates/dd-daemon/tests/embed.rs]
created: 2026-12-04T12:11:14.395Z
updated: 2026-12-04T12:11:14.395Z
---

dd-daemon identity embed wiring (Phase 4 T8, swarm run 20261204-fc4d4d). crates/dd-daemon/src/embed.rs: per-camera EmbedScheduler (Cam.embed) is offered every tracker update (sub frame in infer_sub; tile pass and each follow crop in main_passes). Eligible: dog-group, Confirmed, last_seen_ms == frame ts, head not moving, count < maxPerTrack, interval (intervalMs for first `burst`, then stationaryIntervalMs if stationary else steadyIntervalMs), px_h (on the frame) >= minCropPx, not touching edge (crop::EDGE_FRACTION), IoU <= 0.05 with other dog tracks. Source: main frames always; sub frames only when the main ingest is off or the track had no main detection for > 3 s (measured from start_ms if never). Global TokenBucket (burst 2, rate = global maxPerSecond) lives in Worker.embed (EmbedOut). Letterbox happens on the pipeline thread only after a token is taken; the job goes through a sync_channel(8) (full -> dropped counter). Thread "dd-embed" owns Box<dyn Embedder> + optional PostureHead, writes JPEG crops (tmp+rename, dirs 0700, files 0600) and emits spooled track.embedding via Outbox. EmbedMonitor (Arc, atomics) feeds health.embed via HealthState::set_embed. load_embedder(config, coreml_root) is in embed.rs (ModelMissing -> no_model, others -> error; ep auto uses <coremlCacheDir>/embed/ so RF-DETR cache pruning cannot delete it). Lifecycle: embed thread is started before the pipeline (link via PipelineOptions::with_embed), joined after the pipeline and audio and before the hub's spool flush; Worker::shutdown drops the link. Hub::with_embed sets hello.embedModel. Speed/max_speed are clamped to 0..=50 (proto_speed).

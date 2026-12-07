---
name: phase6/design-key-decisions
kind: decision
status: proposed
tags: [phase6, retention, pose, behaviour, vlm]
related: [file:docs/phase6-design.md]
created: 2026-12-07T18:17:17.516Z
updated: 2026-12-07T18:17:17.516Z
---

Phase 6 design (swarm run 20261207-ec5d04 task #204, 2026-12-07), full text docs/phase6-design.md, blackboard "design". Scope by user: smarter retention, pose + behaviour model, VLM captions; no HA bridge, no phase 7. Key decisions: (1) Retention: per-camera {continuousDays, mode all|motion|active_objects, modeDays} + existing eventRetentionDays; defaults reproduce today's behaviour. Ranks quiet/motion(or unanalysed)/active/dog/pinned; segment_activity facts table (summariser) so settings stay retroactive after track_samples prune; motion from a dd-vision frame-diff detector via spooled `motion` msg -> motion_spans; free-space guard keeps its safety rules but deletes by (rank, end_ms, id). (2) Pose: RTMPose-m AP-10K ONNX, run in dd-vision on the dd-embed thread after DINOv2; protocol v5 (track.embedding +purpose +pose). Behaviour samples in a separate behaviour_samples table (f16 vectors, 7 d prune except labelled spans) so the identity gallery is unaffected. (3) Behaviour head: 1-layer GRU(64) over 3 s/6-step windows of DINOv2+pose+kinematics, JSON weights (gitignored), Rust inference; Node assembles windows and calls daemon behaviour.score (one path for live, backfill, held-out eval). (4) VLM: llama.cpp llama-server supervised by Node on 127.0.0.1 with per-start api key, lazy start/idle stop, Qwen3-VL-2B GGUF (SmolVLM2 alt), off by default, captions are annotations + weak labels only; MLX rejected (Python runtime). Barks never hidden; nothing footage-derived committed.

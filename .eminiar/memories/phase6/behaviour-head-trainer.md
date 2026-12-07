---
name: phase6/behaviour-head-trainer
kind: decision
tags: []
related: [file:tools/behaviour-head/head.py, file:tools/behaviour-head/train.py, file:tools/behaviour-head/reference.py, file:crates/dd-vision/tests/fixtures/behaviour_reference.json, file:.github/workflows/ci.yml]
created: 2026-12-07T18:24:07.341Z
updated: 2026-12-07T18:24:07.341Z
---

Behaviour head trainer (phase 6 T9, swarm run 20261207-ec5d04 task #208, 2026-12-07). tools/behaviour-head (uv, py3.12, torch==2.15.0, numpy==2.5.5, pytest==9.0.2). Linux resolves torch from the explicit pytorch-cpu index (tool.uv.sources marker sys_platform=='linux') so CI does not download CUDA wheels; macOS uses PyPI. head.py is the spec + numpy float64 reference forward that crates/dd-vision embed/behaviour.rs must match: step features 443 = L2-renormalised 384 vector ++ 17x3 box-normalised keypoints (zeros when pose null) ++ 8 kinematics [speed, w/h, dyCentre, h/prevh-1, posture probs x4] computed by Node; standardise with norm.mean/std; GRU (PyTorch r,z,n order, h0=0) over present steps only (windows may miss one step); pooled [mean h, last h]; linear to 4 classes. Head JSON adds hiddenSize to the design's schema. Trainer refuses heldOut rows (stops), mixed models/pose models/window shapes; skips not_visible and vlm non-positive labels; user weight 1, vlm 0.3; class-balanced CE; split by (trackId, day); AdamW, early stopping on val macro F1 (user labels only); reported metrics recomputed from the rounded exported weights. reference.py writes the SYNTHETIC fixture crates/dd-vision/tests/fixtures/behaviour_reference.json (seed 20261207, ~0.9 MB, weights rounded to 4 decimals, "fake" shas); a test checks the committed file equals the generator and torch. CI job "Behaviour head trainer" (behaviour-head). Full schema on blackboard key "behaviour-head".

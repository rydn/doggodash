---
name: vision/coreml-model-cache-measured
kind: fact
tags: [coreml, ort, performance, phase2]
related: [file:crates/dd-vision/src/session.rs, file:crates/dd-vision/src/rfdetr.rs, file:crates/dd-vision/tests/rfdetr.rs, file:spikes/inference-bench/results.md]
created: 2026-12-04T01:47:27.340Z
updated: 2026-12-04T01:47:27.340Z
---

CoreML model cache with ort 2.0.0-rc.15 (CoreML::with_model_cache_dir, MLProgram, ComputeUnits::All) WORKS; measured 2026-12-04 on the dev Mac (M4 Pro) with RF-DETR N via crates/dd-vision (task P2, swarm run 20261204-137eb2):
- First (cold) CoreML start: 31.6 s (23.9 s with CPU+GPU units). Second start from the cache: 5.7-6.7 s, almost all of it ORT session creation from the cached .mlmodelc (warm-up inference 80-120 ms). CPU+GPU units give the same warm time, so it is not ANE compilation. Design target was < 5 s: missed slightly, still 5x faster.
- Peak RSS of a warm (cached) CoreML start is still ~1.8 GB (cold ~2 GB); CPU-only session ~245 MB.
- Cache size ~483 MB per model (9 partitions, compiled .mlmodelc plus ORT's uncompiled copies). ORT's own key directory inside is a hash of the model path (model.txt records the path), so dd-vision keys its own directory by model sha256 + ort version: <root>/<sha256[..16]>-ort-rc15, and prunes sibling <16hex>-ort-<tag> dirs of old models.
- A corrupted cache (model.mil truncated) recovers: dd-vision clears the cache and compiles again when a cached build fails (31 s cold start), no crash.
- CPU EP with intra_threads = 2 (design default): RF-DETR N p50 57 ms (34 ms with ORT's default threads), i.e. the CPU fallback sustains ~10 Hz, not 20 Hz. CoreML burst p50 ~17 ms with 2 threads.
- ort allows ONE Environment per process (ort::init().build() errors the second time): dd_vision::session::environment() owns it; nothing else may call ort::init.
Reproduce: DD_COREML_COLD=1 cargo test -p dd-vision --test rfdetr coreml_hot -- --nocapture (needs models/rfdetr-n.onnx and the dog photo; skips otherwise).

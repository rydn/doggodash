---
name: architecture/rust-daemon-and-models
kind: decision
tags: [architecture, rust, models, licences]
related: []
created: 2026-11-27T12:41:37.841Z
updated: 2026-11-27T12:45:08.258Z
---

Analytics run in a separate Rust daemon (not a napi-rs addon) for crash isolation; it talks to the Node app over HTTP + WebSocket with ts-rs generated types and UUID idempotency keys, spooling events to disk if Node is down. Frames never cross to Node. Decode via ffmpeg-sidecar (hardware decode, 2-5 fps from the substream); inference via the ort crate (ONNX Runtime, 2.0.0-rc.x, exact version pin; must match usls's pin if usls is used). Model policy (updated by user 2026-11-27, personal use): permissive Apache/MIT/BSD models are the defaults; non-commercial or custom-licence models may be evaluated; AGPL Ultralytics is still avoided. Every model's licence is tracked in models/MODELS.md. Chosen: RF-DETR N/S (Apache) detector with RT-DETRv2/D-FINE fallback, ByteTrack, DINOv2 embeddings for telling the two dogs apart, YAMNet then EfficientAT for barks. Rejected for licence: Ultralytics YOLO (AGPL), RF-DETR XL/2XL/Atto/Femto/Pico (Roboflow PML), DEIMv2 and DeepLabCut SuperAnimal (non-commercial), MegaDetector MDv1000 (GPL/AGPL), Qwen2.5-VL-3B (research), Moondream 3 (BSL). Python is offline only (tools/: ONNX export, fine-tuning, mel parity fixtures).

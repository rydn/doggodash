---
name: vision/rtmpose-and-vlm-pins
kind: decision
tags: []
related: [file:tools/export-rtmpose/export.py, file:tools/fetch-vlm/fetch.py, file:models/MODELS.md, file:deploy/lib/common.sh, file:crates/dd-vision/tests/fixtures/rtmpose_reference.json]
created: 2026-12-07T18:27:55.409Z
updated: 2026-12-07T18:27:55.409Z
---

Phase 6 T3 (swarm run 20261207-ec5d04 task #207, 2026-12-07): pose model = OpenMMLab's published RTMPose-m AP-10K ONNX SDK zip (sha256-pinned zip and end2end.onnx), not a torch/mmpose export (mmcv has no wheels for current torch on macOS arm64; the .pth export is a documented manual fallback only). tools/export-rtmpose only pins batch=1/keypoints=17, re-infers shapes, adds metadata, writes models/rtmpose-m-ap10k.onnx deterministically (sha256 8494d535dcd788c5586459d226306a24524ac0b75e3b09865aa6d1148013209a, opset 11, byte-reproducible); pinned vs original differ by <=3.7e-6 (ORT picks other kernels for static shapes), argmax identical. Constant name RTMPOSE_M_AP10K_SHA256 (server-config.ts), deploy helper rtmpose_sha256. Licences: mmpose code+weights Apache-2.0, AP-10K CC-BY-4.0, pre-trained on COCO + AI Challenger (research data, not redistributed). VLM: tools/fetch-vlm (stdlib only) pins Qwen/Qwen3-VL-2B-Instruct-GGUF @52d6c8ff (Q4_K_M + mmproj F16), SmolVLM2-2.2B GGUF @1bc3c9f7 as alternative (both Apache-2.0), llama.cpp b13040 macos-arm64 archive (MIT); LLAMA_CPP_TAG/LLAMA_CPP_ARCHIVE_SHA256 in deploy/lib/common.sh must agree with fetch.py (tested). fetch-vlm writes models/vlm/.gitignore "*" as a second guard. All sha256s verified by full downloads, recorded in models/MODELS.md.

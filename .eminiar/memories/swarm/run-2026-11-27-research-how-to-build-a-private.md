---
name: swarm/run-2026-11-27-research-how-to-build-a-private
kind: note
tags: [swarm, research]
related: []
created: 2026-11-27T12:41:33.437Z
updated: 2026-11-27T12:41:33.437Z
---

Swarm run 20261127-daada9 (swarm "research", hierarchical, 2026-11-27): done.
Goal: Research how to build a private, local NVR + dog behaviour analytics system for two TP-Link Tapo C530WS (5MP 2K+ outdoor pan/tilt Wi-Fi) cameras: phase 1 viewing + recording, later phases detecting/tracking the user's dogs, barking and other events and turning them into statistics. Stack: Node (TypeScript) primarily, Rust for processing/AI where needed, Python only if unavoidable. Output: findings that feed a phased plan in docs/implementation_plan.md. No code.
Outcome: Researched a private NVR + dog analytics system for 2x Tapo C530WS (Node/TS app, Rust inference, Python offline only, SQLite). 6 researchers + 1 verification pass + 1 critic. Output: docs/implementation_plan.md with phases 0 (spikes) to 6 (advanced). Key picks: go2rtc as the sole camera client with loopback restream; ffmpeg -c copy 60 s segments supervised by Node; separate Rust daemon (ffmpeg-sidecar decode, ort inference, RF-DETR N/S Apache-2.0, ByteTrack, DINOv2 dog ID, YAMNet->EfficientAT bark tagger with hysteresis episodes) talking to Node over WS/HTTP; SQLite WAL with Node as single writer (better-sqlite3 + Drizzle). Open spikes: camera audio codec vs fMP4, session limit, CoreML coverage for RF-DETR, offline camera behaviour. Licence traps flagged: Ultralytics AGPL, RF-DETR XL/2XL PML, DEIMv2/SuperAnimal non-commercial, MegaDetector GPL/AGPL, DINOv3 custom, Qwen2.5-VL-3B research, Moondream3 BSL.
8 task(s), 8 worker(s), 15 min.
- #1 [done] (researcher) Tapo C530WS local access: RTSP, ONVIF, PTZ, audio, quirks — C530WS: RTSP rtsp://user:pass@IP:554/stream1|stream2, ONVIF Profile S port 2020, both via an app-created camera account (verified, TP-Link FAQ). Spec: 5MP 2880x1620, H.264, audio G.711 A-law 8kHz mon…
- #2 [done] (researcher) NVR/ingest options: build vs reuse (go2rtc, MediaMTX, Frigate, Scrypted, Moonfire, Viseron) — Recommend sidecars not a full NVR: go2rtc for ingest/live (WebRTC/MSE), ffmpeg -c copy segmenter (or MediaMTX recording) supervised by Node, SQLite segment index; Frigate/Viseron/ZoneMinder rejected.…
- #3 [done] (researcher) Vision models for dog detection, tracking, identification and activity — Posted findings-vision. Avoid Ultralytics (AGPL); use RF-DETR S/M (Apache-2.0, ONNX), YOLOX fallback. ByteTrack for tracking; dog identity via DINOv2 embeddings + few-shot kNN per track. Activity: ki…
- #4 [done] (researcher) Audio event detection: barking, howling, whining, other sounds — Posted findings-audio. Recommend EfficientAT mn10_as (32k) or YAMNet (16k) via ort, energy gate, hysteresis episodes, small fine-tuned head on user clips. Dog class mids verified (Bark /m/05tny_, How…
- #5 [done] (researcher) Rust inference + Node integration architecture and hardware acceleration — Posted findings-rust-runtime. Recommendation: the runtime needs no Python (Python only for offline training and ONNX export). Use ort + usls for inference (CoreML / OpenVINO / TensorRT EPs) and ffmpe…
- #6 [done] (researcher) Prior art: GitHub pet/dog monitoring and analytics projects + app stack/data model — Findings are posted in 4 parts because of the 8000-char limit: findings-prior-art (summary, lessons), -survey (15 projects with stars and dates), -stack (SQLite-based stack per decision-storage), -da…
- #7 [done] (critic) Cross-check all findings for contradictions, gaps and risky assumptions — Posted "critique" (6056 chars): 11 ranked issues plus 7 user decisions.
- #8 [done] (researcher) Verify vision findings against primary sources (licences, ONNX, Rust support) — I checked the vision note against primary sources (GitHub READMEs, LICENSE files and API, HF model cards and API, crates.io, ort docs) and posted the result under findings-vision-verified.

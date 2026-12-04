---
name: audio/phase3-design-key-decisions
kind: decision
tags: [phase3, audio, design]
related: [file:crates/dd-audio/src/lib.rs, file:crates/dd-daemon/src/protocol.rs, file:docs/implementation_plan.md]
created: 2026-12-04T09:50:10.465Z
updated: 2026-12-04T09:50:10.465Z
---

Phase 3 (audio/bark) design, swarm run 20261204-9eedd9 task #110, 2026-12-04. Blackboard design-1..7 + tasks hold the full text. Key decisions:
- Model: YAMNet, exported by tools/export-yamnet (uv, TF 2.15 + tf2onnx) as the patch-input core only. Input `patches` [N,96,64] log-mel; outputs `scores` [N,521] and `embeddings` [N,1024]. The log-mel is computed in Rust (crates/dd-audio dsp, realfft) and matches yamnet features.py exactly: 400/160/512, periodic Hann, magnitude, TF HTK mel 64 bands 125-7500 Hz with the DC row zero, ln(x+0.001), patches of 96 hop 48.
- Classes are mapped by mid from a committed class map. EfficientAT is deferred.
- Audio stream: Node sets audioInputUrl = rtspUrl(cam, S)+"?audio", where S is the stream the recorder has steadily recorded for 30 s (main normally, sub when degraded), else null. The reader rides on the recorder's go2rtc producer, so it adds no camera session and does not reopen a video-only producer (task #97). Never `<cam>_sub?audio` while only the daemon's ?video reader holds sub.
- Threading: one "dd-audio" thread in dd-daemon for all cameras, with one CPU-only ort session (PreferCPU) and an energy/flux gate.
- Talk-back Pause stops the audio reader and ends the episode (paused). It does not take part in the Paused reply.
- No PCM copies. Episodes store a clip window that plays from the recordings.
- Retention: label spans pin footage. Bark episodes do not, unless protectBarkFootage is set (default false).
- Protocol v3 adds spooled audio.state, bark.start and bark.end.
- DB 0002_audio adds bark_episodes, audio_labels, audio_label_spans and audio_coverage.
- Attribution happens in Node: dog tracks within ±5 s, visible / other_camera / unattributed.
- Tests: synthetic only. A ToneTagger test fake plus the fake camera's `--audio barks` marker bursts.
- Exit-criterion data comes from the user via the /audio/label page: complete and held-out spans, then /api/audio/evaluation per hour with tolerance max(1, 20 %).

---
name: audio/dd-audio-model-episode-analyser
kind: decision
tags: [audio, phase3, dd-audio]
related: [file:crates/dd-audio/src/model/yamnet.rs, file:crates/dd-audio/src/model/tone.rs, file:crates/dd-audio/src/model/head.rs, file:crates/dd-audio/src/episode/builder.rs, file:crates/dd-audio/src/analyser.rs, file:crates/dd-audio/src/bin/bark-replay.rs, file:tools/bark-head/train.py]
created: 2026-12-04T10:10:15.578Z
updated: 2026-12-04T10:10:15.578Z
---

dd-audio model / episode / analyser (phase 3 T3, swarm run 20261204-9eedd9 task #113, 2026-12-04). Decisions beyond design-3:
- YamnetTagger builds its ort session through dd_vision::session::{verify_model, build_session(Ep::Cpu)}: ort allows ONE Environment per process and dd-vision owns it, so dd-audio depends on dd-vision and never calls ort::init.
- ToneTagger (test fake): per-frame contrast of the mel band nearest marker_hz against max(median of 64 bands, bands +-3); patch contrast = mean of its 8 highest frames; bark = sigmoid((c-15)/3). The design's whole-patch mean diluted a 150 ms burst in a 960 ms patch and depended on background level; without the +-3 neighbours a loud 440 Hz sine leaked into the 1 kHz band in digital silence and scored 0.28.
- Head::apply(embedding, base) replaces only the kinds the head lists; dog and unlisted kinds keep YAMNet scores. Head JSON must match the tagger sha (embeddingSha256).
- Episode builder: end = max(close_quiet_ms, merge_gap_ms) of quiet after the last positive; max_episode_ms splits only on a POSITIVE window (old ends MaxDuration at its last positive, continuation starts at that window, so no empty continuations). Window gap > 2 s inserts missing negatives into the 3-of-5 set; gap >= merge_gap_ms or time going backwards ends with StreamLost. Score grid: slot = round((centre - first_centre)/480), gaps 0, max-pooled in pairs over 1200.
- Analyser: the forced-infer decision uses the builder state at the START of each chunk, so with large chunks `gated` can differ by a window or two (episodes do not). Inference errors should be passed as Some(TagOutput::default()) (negative), None means gated.
- bark-replay: continuous files (start within 1 s of previous end) keep one run; --tone HZ for model-free use. tools/bark-head: Newton/IRLS logistic regression, balanced weights, clip-stratified 20 % split, lowest threshold with precision >= 0.9; other_dog/unsure excluded.
- Verified: YAMNet parity vs tools/audio-reference scores.json (<= 2e-3) with models/yamnet.onnx sha 22e2ca3f...; a Python-trained head loads in Rust (bark-replay --head) and finds 8/8 synthetic barks.

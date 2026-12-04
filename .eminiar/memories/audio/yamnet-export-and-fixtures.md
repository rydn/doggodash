---
name: audio/yamnet-export-and-fixtures
kind: decision
tags: []
related: [file:tools/export-yamnet/export.py, file:tools/audio-reference/yamnet_mel.py, file:tools/audio-reference/make_fixtures.py, file:models/MODELS.md, file:.github/workflows/ci.yml]
created: 2026-12-04T10:03:07.044Z
updated: 2026-12-04T10:03:07.044Z
---

YAMNet export and audio parity fixtures (phase 3, swarm run 20261204-9eedd9 task #112, 2026-12-04).
- tools/export-yamnet (uv, Python 3.11): tensorflow==2.15.1 on macOS (tensorflow-cpu has no macOS arm64 wheels), tensorflow-cpu==2.15.1 elsewhere, tf-keras==2.15.1 (yamnet.py at the pinned commit imports tf_keras), tf2onnx 1.16.1, onnx 1.17.0, onnxruntime 1.20.1, numpy 1.26.4. It runs natively on Apple Silicon; no container is needed.
- Source: tensorflow/models@c14bf9ad91962cf189f9f58db2132c06247fcd53 research/audioset/yamnet, with every file's sha256 pinned in export.py. Weights: storage.googleapis.com/audioset/yamnet.h5, sha256 13c33089…1744.
- The ONNX holds only the network body: input `patches` [N,96,64], outputs `scores` [N,521] (sigmoid) and `embeddings` [N,1024], opset 17. sha256 22e2ca3fc62e6de923f748e2a5828e3d5bd0efc9082a191d77d04d14ffa0cfd0, 14938294 bytes. The export is deterministic. It is in models/MODELS.md under "### YAMNet", with the same "- **sha256:** `hex`" line format that deploy/test.sh greps.
- tools/audio-reference (uv, Python 3.12, numpy 2.5.5; extra `model` = onnxruntime 1.32.0): yamnet_mel.py is the float64 reference front end. It does not pad the waveform (yamnet's pad_waveform is skipped, because the analyser streams).
- make_fixtures.py writes crates/dd-audio/tests/fixtures (13 synthetic clips, 1.47 MB; durations shortened from 3 s to stay under 1.5 MB). Its --check runs in the CI job `audio-reference` (astral-sh/setup-uv@v10, uv 0.11.1, numpy only).
- score_fixtures.py writes <name>.scores.json. check_tf.py runs in the export-yamnet env: numpy vs TF log-mel ≤ 1.8e-3 (f32 noise next to loud tones), ONNX vs official Keras scores ≤ 7.8e-5.
- Both scripts run `pnpm exec biome format --write` on the JSON they write, because biome formats JSON in `pnpm format:check`.
- An all-f32 Rust front end can differ from the f64 reference by up to ~5e-4 log-mel in near-zero bands. Fix: f64 FFT/mel, or a looser tolerance.
- YAMNet does not hear the synthetic dog-like clips as dogs (every kind score ≤ 0.013). Episode tests use the marker bursts with ToneTagger.

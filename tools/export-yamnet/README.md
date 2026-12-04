# export-yamnet

Offline tool (Python 3.11, managed by uv, every dependency pinned in `uv.lock`). It exports
Google's YAMNet audio event classifier (Apache-2.0, trained on AudioSet) to ONNX for the Rust
audio analyser in `crates/dd-audio`. Nothing in the running system uses Python or TensorFlow.

```sh
# from the repo root; uv downloads Python 3.11 and the pinned deps (about 1.4 GB installed) on first run
uv run --project tools/export-yamnet python tools/export-yamnet/export.py
```

It downloads, and checks against sha256 values pinned in `export.py`:

- `research/audioset/yamnet/{yamnet.py, params.py, features.py, yamnet_class_map.csv}` from
  [tensorflow/models](https://github.com/tensorflow/models/tree/c14bf9ad91962cf189f9f58db2132c06247fcd53/research/audioset/yamnet)
  at commit `c14bf9ad91962cf189f9f58db2132c06247fcd53`
- the official weights, `https://storage.googleapis.com/audioset/yamnet.h5`

Downloads are cached in `~/.cache/doggodash/export-yamnet/`. The exporter builds only the
network body (`patches [N, 96, 64]` log-mel in, `scores [N, 521]` and `embeddings [N, 1024]`
out). The waveform-to-log-mel front end is computed in Rust (see
`tools/audio-reference/yamnet_mel.py`). It then converts with tf2onnx (opset 17, dynamic batch),
checks ONNX Runtime against Keras on 16 random patches (max abs error ≤ 1e-4), writes
`models/yamnet.onnx` (gitignored) and copies the class map to
`crates/dd-audio/data/yamnet_class_map.csv`. It prints the I/O, size and sha256 for
`models/MODELS.md`.

`--out FILE` writes the model somewhere else. `--no-class-map` leaves the committed class map
alone.

After an export, refresh the reference scores and the TensorFlow parity table:

```sh
uv run --project tools/audio-reference --frozen --extra model python tools/audio-reference/score_fixtures.py
uv run --project tools/export-yamnet python tools/audio-reference/check_tf.py
```

## Platform notes

- `tensorflow-cpu` has no macOS arm64 wheels, so on macOS the project pins plain
  `tensorflow==2.15.1`, which is CPU-only there, and `tensorflow-cpu==2.15.1` elsewhere.
  `yamnet.py` at the pinned commit imports Keras 2 as `tf_keras`, so `tf-keras==2.15.1` is
  pinned too.
- On 2026-12-04 the export ran natively on macOS arm64 (M-series, uv 0.11.1) in about 6 s
  after the downloads. No linux/amd64 container was needed. If TensorFlow 2.15 ever stops
  installing on a platform, run the same command in a `linux/amd64` Python 3.11 container. The
  export is deterministic: two runs gave byte-identical files.
- CI never runs this tool (no TensorFlow in CI). The model's contract is checked by
  `crates/dd-audio/tests/scores.rs` when `DD_YAMNET_MODEL` is set.

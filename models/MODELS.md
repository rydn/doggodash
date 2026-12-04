# Models

Every model file DoggoDash uses, where it came from and under which licence. The `.onnx` files
are gitignored; recreate them with the export command listed for each one. A model is only added
here once its licence allows our use (the code-licence policy is `deny.toml`; this file is the
model-licence policy).

## Summary

| Name | File | Licence | Source (URL + commit/version) | sha256 | Size | Date |
| --- | --- | --- | --- | --- | --- | --- |
| RF-DETR N | `models/rfdetr-n.onnx` | Apache-2.0 | [Roboflow/rf-detr-nano](https://huggingface.co/Roboflow/rf-detr-nano) @ `9f201577` | `9a56ccc4…1334` | 108.4 MB | 2026-11-27 |
| RF-DETR S | `models/rfdetr-s.onnx` | Apache-2.0 | [Roboflow/rf-detr-small](https://huggingface.co/Roboflow/rf-detr-small) @ `3bdc4650` | `f6d71e0c…a9db4f` | 115.5 MB | 2026-11-27 |
| YAMNet | `models/yamnet.onnx` | Apache-2.0 | [tensorflow/models](https://github.com/tensorflow/models/tree/c14bf9ad91962cf189f9f58db2132c06247fcd53/research/audioset/yamnet) @ `c14bf9ad` + `yamnet.h5` | `22e2ca3f…cfd0` | 14.9 MB | 2026-12-04 |
| DINOv2-S | `models/dinov2-s.onnx` | Apache-2.0 | [facebook/dinov2-small](https://huggingface.co/facebook/dinov2-small/tree/ed25f3a31f01632728cabb09d1542f84ab7b0056) @ `ed25f3a3` | `94cdb026…48b8` | 86.6 MB | 2026-12-04 |

The RF-DETR sha256s are of the files the exporter wrote on the date shown (torch 2.15.0,
transformers 5.25.1, see `tools/export-rfdetr/uv.lock`); YAMNet's is from tensorflow 2.15.1 and
tf2onnx 1.16.1 (`tools/export-yamnet/uv.lock`); DINOv2-S's from torch 2.15.0 and transformers
5.25.1 (`tools/export-dinov2/uv.lock`). A re-export with other library versions may produce a
different hash with the same behaviour; check outputs, not only hashes.

Trained heads (`models/bark-head*.json`, `models/posture-head*.json`) are not listed: they are
trained on the user's own labelled data with `tools/bark-head` and `tools/posture-head`, stay on
the machine and are gitignored. Each records the sha256 of the model whose embeddings it was
trained on, and the daemon refuses it with any other model.

## Shared contract (both RF-DETR models)

- **Input:** `input`, shape `[1, 3, R, R]`, dtype `float32`, layout NCHW, colour order RGB,
  normalisation /255 then ImageNet mean `[0.485, 0.456, 0.406]` / std `[0.229, 0.224, 0.225]`,
  resize policy: stretch to R x R (no letterbox), bilinear. Batch is static 1.
- **Outputs:**
  - `dets`: `[1, 300, 4]` float32, one box per query as (cx, cy, w, h) normalised to 0..1 of
    the model input.
  - `labels`: `[1, 300, 91]` float32 raw logits. Apply sigmoid (not softmax). The class index is
    the COCO category id (index 0 is unused "N/A", 1 person, 17 cat, **18 dog**).
  - No NMS needed (DETR); take the top-k (query, class) scores above a threshold.
- **Opset:** 17.
- **Licence:** Apache-2.0 for both code and weights (Roboflow RF-DETR Nano and Small, per the
  model cards). Larger sizes are not used; check their licence before adding any.

### RF-DETR N

- **File:** `models/rfdetr-n.onnx`
- **Source:** https://huggingface.co/Roboflow/rf-detr-nano, commit
  `9f201577d9415f0378084748d27e68586e6b3600` (official Roboflow repo, COCO-pretrained)
- **Licence:** Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0
- **Export command:** `uv run --project tools/export-rfdetr python tools/export-rfdetr/export.py --variant n`
- **Input:** `[1, 3, 384, 384]` (see the shared contract)
- **Outputs:** `dets [1, 300, 4]`, `labels [1, 300, 91]`
- **sha256:** `9a56ccc483bab0d36a79ba2dce4b447aef9025746ff0e633fb9fc1dd81db1334`
- **Size:** 108.4 MB (1656 ONNX nodes as exported; 844 after ORT graph optimisation)
- **Date added:** 2026-11-27

### RF-DETR S

- **File:** `models/rfdetr-s.onnx`
- **Source:** https://huggingface.co/Roboflow/rf-detr-small, commit
  `3bdc465063270f99769da5a1b4c00c68bd2d439d` (official Roboflow repo, COCO-pretrained)
- **Licence:** Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0
- **Export command:** `uv run --project tools/export-rfdetr python tools/export-rfdetr/export.py --variant s`
- **Input:** `[1, 3, 512, 512]` (see the shared contract)
- **Outputs:** `dets [1, 300, 4]`, `labels [1, 300, 91]`
- **sha256:** `f6d71e0c3847917f34e6c4f9d7275a8790b8d724fb388a48dd84704c54a9db4f`
- **Size:** 115.5 MB (1880 ONNX nodes as exported)
- **Date added:** 2026-11-27

### Why Hugging Face and not the `rfdetr` package exporter

`tools/export-rfdetr` can also export through the `rfdetr` package (`--source rfdetr`), which
downloads `.pth` checkpoints from `repo.roboflow.com`. On 2026-11-27 that host served a TLS
certificate whose `notBefore` was 2026-11-28, so every download failed certificate verification.
We did not bypass verification; the Hugging Face repos are Roboflow's own, carry the same
Apache-2.0 licence and were verified end to end (both models detect the test dog at score 0.97).
The exporter freezes the backbone's interpolated position embeddings for the static resolution,
because transformers re-interpolates them with antialiased bicubic resize when tracing and ONNX
has no such op (rfdetr's own export mode does the same).

## YAMNet (audio, phase 3)

### YAMNet

- **File:** `models/yamnet.onnx`
- **Source:** Google's YAMNet (MobileNet v1 audio event classifier trained on AudioSet, 521
  classes). Code and class map: https://github.com/tensorflow/models/tree/c14bf9ad91962cf189f9f58db2132c06247fcd53/research/audioset/yamnet
  (`yamnet.py`, `params.py`, `features.py`, `yamnet_class_map.csv`, commit
  `c14bf9ad91962cf189f9f58db2132c06247fcd53`). Weights: https://storage.googleapis.com/audioset/yamnet.h5
  (the official download linked from that README; 15296092 bytes, sha256
  `13c3308955bbfaef262f175ac9c40e47b134573a93984f009220dd7cc12a1744`). The exporter checks the
  sha256 of all five files.
- **Licence:** Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0, for the code, the
  weights and the class map (tensorflow/models is Apache-2.0). `crates/dd-audio/data/yamnet_class_map.csv`
  is that class map, copied unchanged.
- **Export command:** `uv run --project tools/export-yamnet python tools/export-yamnet/export.py`
  (it also copies the class map into `crates/dd-audio/data/`). Then refresh the reference scores
  with `uv run --project tools/audio-reference --frozen --extra model python tools/audio-reference/score_fixtures.py`.
- **Input:** `patches`, shape `[N, 96, 64]`, dtype `float32`, dynamic batch `N`. Each patch is
  96 frames x 64 bands of log-mel: 16 kHz mono, 25 ms periodic-Hann frames every 10 ms, 512-point
  FFT magnitude, 64 HTK mel bands 125 to 7500 Hz, `ln(mel + 0.001)`. Patches start every 48
  frames (0.48 s). The waveform front end is **not** in the model; it is computed in Rust
  (`crates/dd-audio/src/dsp`) and specified by `tools/audio-reference/yamnet_mel.py`.
- **Outputs:**
  - `scores`: `[N, 521]` float32, sigmoid already applied (multi-label). The index is the row
    of `yamnet_class_map.csv` (header `index,mid,display_name`). Dog classes: 69 Dog
    `/m/0bt9lr`, 70 Bark `/m/05tny_`, 71 Yip `/m/07r_k2n`, 72 Howl `/m/07qf0zm`, 73 Bow-wow
    `/m/07rc7d9`, 74 Growling `/m/0ghcn6`, 75 Whimper (dog) `/t/dd00136`.
  - `embeddings`: `[N, 1024]` float32, the global-average-pooled features before the classifier
    (input of the optional bark head).
- **Opset:** 17
- **Checks:** ONNX Runtime vs Keras on 16 random patches: max abs 2.6e-6 (scores) and 4.5e-6
  (embeddings). ONNX on the numpy front end vs the official `yamnet_frames_model` on the 13
  synthetic fixtures: max abs 7.8e-5 (table in `tools/audio-reference/README.md`).
- **sha256:** `22e2ca3fc62e6de923f748e2a5828e3d5bd0efc9082a191d77d04d14ffa0cfd0`
- **Size:** 14.9 MB (14938294 bytes). The export is byte-for-byte reproducible with the pinned
  lock file.
- **Date added:** 2026-12-04

## DINOv2-S (dog identity embeddings, phase 4)

### DINOv2-S

- **File:** `models/dinov2-s.onnx`
- **Source:** Meta's DINOv2 ViT-S/14 image encoder, self-supervised (no labels), as published by
  Meta on Hugging Face: https://huggingface.co/facebook/dinov2-small, commit
  `ed25f3a31f01632728cabb09d1542f84ab7b0056` (2023-09-06). The exporter downloads only
  `config.json` (547 bytes, sha256
  `1809f83e3bdb1609a501a610ad4a742f4fd8ae44d72ca4aa0df52d1f2ac8628d`) and `model.safetensors`
  (88249960 bytes, sha256 `ae1e99fcefd534ed978cdeb8326f08030c96e28b7a81ffcbc98a857c84d14be1`) at
  that commit and checks both hashes; no remote code runs.
- **Licence:** Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0, for the code and the
  weights (the model card's licence; Meta relicensed DINOv2 code and weights from CC-BY-NC to
  Apache-2.0 in August 2023).
- **Export command:** `uv run --project tools/export-dinov2 python tools/export-dinov2/export.py`
  (it also writes the Rust parity fixture `crates/dd-vision/tests/fixtures/dinov2_reference.json`).
- **Input:** `pixel_values`, shape `[1, 3, 224, 224]`, dtype `float32`, layout NCHW, colour order
  RGB, normalisation /255 then ImageNet mean `[0.485, 0.456, 0.406]` / std
  `[0.229, 0.224, 0.225]` (dd-vision `preprocess::MEAN`/`STD`). Batch is static 1. Resize policy:
  the detection box plus 5 % margin, letterboxed (aspect kept) onto a 224 x 224 mean-grey canvas
  (`crates/dd-vision/src/embed/crop.rs`).
- **Outputs:** `embedding`: `[1, 384]` float32, Hugging Face `pooler_output` (the CLS token after
  the final LayerNorm). Not normalised; dd-vision L2-normalises it, and identity matching uses
  cosine similarity of the normalised vectors.
- **Opset:** 17. The position embeddings are interpolated for the 16 x 16 patch grid once at
  export and baked in as a constant (no `Resize` op in the graph).
- **Checks:** ONNX Runtime (CPU) vs PyTorch on three synthetic images (integer recipes in
  `export.py`, no photos): max abs 3.45e-5.
- **sha256:** `94cdb0269ffe47a00758ce59b8f1b2bf59116f0aa64fedbbac1ded6e497b48b8`
- **Size:** 86.6 MB (86629827 bytes). Two exports with the pinned lock file were byte-for-byte
  identical.
- **Date added:** 2026-12-04
- **At run time:** `analytics.embed_model` (default `<data_dir>/models/dinov2-s.onnx`) and
  `analytics.embed_model_sha256` (default `DINOV2_S_SHA256` in
  `packages/shared/src/server-config.ts`, the sha256 above). The daemon checks the hash when it
  loads the model; on a mismatch it runs without embeddings and the health page shows the
  embedder as `error`. A missing file shows it as `no_model`; detection is not affected either
  way.
- **Posture head (optional):** `tools/posture-head` trains a softmax head over these embeddings
  from the user's own posture labels (`models/posture-head.json`, gitignored, not listed here).

## At run time: location and hash checks

`dd-daemon` (phase 2) runs RF-DETR N. RF-DETR S is not wired up: dd-ingest scales every frame
to RF-DETR N's 384 x 384 (`FRAME_WIDTH`/`FRAME_HEIGHT` in `crates/dd-ingest/src/frame.rs`), so
using S would need a code change, not just config.

- **Location:** `analytics.model` in the server config, default
  `<data_dir>/models/rfdetr-n.onnx`. `deploy/install.sh` copies `models/rfdetr-n.onnx` there
  (or the file given with `--model FILE`). The dev config uses `models/rfdetr-n.onnx` in place.
- **Expected hash:** `analytics.model_sha256`, default `RFDETR_N_SHA256` in
  `packages/shared/src/server-config.ts`. The same value is the RF-DETR N sha256 above and
  `model_sha256` in `config/server.example.yaml`; `deploy/test.sh` fails when the three differ.
- **Install check:** `install.sh` hashes the source before it builds anything and refuses a
  mismatch without writing a file. It then copies the model next to the destination, hashes the
  copy again and renames it into place (mode 0644). An installed model that already has the
  hash needs no source, so a checkout without the gitignored `.onnx` can still upgrade.
- **Start-up check:** the daemon hashes the file every time it starts. On a mismatch it keeps
  running without a detector and the health page shows analytics as `error`
  (`model hash mismatch: expected ..., got ...`). When the file is missing, the server does not
  start the daemon and shows analytics as `degraded`.
- **CoreML cache:** `<data_dir>/analytics/coreml-cache/<first 16 hex digits of the
  sha256>-ort-rc15/`, about 483 MB for RF-DETR N. The first start compiles it (about 32 s on an
  M4 Pro, while the CPU execution provider already analyses); later starts load it in about
  6 s. Another model or ort version gets its own directory, and the daemon deletes the other
  ones when it loads a model.

A re-export with a different hash means updating the sha256 in its section here,
`RFDETR_N_SHA256` and the example config together, then running `deploy/install.sh`.

## Template (copy one section per model)

### <Model name>

- **File:** `models/<file>.onnx`
- **Source:** <URL>, <commit, tag or package version>
- **Licence:** <SPDX id>, <link to the licence text>; notes on weights vs code if they differ
- **Export command:** `<command run from the repo root>`
- **Input:** shape `[1, 3, H, W]`, dtype `float32`, layout NCHW, colour order RGB,
  normalisation <e.g. /255 then ImageNet mean/std>, resize policy <letterbox or stretch>
- **Outputs:** <name: shape, dtype, meaning> for each output
- **sha256:** `<hash>`
- **Size:** <MB>
- **Date added:** <YYYY-MM-DD>

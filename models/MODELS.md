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

The sha256 is of the file the exporter wrote on the date shown (torch 2.15.0, transformers
5.25.1, see `tools/export-rfdetr/uv.lock`). A re-export with other library versions may produce
a different hash with the same behaviour; check outputs, not only hashes.

## Shared contract (both models)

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

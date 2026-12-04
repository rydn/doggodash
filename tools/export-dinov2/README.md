# export-dinov2

Offline tool (Python 3.12, managed by uv, every dependency pinned in `uv.lock`). It exports
Meta's DINOv2-S image encoder (`facebook/dinov2-small`, Apache-2.0) to ONNX for the dog identity
embedder in `crates/dd-vision` (`src/embed/dinov2.rs`). Nothing in the running system uses Python
or PyTorch.

```sh
# from the repo root; uv downloads Python 3.12 and the pinned deps on first run
uv run --project tools/export-dinov2 python tools/export-dinov2/export.py
```

It downloads, and checks against sha256 values pinned in `export.py`, two files of
[facebook/dinov2-small](https://huggingface.co/facebook/dinov2-small/tree/ed25f3a31f01632728cabb09d1542f84ab7b0056)
at commit `ed25f3a31f01632728cabb09d1542f84ab7b0056`: `config.json` and `model.safetensors`
(88 MB). Nothing else is fetched and no remote code runs. Downloads are cached in
`~/.cache/doggodash/export-dinov2/`.

The exporter loads the weights with transformers' `Dinov2Model` and exports only the
`pooler_output` (the CLS token after the final LayerNorm): input `pixel_values` `[1, 3, 224, 224]`
float32 (RGB, /255, ImageNet mean/std), output `embedding` `[1, 384]` float32, not normalised (the
Rust side L2-normalises). Batch is fixed at 1 and the opset is 17. DINOv2 resizes its position
embeddings from the 37 x 37 training grid to the 16 x 16 grid of a 224 input with bicubic
interpolation; the input size is fixed, so the exporter computes them once and bakes them in as
a constant (the graph has no `Resize` op, which it checks).

It then checks ONNX Runtime (CPU) against PyTorch on three synthetic images built from integer
recipes in `export.py` (a gradient, a checkerboard and rings; no photos), max abs difference
≤ 1e-4, writes `models/dinov2-s.onnx` (gitignored), and writes
`crates/dd-vision/tests/fixtures/dinov2_reference.json`: the model sha256, each image's recipe and
the sha256 of its RGB bytes, and the L2-normalised ONNX embeddings. The Rust parity test
regenerates the images from the recipes and compares. Last, it prints the I/O, size and sha256 for
`models/MODELS.md`.

`--out FILE` writes the model somewhere else. `--no-fixture` leaves the committed fixture alone.

After an export with a new sha256, update `models/MODELS.md`, `DINOV2_S_SHA256` in
`packages/shared/src/server-config.ts` and `config/server.example.yaml` together, and commit the
regenerated fixture.

## Notes

- On 2026-12-04 the export ran natively on macOS arm64 (uv 0.11.1, torch 2.15.0, transformers
  5.25.1) in about 25 s after the download, and two runs wrote byte-identical models and
  fixtures. Other library versions may produce a different hash with the same behaviour; check
  the outputs, not only the hash.
- The PyTorch exporter is the TorchScript one (`dynamo=False`), like `tools/export-rfdetr`.

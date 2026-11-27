# export-rfdetr

Offline tool (Python 3.12, managed by uv) that exports RF-DETR Nano and Small, the Apache-2.0
COCO-pretrained detectors, to ONNX for the Rust analytics daemon. Nothing in the running system
uses Python.

```sh
# from the repo root; uv downloads Python 3.12 and the pinned deps on first run
uv run --project tools/export-rfdetr python tools/export-rfdetr/export.py
```

It writes `models/rfdetr-n.onnx` (384x384) and `models/rfdetr-s.onnx` (512x512) with static
batch 1 and opset 17, and prints each file's I/O, size and sha256. Copy those into
`models/MODELS.md`. The `.onnx` files are gitignored. Takes about a minute on an M4 Pro after
the first download (around 2 GB of torch wheels plus about 120 MB of weights per model).

Flags: `--variant n|s` (repeatable; both by default), `--out <dir>` (default `models`),
`--source hf|rfdetr`. `hf` (default) loads Roboflow's official Hugging Face repos at a pinned
commit through transformers. `rfdetr` uses the `rfdetr` package's own exporter, which downloads
from `repo.roboflow.com`; that host had an invalid TLS certificate on 2026-11-27 (see
`models/MODELS.md`).

The output contract (input normalisation, output layout, class ids) is in `models/MODELS.md`.

# export-rtmpose

Offline tool (Python 3.12, managed by uv, every dependency pinned in `uv.lock`). It fetches
OpenMMLab's RTMPose-m AP-10K pose model (17 animal keypoints, Apache-2.0, trained on AP-10K,
CC-BY-4.0) as ONNX for the dog pose estimator in `crates/dd-vision` (`src/embed/pose.rs`).
Nothing in the running system uses Python.

```sh
# from the repo root; uv downloads Python 3.12 and the pinned deps on first run
uv run --project tools/export-rtmpose python tools/export-rtmpose/export.py
uv run --project tools/export-rtmpose --frozen pytest -q tools/export-rtmpose   # offline tests
```

It downloads one file, OpenMMLab's ONNX SDK zip for `rtmpose-m_simcc-ap10k` (50.7 MB, the "onnx"
link in mmpose's `projects/rtmpose/README.md`), and checks the sha256 of the zip and of the
`end2end.onnx` inside it against the values pinned in `export.py`. No PyTorch, no mmpose, no
remote code. The download is cached in `~/.cache/doggodash/export-rtmpose/`.

OpenMMLab's graph is kept as it is (opset 11). The tool pins the dynamic batch axis to 1 and the
keypoint axis to 17, re-infers the intermediate shapes, adds a doc string and metadata (source,
licence, keypoint order), runs the ONNX checker and writes `models/rtmpose-m-ap10k.onnx`
(gitignored) with deterministic serialisation: input `input` `[1, 3, 256, 256]` float32 (RGB,
`(v - mean) / std` on 0..255, mean `[123.675, 116.28, 103.53]`, std `[58.395, 57.12, 57.375]`),
outputs `simcc_x` and `simcc_y` `[1, 17, 512]` float32 (SimCC, split ratio 2.0).

It then checks with ONNX Runtime (CPU) that the pinned model has exactly that I/O and matches the
original on four synthetic images built from integer recipes in `export.py` (gradient,
checkerboard, rings and a crude four-legged silhouette; no photos): max abs <= 1e-4 and the same
argmax per keypoint. It writes `crates/dd-vision/tests/fixtures/rtmpose_reference.json` for the
Rust parity test: the model sha256, each image's recipe and the sha256 of its RGB bytes, and per
keypoint the SimCC argmax and maximum, the decoded keypoint `[x, y, score]` (model-input pixels,
`argmax / 2`, score `min(maxX, maxY)`) and the raw outputs at every 32nd bin. Last, it prints the
I/O, size and sha256 for `models/MODELS.md`.

`--out FILE` writes the model somewhere else. `--no-fixture` leaves the committed fixture alone.

After an export with a new sha256, update `models/MODELS.md`, `RTMPOSE_M_AP10K_SHA256` in
`packages/shared/src/server-config.ts` and `config/server.example.yaml` together, and commit the
regenerated fixture.

## Fallback: export from the checkpoint

Only if the zip disappears or stops matching its sha256. The PyTorch checkpoint it was exported
from is pinned in `export.py` (`PTH_URL`, `PTH_SHA256`, 54.7 MB) and in `models/MODELS.md`.
Export it with mmdeploy's `tools/deploy.py` using
`configs/mmpose/pose-detection_simcc_onnxruntime_dynamic.py` and mmpose's
`projects/rtmpose/rtmpose/animal_2d_keypoint/rtmpose-m_8xb64-210e_ap10k-256x256.py`
(mmpose 1.x, mmcv 2.x, a torch those support; opset 11 to match), keeping the input and output
names `input`, `simcc_x`, `simcc_y`. Then point this tool at the result: replace `ZIP_URL`,
`ZIP_SHA256`, `ZIP_MEMBER` and `MEMBER_SHA256` (or read the file directly), rerun it, and check
the fixture's argmax values against the old fixture. mmcv has no wheels for current torch on
macOS arm64, which is why the published ONNX is the preferred path; this fallback has not been
needed or run.

## Notes

- On 2026-12-07 the tool ran natively on macOS arm64 (uv 0.11.1, onnx 1.23.2, onnxruntime
  1.32.0) in a few seconds after the download; two runs wrote byte-identical models and fixtures.
- The fixture's ONNX Runtime outputs are from one intra-op thread (deterministic reductions).

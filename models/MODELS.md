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
| RTMPose-m AP-10K | `models/rtmpose-m-ap10k.onnx` | Apache-2.0 (trained on AP-10K, CC-BY-4.0) | [OpenMMLab ONNX SDK zip](https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/rtmpose-m_simcc-ap10k_pt-aic-coco_210e-256x256-7a041aa1_20230206.zip) `2d754453…87f0` | `8494d535…209a` | 54.5 MB | 2026-12-07 |
| Qwen3-VL-2B-Instruct Q4_K_M + mmproj F16 | `models/vlm/*.gguf` | Apache-2.0 | [Qwen/Qwen3-VL-2B-Instruct-GGUF](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/tree/52d6c8ffea26cc873ac5ad116f8631268d7eb503) @ `52d6c8ff` | `089d75c5…c2ae`, `c3d5afbe…aea5` | 1107.4 + 819.4 MB | 2026-12-07 |
| SmolVLM2-2.2B-Instruct Q4_K_M + mmproj f16 (alternative) | `models/vlm/*.gguf` | Apache-2.0 | [ggml-org/SmolVLM2-2.2B-Instruct-GGUF](https://huggingface.co/ggml-org/SmolVLM2-2.2B-Instruct-GGUF/tree/1bc3c9f74ceafd4c8d4411cc9cf188bba3798f91) @ `1bc3c9f7` | `0cf76814…4f58`, `db9a3a16…14ac4` | 1112.6 + 872.3 MB | 2026-12-07 |
| llama.cpp `llama-server` (runtime, not a model) | `models/vlm/llama-b13040-bin-macos-arm64.tar.gz` | MIT | [ggml-org/llama.cpp release b13040](https://github.com/ggml-org/llama.cpp/releases/tag/b13040) | `49ea891c…b01e` | 17.2 MB | 2026-12-07 |
| llama.cpp `llama-server`, Linux x64 Vulkan (runtime, not a model) | `models/vlm/llama-b13040-bin-ubuntu-vulkan-x64.tar.gz` | MIT | [ggml-org/llama.cpp release b13040](https://github.com/ggml-org/llama.cpp/releases/tag/b13040) | `e6c62075…0f16` | 36.6 MB | 2026-12-22 |
| ONNX Runtime 1.31.0 CUDA 12 + CUDA 12.9 / cuDNN 9.10.2.21 libraries (runtime, not a model; Linux NVIDIA) | `models/cuda/` → `<data dir>/lib/cuda` | MIT (ONNX Runtime); NVIDIA proprietary (CUDA EULA, cuDNN SLA), downloaded by the user, never redistributed | [microsoft/onnxruntime v1.31.0](https://github.com/microsoft/onnxruntime/releases/tag/v1.31.0) + NVIDIA PyPI wheels | manifest `c46a9b22…0050` | 2.1 GB download, 3.0 GB extracted | 2026-12-22 |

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

## RTMPose-m AP-10K (dog pose keypoints, phase 6)

### RTMPose-m AP-10K

- **File:** `models/rtmpose-m-ap10k.onnx`
- **Source:** OpenMMLab's own ONNX export of RTMPose-m trained on AP-10K (the "onnx" link of the
  RTMPose-m AP-10K row in mmpose `projects/rtmpose/README.md` at tag `v1.3.2`, commit
  `5408bc76f5b848cf925a0d1857899011d8c5b497`):
  https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/rtmpose-m_simcc-ap10k_pt-aic-coco_210e-256x256-7a041aa1_20230206.zip
  (50709303 bytes, sha256 `2d75445331cf2f21d6e164430f96ffa765cd874872965ae1736932dda03987f0`;
  member `20230831/rtmpose_onnx/rtmpose-m_simcc-ap10k_pt-aic-coco_210e-256x256-7a041aa1_20230206/end2end.onnx`,
  54478120 bytes, sha256 `1cfd1c86e0d9e5d5f95178bcd95ee9a4e8386a624cd3c57519f27ff58cac7f28`,
  exported by mmdeploy 1.2.0 from mmpose 1.1.0, opset 11). It was exported from the checkpoint
  https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/rtmpose-m_simcc-ap10k_pt-aic-coco_210e-256x256-7a041aa1_20230206.pth
  (54721413 bytes, sha256 `896e3665d849ef7eb9b6ec0995955796cc9810f024fa0aa0bdc18acb0d68bf52`),
  config `rtmpose-m_8xb64-210e_ap10k-256x256.py`; the tool does not download it (fallback only,
  see `tools/export-rtmpose/README.md`). The exporter checks both sha256s; no remote code runs.
- **Licence:**
  - Code and weights: Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0 (open-mmlab/mmpose
    is Apache-2.0 and publishes the model zoo weights under the repository licence).
  - Fine-tuning data: AP-10K (https://github.com/AlexTheBad/AP-10K, commit
    `181b1a04755e4dc6fe5616ef7a88496f47bfe228`), CC-BY-4.0 ("The dataset follows CC-BY-4.0
    license", README and repo licence). Attribution: Yu et al., "AP-10K: A Benchmark for Animal
    Pose Estimation in the Wild", NeurIPS 2021 Datasets and Benchmarks.
  - Pre-training data (`pt-aic-coco`): COCO keypoints (annotations CC-BY-4.0; images under their
    Flickr terms) and AI Challenger keypoints (distributed for research; its terms were not
    re-checked here). Neither dataset is used or redistributed by DoggoDash, only the weights
    OpenMMLab trained on them. The weights themselves carry no
    non-commercial term; DoggoDash is personal, non-commercial use either way (memory
    `architecture/rust-daemon-and-models`), so this is acceptable. Recheck before any
    commercial use.
- **Export command:** `uv run --project tools/export-rtmpose python tools/export-rtmpose/export.py`
  (it also writes the Rust parity fixture `crates/dd-vision/tests/fixtures/rtmpose_reference.json`).
  The graph is OpenMMLab's, unchanged; the tool pins the batch axis to 1 and the keypoint axis to
  17, re-infers shapes, adds a doc string and metadata (source, licence, keypoint order) and
  writes it with deterministic serialisation.
- **Input:** `input`, shape `[1, 3, 256, 256]`, dtype `float32`, layout NCHW, colour order RGB,
  normalisation `(v - mean) / std` on 0..255 with mean `[123.675, 116.28, 103.53]` and std
  `[58.395, 57.12, 57.375]` (ImageNet mean/std x 255). Resize policy (mmpose top-down): the
  detection box padded x1.25 and expanded to aspect 1:1 around its centre, affine-warped to
  256 x 256.
- **Outputs:** `simcc_x` and `simcc_y`: `[1, 17, 512]` float32, SimCC logits per keypoint along x
  and y, split ratio 2.0 (512 bins over 256 px). Decode (mmpose `get_simcc_maximum`, no softmax):
  `x = argmax(simcc_x[k]) / 2`, `y = argmax(simcc_y[k]) / 2` in model-input pixels, score
  `min(max simcc_x[k], max simcc_y[k])`; a score <= 0 is an invalid keypoint. Keypoint order
  (AP-10K): 0 left eye, 1 right eye, 2 nose, 3 neck, 4 tail root, 5 left shoulder, 6 left elbow,
  7 left front paw, 8 right shoulder, 9 right elbow, 10 right front paw, 11 left hip, 12 left knee,
  13 left back paw, 14 right hip, 15 right knee, 16 right back paw.
- **Opset:** 11 (as published).
- **Checks:** the pinned model vs OpenMMLab's original on four synthetic images (integer recipes
  in `export.py`, no photos): max abs 3.7e-6, identical argmax (ONNX Runtime picks other kernels
  for static shapes, so the outputs are not bit-identical). Accuracy as published: AP 72.2 on the
  AP-10K validation set.
- **sha256:** `8494d535dcd788c5586459d226306a24524ac0b75e3b09865aa6d1148013209a`
- **Size:** 54.5 MB (54477934 bytes). Two runs (onnx 1.23.2, onnxruntime 1.32.0,
  `tools/export-rtmpose/uv.lock`) wrote byte-identical models and fixtures.
- **Date added:** 2026-12-07
- **At run time:** the same sha256 is `RTMPOSE_M_AP10K_SHA256` in
  `packages/shared/src/server-config.ts` (read by `rtmpose_sha256` in `deploy/lib/common.sh`)
  and the pose model hash in `config/server.example.yaml`; update all three together after a
  re-export.

## VLM captions (phase 6)

The caption model runs in llama.cpp's `llama-server`, a supervised native process (Node never
runs a model). Fetch everything with
`uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py` (default Qwen3-VL-2B plus the
llama.cpp archive; `--model smolvlm2-2.2b` for the alternative). It downloads only the URLs
below, by exact commit or release tag, checks size and sha256 before a file is renamed into
`models/vlm/` (gitignored; the tool also writes `models/vlm/.gitignore` with `*`), and checks the
llama.cpp archive unpacks safely and contains `llama-server`. Each sha256 below was verified by a
complete download on the date shown. Qwen2.5-VL-3B stays rejected (Qwen research licence).
Qwen3-VL-4B-Instruct (Apache-2.0) is allowed when RAM permits but is not pinned yet.

### Qwen3-VL-2B-Instruct (default)

- **Files:** `models/vlm/Qwen3VL-2B-Instruct-Q4_K_M.gguf` (language model) and
  `models/vlm/mmproj-Qwen3VL-2B-Instruct-F16.gguf` (vision projector)
- **Source:** Qwen's official GGUF repo
  https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF, commit
  `52d6c8ffea26cc873ac5ad116f8631268d7eb503` (2025-11-01), converted from
  https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct, commit
  `89644892e4d85e24eaac8bacfd4f463576704203`.
- **Licence:** Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0 (`license: apache-2.0` in
  the model cards of both repos at those commits).
- **sha256:** model `089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae`;
  mmproj `c3d5afbef5287953acd57b4043d2269456e5761a4eaccb3b71b062996970aea5`
- **Size:** 1107.4 MB (1107409952 bytes) + 819.4 MB (819394848 bytes)
- **Date added:** 2026-12-07

### SmolVLM2-2.2B-Instruct (alternative, benchmarked in T12)

- **Files:** `models/vlm/SmolVLM2-2.2B-Instruct-Q4_K_M.gguf` and
  `models/vlm/mmproj-SmolVLM2-2.2B-Instruct-f16.gguf`
- **Source:** ggml-org's GGUF conversion https://huggingface.co/ggml-org/SmolVLM2-2.2B-Instruct-GGUF,
  commit `1bc3c9f74ceafd4c8d4411cc9cf188bba3798f91` (2025-04-30), of
  https://huggingface.co/HuggingFaceTB/SmolVLM2-2.2B-Instruct (commit
  `be92141c8d0ceb98596a923c308ac2bbb4a7c466`).
- **Licence:** Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0 ("We release the SmolVLM2
  checkpoints under the Apache 2.0 license", HuggingFaceTB model card; `license: apache-2.0` on
  the GGUF repo).
- **sha256:** model `0cf76814555b8665149075b74ab6b5c1d428ea1d3d01c1918c12012e8d7c9f58`;
  mmproj `db9a3a1648cab1ebc3af4a2b0c8145dd8faebf6f7dd7b16e7dc1842229f14ac4`
- **Size:** 1112.6 MB (1112602656 bytes) + 872.3 MB (872303680 bytes)
- **Date added:** 2026-12-07

### llama.cpp `llama-server` (runtime)

- **File:** `models/vlm/llama-b13040-bin-macos-arm64.tar.gz`, installed by
  `deploy/install.sh --vlm-server FILE`
- **Source:** https://github.com/ggml-org/llama.cpp/releases/tag/b13040 (commit
  `0c602eb629d974b6aa6642bb83a98a49a2a172c3`, 2026-12-06), asset
  `llama-b13040-bin-macos-arm64.tar.gz` (macOS arm64, Metal). The sha256 equals GitHub's asset
  digest. `LLAMA_CPP_TAG` and `LLAMA_CPP_MACOS_ARM64_SHA256` in `deploy/lib/common.sh` hold the
  same pin (the fetch-vlm tests check that they agree).
- **Licence:** MIT (`LICENSE` in the archive and the repository).
- **sha256:** `49ea891c8a91bafe9146efdeb2f974cd9c3531d0ea8612a87270cee893c3b01e`
- **Size:** 17.2 MB (17195285 bytes)
- **Date added:** 2026-12-07

### llama.cpp `llama-server`, Linux x64 Vulkan (runtime)

- **File:** `models/vlm/llama-b13040-bin-ubuntu-vulkan-x64.tar.gz` (tools/fetch-vlm picks it on
  a Linux x64 host, or `--llama-build ubuntu-vulkan-x64`), installed by
  `deploy/linux/install.sh --vlm-server FILE`
- **Source:** the same release as the macOS build above, asset
  `llama-b13040-bin-ubuntu-vulkan-x64.tar.gz` (Linux x86_64, Vulkan; on an NVIDIA GPU through the
  driver's Vulkan ICD, no CUDA toolkit). The sha256 equals GitHub's asset digest and was checked
  against a download. `LLAMA_CPP_UBUNTU_VULKAN_X64_SHA256` in `deploy/lib/common.sh` holds it
  (`LLAMA_CPP_ARCHIVE_SHA256` there is the archive of the host the script runs on).
- **Layout:** one `llama-b13040/` directory like the macOS archive: `llama-server` and its
  `lib*.so*` siblings (version symlinks inside the directory), every ELF with `RUNPATH $ORIGIN`,
  so `<data dir>/bin/llama-server` (a symlink) needs no `LD_LIBRARY_PATH`. ggml loads its
  backends (`libggml-vulkan.so`, `libggml-cpu-<cpu>.so`) at run time. System libraries it needs:
  `libvulkan.so.1` (libvulkan1), `libgomp.so.1` (libgomp1), `libssl.so.3` / `libcrypto.so.3`,
  `libstdc++`; `deploy/linux/install.sh` refuses the install (ldd) when one is missing.
- **Licence:** MIT (`LICENSE` in the archive and the repository).
- **sha256:** `e6c620757a8b2dca87356d082215153cd5517492f5cd405a184d9f1e3c1e0f16`
- **Size:** 36.6 MB (36594972 bytes)
- **Date added:** 2026-12-22

## CUDA runtime (Linux, NVIDIA GPU; dd-daemon `cuda` feature)

Not a model: the ONNX Runtime build and NVIDIA libraries a `dd-daemon` built with
`--features cuda` loads to run every model on the GPU (`deploy/README.md`, NVIDIA GPU).
`tools/fetch-cuda` downloads them (pins, sizes and hashes in `tools/fetch-cuda/fetch.py`) and
extracts only the shared libraries into `models/cuda/lib/` (gitignored) with a
`MANIFEST.sha256`; `deploy/linux/install.sh --cuda-libs` installs that directory as
`<data dir>/lib/cuda`.

- **Why these versions:** ort 2.0.0-rc.15 targets ONNX Runtime 1.31 (`api-31`), and pyke's
  Linux GPU build of it is CUDA 13 only. CUDA 13 has no kernels for Pascal (compute capability
  6.x, e.g. a GTX 1050 Ti: onnxruntime-gpu 1.32 fails with `CUBLAS failure 8`), and cuDNN 9.11+
  dropped Pascal too (9.29 fails the first Conv with `CUDNN_STATUS_EXECUTION_FAILED_CUDART`).
  Microsoft's CUDA 12 build of 1.31.0 has sm_61 kernels and works with the CUDA 12.9 libraries
  and cuDNN 9.10.2.21 (checked on a GTX 1050 Ti with driver 580: all four models, outputs within
  1.1e-4 of the CPU).
- **ONNX Runtime 1.31.0, CUDA 12:**
  `onnxruntime-linux-x64-gpu_cuda12-1.31.0.tgz` from the GitHub release (sha256 = GitHub's asset
  digest, `62d3af5269af2143b5d37494337573f1ffb8885f3ad7477ae0cb1cc79c8dedfd`, 450228883 bytes);
  `libonnxruntime.so.1.31.0` and its shared and CUDA providers are used. MIT.
- **NVIDIA wheels (PyPI, sha256 = PyPI's digest):** `nvidia-cuda-runtime-cu12` 12.9.79,
  `nvidia-cublas-cu12` 12.9.3.13, `nvidia-curand-cu12` 10.3.10.19, `nvidia-cufft-cu12` 11.4.1.4,
  `nvidia-cuda-nvrtc-cu12` 12.9.86, `nvidia-cudnn-cu12` 9.10.2.21. NVIDIA proprietary licences
  (CUDA Toolkit EULA, cuDNN Software License Agreement): the tool downloads them from PyPI onto
  the user's own machine for its own use; this repository never contains or redistributes them.
- **Pinned set:** the extraction is deterministic, so the manifest's sha256 pins every file:
  `CUDA_LIBS_MANIFEST_SHA256` in `deploy/lib/common.sh`,
  `c46a9b2274d8ae1efd84e8ec0296ee3e0d20e23f29cac1078f1a3a5247360050` (versions in
  `<dir>/VERSION`: ONNX Runtime 1.31.0, cuDNN 9.10.2.21). The installer refuses a set whose
  manifest or any file differs; `deploy/test.sh` checks that the pins here, in
  `deploy/lib/common.sh` and in `tools/fetch-cuda` agree.
- **Load:** the daemon opens `<lib dir>/libonnxruntime.so` and preloads `libcudart.so.12`,
  `libcublasLt.so.12`, `libcublas.so.12`, `libcurand.so.10`, `libcufft.so.11` and
  `libcudnn.so.9` from the same directory (cuDNN finds its sub-libraries next to itself), so no
  `LD_LIBRARY_PATH`. Needs the NVIDIA driver (580+ for CUDA 12.9), no CUDA toolkit.
- **Date added:** 2026-12-22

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

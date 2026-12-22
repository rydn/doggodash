# fetch-cuda

Offline tool (Python 3.12 standard library, managed by uv; pytest for its tests). It downloads the
pinned ONNX Runtime CUDA 12 build and the NVIDIA CUDA 12 / cuDNN 9 runtime libraries that
dd-daemon's CUDA execution provider needs on a Linux x86_64 NVIDIA host, verifies them, and
extracts only the needed shared libraries into one flat directory. Output goes to `models/cuda/`
(gitignored, and the tool writes `models/cuda/.gitignore` with `*` as a second guard):
archives in `models/cuda/downloads/`, libraries in `models/cuda/lib/`.

| Key | Download | Extracted |
| --- | --- | --- |
| `onnxruntime` | `onnxruntime-linux-x64-gpu_cuda12-1.31.0.tgz` (GitHub release `v1.31.0`) | `libonnxruntime.so.1.31.0` (+ `libonnxruntime.so.1`, `libonnxruntime.so` symlinks), `libonnxruntime_providers_shared.so`, `libonnxruntime_providers_cuda.so`, `LICENSE-onnxruntime`, `ThirdPartyNotices-onnxruntime.txt` |
| `cuda-runtime` | `nvidia_cuda_runtime_cu12` 12.9.79 | `libcudart.so.12` |
| `cublas` | `nvidia_cublas_cu12` 12.9.3.13 | `libcublas.so.12`, `libcublasLt.so.12` |
| `curand` | `nvidia_curand_cu12` 10.3.10.19 | `libcurand.so.10` |
| `cufft` | `nvidia_cufft_cu12` 11.4.1.4 | `libcufft.so.11` |
| `nvrtc` | `nvidia_cuda_nvrtc_cu12` 12.9.86 | `libnvrtc.so.12`, `libnvrtc-builtins.so.12.9` |
| `cudnn` | `nvidia_cudnn_cu12` 9.10.2.21 | `libcudnn.so.9` and its `adv`, `cnn`, `engines_precompiled`, `engines_runtime_compiled`, `graph`, `heuristic`, `ops` sub-libraries |

The NVIDIA files are PyPI wheels (x86_64 manylinux); each wheel's licence file is extracted as
`LICENSE-<project>.txt` when present. About 2.1 GB is downloaded in all.

Why these versions: pyke's ort binaries for ort 2.0.0-rc.15 (ONNX Runtime 1.31) ship only a CUDA
13 Linux GPU build, and CUDA 13 dropped Pascal (compute capability 6.x, e.g. GTX 10xx). cuDNN
9.11+ dropped Pascal too (measured: 9.29 fails with `CUDNN_STATUS_EXECUTION_FAILED_CUDART` on a
GTX 1050 Ti, 9.10.2.21 works). Microsoft's CUDA 12 build of ONNX Runtime 1.31.0 includes sm_61
kernels.

```sh
# from the repo root
uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py                     # download + extract
uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py --limit-rate 3M     # cap the average rate
uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py --no-extract        # download + verify only
uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py --list              # print the pins
uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py --downloads DIR --out DIR
uv run --project tools/fetch-cuda --frozen pytest -q tools/fetch-cuda                  # offline tests
deploy/linux/install.sh --cuda-libs models/cuda/lib                                    # install them
```

Every URL, size and sha256 is pinned in `fetch.py` (`PINS`, with `ORT_VERSION` and
`CUDNN_VERSION`). A download streams to `<name>.part` and is renamed into place only when size and
sha256 match; a mismatch deletes the partial file and fails. An interrupted download keeps its
`.part`, and the next run resumes it with an HTTP `Range` request (starting again from zero when
the server answers with the whole file). A file already present with the right hash is not
downloaded again; one with the wrong hash is replaced.

`--limit-rate` (bytes per second; `k` = 1024, `M` = 1024²) keeps the average download rate under a
cap. Use it on a host whose link is shared with live camera streams: on a 100 Mbit link (about
12 MB/s) something like `--limit-rate 3M` leaves room for the cameras.

Extraction takes only the listed archive members, matched by exact path and written under names
from `fetch.py` (never from the archive), and refuses a wanted member that is a symlink, hard link
or anything but a regular file, or appears twice. Files are written mode 0644. The directory is
built as `<out>.tmp` and swapped into place when complete, so a half-extracted directory is never
used. It holds `MANIFEST.sha256` (`sha256sum -c` format, every extracted file, sorted) and
`VERSION` (one `name version` line per pin); the installer checks the manifest.

The libraries are for Linux x86_64; the tool itself (and its tests, and `--list`) runs anywhere,
so they can be fetched on one machine and copied to the host.

## Licences

ONNX Runtime is MIT (Microsoft); its licence and third-party notices are extracted alongside it.
The NVIDIA libraries are under NVIDIA's proprietary licences (the CUDA Toolkit EULA and the cuDNN
Software License Agreement). This tool only downloads them from PyPI onto your own machine for
your own use; the repository never contains or redistributes them. Read those licences before
using the libraries.

When changing a pin, update `fetch.py` (and, if `deploy/lib/common.sh` pins `ORT_CUDA_VERSION` or
`CUDNN_VERSION`, those too); the tests fail when they disagree.

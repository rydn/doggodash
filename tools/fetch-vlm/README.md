# fetch-vlm

Offline tool (Python 3.12 standard library, managed by uv; pytest for its tests). It downloads the
pinned files the VLM captions need into `models/vlm/` (gitignored, and the tool writes
`models/vlm/.gitignore` with `*` as a second guard):

| Key | Files | Pinned by |
| --- | --- | --- |
| `qwen3-vl-2b` (default) | `Qwen3VL-2B-Instruct-Q4_K_M.gguf`, `mmproj-Qwen3VL-2B-Instruct-F16.gguf` | [Qwen/Qwen3-VL-2B-Instruct-GGUF](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF) commit `52d6c8ff…` |
| `smolvlm2-2.2b` | `SmolVLM2-2.2B-Instruct-Q4_K_M.gguf`, `mmproj-SmolVLM2-2.2B-Instruct-f16.gguf` | [ggml-org/SmolVLM2-2.2B-Instruct-GGUF](https://huggingface.co/ggml-org/SmolVLM2-2.2B-Instruct-GGUF) commit `1bc3c9f7…` |
| llama.cpp `macos-arm64` | `llama-b13040-bin-macos-arm64.tar.gz` (llama-server with Metal) | release tag `b13040` |
| llama.cpp `ubuntu-vulkan-x64` | `llama-b13040-bin-ubuntu-vulkan-x64.tar.gz` (llama-server with Vulkan) | release tag `b13040` |

The llama.cpp build is the host's: `ubuntu-vulkan-x64` on Linux x64, `macos-arm64` otherwise;
`--llama-build` picks another (to fetch on one machine for another).

```sh
# from the repo root
uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py                 # Qwen3-VL-2B + llama.cpp
uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py --model smolvlm2-2.2b --no-llama-server
uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py --list          # print the pins
uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py --model none --llama-build ubuntu-vulkan-x64
uv run --project tools/fetch-vlm --frozen pytest -q tools/fetch-vlm              # offline tests
```

Every URL is an exact Hugging Face commit or a GitHub release tag, with the size and sha256 pinned
in `fetch.py` (licences, sizes and hashes are in `models/MODELS.md`). A download streams to
`<name>.part`, is hashed on the way, and is renamed into place only when size and sha256 match; a
mismatch deletes the partial file and fails. A file already present with the right hash is kept.
GGUF files must start with the `GGUF` magic. The llama.cpp archive must unpack into one
`llama-b13040/` directory (no absolute paths, no `..`, symlinks only to siblings, no hard links)
and contain `llama-server`; it is not unpacked here, `deploy/install.sh --vlm-server FILE` (macOS)
or `deploy/linux/install.sh --vlm-server FILE` (Linux) installs it. No Hugging Face client and no
token: only the listed URLs are contacted.

When changing a pin, update `fetch.py`, `models/MODELS.md` and (for llama.cpp) `LLAMA_CPP_TAG`,
`LLAMA_CPP_MACOS_ARM64_SHA256` and `LLAMA_CPP_UBUNTU_VULKAN_X64_SHA256` in `deploy/lib/common.sh`;
the tests fail when they disagree.

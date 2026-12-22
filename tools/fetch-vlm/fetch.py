"""Download the pinned llama.cpp server build and VLM GGUF files for DoggoDash's captions.

Offline tooling only. Run from the repo root:

    uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py            # Qwen3-VL-2B + llama.cpp
    uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py --model smolvlm2-2.2b
    uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py --list

Every file is pinned by URL (Hugging Face files by exact commit, llama.cpp by release tag) and
sha256; a download is written to ``<name>.part``, hashed while it streams, and renamed into
place only when size and sha256 match. A file that is already there with the right hash is not
downloaded again. The llama.cpp archive is also checked to unpack safely (one top directory, no
absolute paths, no "..", symlinks only to siblings) and to contain ``llama-server``; it is not
unpacked here: ``deploy/install.sh --vlm-server FILE`` (macOS) or ``deploy/linux/install.sh
--vlm-server FILE`` (Linux) installs it. The llama.cpp build is this host's (``--llama-build``).

Output (gitignored): ``models/vlm/``, which also gets its own ``.gitignore`` of ``*``. Python's standard library only; no Hugging Face client and no
token, so nothing but the listed URLs is contacted.
"""

from __future__ import annotations

import argparse
import hashlib
import platform
import sys
import tarfile
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

REPO = Path(__file__).resolve().parents[2]
OUT = REPO / "models" / "vlm"


@dataclass(frozen=True)
class Pinned:
    name: str  # file name written under the output directory
    url: str
    sha256: str
    size: int


def hf(repo: str, revision: str, path: str, sha256: str, size: int) -> Pinned:
    return Pinned(path, f"https://huggingface.co/{repo}/resolve/{revision}/{path}", sha256, size)


# llama.cpp (MIT). Release tag b13040 = commit 0c602eb629d974b6aa6642bb83a98a49a2a172c3
# (2026-12-06); sha256 = GitHub's asset digest. One build per host the server supports for local
# captions (apps/server/src/vlm/platform.ts): macOS arm64 with Metal, Linux x64 with Vulkan.
LLAMA_CPP_TAG = "b13040"


def llama_release(build: str, sha256: str, size: int) -> Pinned:
    name = f"llama-{LLAMA_CPP_TAG}-bin-{build}.tar.gz"
    return Pinned(name, f"https://github.com/ggml-org/llama.cpp/releases/download/{LLAMA_CPP_TAG}/{name}", sha256, size)


LLAMA_CPP_BUILDS: dict[str, Pinned] = {
    "macos-arm64": llama_release(
        "macos-arm64", "49ea891c8a91bafe9146efdeb2f974cd9c3531d0ea8612a87270cee893c3b01e", 17195285
    ),
    "ubuntu-vulkan-x64": llama_release(
        "ubuntu-vulkan-x64", "e6c620757a8b2dca87356d082215153cd5517492f5cd405a184d9f1e3c1e0f16", 36594972
    ),
}


def host_llama_build(system: str | None = None, machine: str | None = None) -> str:
    """The llama.cpp build for this host: the Vulkan one on Linux x64, else the macOS arm64 one."""
    system = platform.system() if system is None else system
    machine = (platform.machine() if machine is None else machine).lower()
    return "ubuntu-vulkan-x64" if system == "Linux" and machine in ("x86_64", "amd64") else "macos-arm64"


# The macOS build (the default before Linux hosts were supported).
LLAMA_CPP = LLAMA_CPP_BUILDS["macos-arm64"]

QWEN_REPO = "Qwen/Qwen3-VL-2B-Instruct-GGUF"
QWEN_REVISION = "52d6c8ffea26cc873ac5ad116f8631268d7eb503"  # 2025-11-01, Apache-2.0
SMOL_REPO = "ggml-org/SmolVLM2-2.2B-Instruct-GGUF"
SMOL_REVISION = "1bc3c9f74ceafd4c8d4411cc9cf188bba3798f91"  # 2025-04-30, Apache-2.0

# Each model: the language model (Q4_K_M) and its vision projector (mmproj, F16).
MODELS: dict[str, dict[str, Pinned]] = {
    "qwen3-vl-2b": {
        "model": hf(
            QWEN_REPO,
            QWEN_REVISION,
            "Qwen3VL-2B-Instruct-Q4_K_M.gguf",
            "089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae",
            1107409952,
        ),
        "mmproj": hf(
            QWEN_REPO,
            QWEN_REVISION,
            "mmproj-Qwen3VL-2B-Instruct-F16.gguf",
            "c3d5afbef5287953acd57b4043d2269456e5761a4eaccb3b71b062996970aea5",
            819394848,
        ),
    },
    "smolvlm2-2.2b": {
        "model": hf(
            SMOL_REPO,
            SMOL_REVISION,
            "SmolVLM2-2.2B-Instruct-Q4_K_M.gguf",
            "0cf76814555b8665149075b74ab6b5c1d428ea1d3d01c1918c12012e8d7c9f58",
            1112602656,
        ),
        "mmproj": hf(
            SMOL_REPO,
            SMOL_REVISION,
            "mmproj-SmolVLM2-2.2B-Instruct-f16.gguf",
            "db9a3a1648cab1ebc3af4a2b0c8145dd8faebf6f7dd7b16e7dc1842229f14ac4",
            872303680,
        ),
    },
}
DEFAULT_MODEL = "qwen3-vl-2b"
GGUF_MAGIC = b"GGUF"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def is_current(path: Path, pin: Pinned) -> bool:
    return path.is_file() and path.stat().st_size == pin.size and sha256_file(path) == pin.sha256


def guard_out_dir(out_dir: Path) -> None:
    """Create out_dir with a ``.gitignore`` of ``*``: nothing fetched can be staged by accident,
    whatever the repository's own .gitignore says."""
    out_dir.mkdir(parents=True, exist_ok=True)
    ignore = out_dir / ".gitignore"
    if not ignore.exists():
        ignore.write_text("# Written by tools/fetch-vlm: downloaded models and binaries, never committed\n*\n")


def download(pin: Pinned, out_dir: Path, opener=urllib.request.urlopen) -> Path:
    """Fetch pin into out_dir/pin.name, verified; a matching file already there is kept."""
    dest = out_dir / pin.name
    if is_current(dest, pin):
        print(f"up to date: {dest}")
        return dest
    guard_out_dir(out_dir)
    part = dest.with_name(dest.name + ".part")
    print(f"downloading {pin.url} ({pin.size / 1e6:.1f} MB)")
    h, done, last = hashlib.sha256(), 0, time.monotonic()
    try:
        with opener(pin.url, timeout=300) as r, part.open("wb") as f:
            for chunk in iter(lambda: r.read(1 << 20), b""):
                done += len(chunk)
                if done > pin.size:
                    raise SystemExit(f"{pin.url} is larger than the pinned {pin.size} bytes")
                h.update(chunk)
                f.write(chunk)
                if time.monotonic() - last > 5:
                    last = time.monotonic()
                    print(f"  {done / 1e6:.0f} / {pin.size / 1e6:.0f} MB", flush=True)
        got = h.hexdigest()
        if done != pin.size or got != pin.sha256:
            raise SystemExit(
                f"verification failed for {pin.url}: expected {pin.size} bytes sha256 {pin.sha256}, "
                f"got {done} bytes sha256 {got}"
            )
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    part.replace(dest)
    print(f"verified {dest}")
    return dest


def check_gguf(path: Path) -> None:
    with path.open("rb") as f:
        if f.read(4) != GGUF_MAGIC:
            raise SystemExit(f"{path} is not a GGUF file")


def check_archive(path: Path, tag: str = LLAMA_CPP_TAG) -> str:
    """Refuse an archive that would unpack outside one top directory; returns llama-server's path."""
    top = f"llama-{tag}"
    server = None
    with tarfile.open(path, "r:gz") as tar:
        for m in tar.getmembers():
            p = PurePosixPath(m.name)
            if p.is_absolute() or ".." in p.parts or not p.parts or p.parts[0] != top:
                raise SystemExit(f"unsafe or unexpected path in {path.name}: {m.name}")
            if m.issym():
                target = PurePosixPath(m.linkname)
                if target.is_absolute() or len(target.parts) != 1 or target.name in ("", "..", "."):
                    raise SystemExit(f"symlink outside its directory in {path.name}: {m.name} -> {m.linkname}")
            elif m.islnk() or not (m.isfile() or m.isdir()):
                raise SystemExit(f"unexpected member type in {path.name}: {m.name}")
            if p == PurePosixPath(top, "llama-server") and m.isfile():
                server = m.name
    if server is None:
        raise SystemExit(f"{path.name} has no {top}/llama-server")
    return server


def pins_for(model: str | None, llama: bool, build: str = "macos-arm64") -> list[Pinned]:
    pins = [] if model is None else list(MODELS[model].values())
    return pins + ([LLAMA_CPP_BUILDS[build]] if llama else [])


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", choices=[*MODELS, "none"], default=DEFAULT_MODEL)
    ap.add_argument("--no-llama-server", action="store_true", help="skip the llama.cpp archive")
    ap.add_argument(
        "--llama-build",
        choices=list(LLAMA_CPP_BUILDS),
        default=host_llama_build(),
        help="llama.cpp build to fetch (default: this host's)",
    )
    ap.add_argument("--out", type=Path, default=OUT)
    ap.add_argument("--list", action="store_true", help="print the pinned files and exit")
    args = ap.parse_args(argv)

    model = None if args.model == "none" else args.model
    llama = LLAMA_CPP_BUILDS[args.llama_build]
    pins = pins_for(model, not args.no_llama_server, args.llama_build)
    if args.list:
        for pin in pins:
            print(f"{pin.name}\n  {pin.url}\n  {pin.size} bytes  sha256 {pin.sha256}")
        return 0

    for pin in pins:
        path = download(pin, args.out)
        if pin is llama:
            check_archive(path)
        else:
            check_gguf(path)
    print()
    if model is not None:
        m = MODELS[model]
        print(f"model  {args.out / m['model'].name}\n  sha256 {m['model'].sha256}")
        print(f"mmproj {args.out / m['mmproj'].name}\n  sha256 {m['mmproj'].sha256}")
    if not args.no_llama_server:
        install = "deploy/linux/install.sh" if args.llama_build.startswith("ubuntu-") else "deploy/install.sh"
        print(f"llama.cpp {args.out / llama.name}\n  sha256 {llama.sha256}")
        print(f"  install: {install} --vlm-server {args.out / llama.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

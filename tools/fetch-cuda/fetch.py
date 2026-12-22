"""Download the pinned CUDA 12 ONNX Runtime build and NVIDIA CUDA 12 / cuDNN 9 libraries for dd-daemon.

Offline tooling only, for a Linux x86_64 host with an NVIDIA GPU (Pascal and newer). Run from the
repo root:

    uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py
    uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py --limit-rate 3M
    uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py --list

Why these versions: pyke's ort binaries for ort 2.0.0-rc.15 (ONNX Runtime 1.31) ship only a CUDA
13 Linux GPU build, and CUDA 13 dropped Pascal (compute capability 6.x, e.g. GTX 10xx). cuDNN 9.11+
dropped Pascal too (measured: 9.29 fails with CUDNN_STATUS_EXECUTION_FAILED_CUDART on a GTX 1050
Ti, 9.10.2.21 works). Microsoft's CUDA 12 build of ONNX Runtime 1.31.0 includes sm_61 kernels. So:
ONNX Runtime 1.31.0 CUDA 12 from its GitHub release, and the CUDA 12.9 / cuDNN 9.10.2.21 runtime
libraries from NVIDIA's PyPI wheels.

Every file is pinned by URL, size and sha256. A download streams to ``<name>.part``; an existing
``.part`` is resumed with an HTTP Range request (restarted when the server ignores the range), and
it is kept when the download is interrupted so the next run continues. The file is renamed into
place only when size and sha256 match; a mismatch deletes the partial file and fails. A file
already present with the right hash is not downloaded again. ``--limit-rate`` caps the average
throughput, for a host whose link is shared with live camera streams.

Then only the listed shared libraries (and licence files) are extracted, by basename, into a
flat directory (default ``models/cuda/lib/``) with ``MANIFEST.sha256`` (``sha256sum -c`` format)
and ``VERSION``; ``deploy/linux/install.sh --cuda-libs DIR`` installs it. Archive paths are
never trusted and links are refused. The directory is built as ``<out>.tmp`` and swapped into
place, so a half-extracted directory is never used.

Output (gitignored): ``models/cuda/``, which also gets its own ``.gitignore`` of ``*``. Python's
standard library only, so nothing but the listed URLs is contacted.

Licences: ONNX Runtime is MIT. The NVIDIA libraries are under NVIDIA's proprietary licences
(CUDA Toolkit EULA, cuDNN Software License Agreement); this tool downloads them from PyPI onto the
user's own machine for their own use, and the repository never contains or redistributes them.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import platform
import re
import shutil
import stat
import sys
import tarfile
import time
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Callable

REPO = Path(__file__).resolve().parents[2]
ROOT = REPO / "models" / "cuda"
DOWNLOADS = ROOT / "downloads"
OUT = ROOT / "lib"

ORT_VERSION = "1.31.0"
CUDNN_VERSION = "9.10.2.21"
CUDA_RUNTIME_VERSION = "12.9.79"

FILE_MODE = 0o644  # every extracted file, shared libraries included
CHUNK = 1 << 20


@dataclass(frozen=True)
class Pinned:
    name: str  # file name written under the downloads directory
    url: str
    sha256: str
    size: int
    kind: str  # "tgz" or "wheel"
    version: str  # the line written to VERSION
    # (archive member path, output file name): must be present, regular files
    members: tuple[tuple[str, str], ...]
    # optional licence files: (archive member path, output file name); for wheels the licence is
    # found by pattern instead (see wheel_licence)
    optional: tuple[tuple[str, str], ...] = field(default=())

    @property
    def project(self) -> str:
        """The wheel's project name with hyphens (nvidia-cublas-cu12)."""
        return self.name.split("-", 1)[0].replace("_", "-")


ORT_TOP = f"onnxruntime-linux-x64-gpu_cuda12-{ORT_VERSION}"
ORT_LIB = f"libonnxruntime.so.{ORT_VERSION}"
# Relative symlinks made in the output directory: (link name, target)
ORT_SYMLINKS: tuple[tuple[str, str], ...] = (
    ("libonnxruntime.so.1", ORT_LIB),
    ("libonnxruntime.so", "libonnxruntime.so.1"),
)

PYPI = "https://files.pythonhosted.org/packages"


def wheel(path: str, sha256: str, size: int, version: str, lib_dir: str, libs: list[str]) -> Pinned:
    name = path.rsplit("/", 1)[1]
    return Pinned(
        name, f"{PYPI}/{path}", sha256, size, "wheel", version, tuple((f"{lib_dir}/{lib}", lib) for lib in libs)
    )


PINS: dict[str, Pinned] = {
    # ONNX Runtime (MIT, Microsoft), CUDA 12 build
    "onnxruntime": Pinned(
        f"{ORT_TOP}.tgz",
        f"https://github.com/microsoft/onnxruntime/releases/download/v{ORT_VERSION}/{ORT_TOP}.tgz",
        "62d3af5269af2143b5d37494337573f1ffb8885f3ad7477ae0cb1cc79c8dedfd",
        450228883,
        "tgz",
        f"onnxruntime {ORT_VERSION} cuda12",
        (
            (f"{ORT_TOP}/lib/{ORT_LIB}", ORT_LIB),
            (f"{ORT_TOP}/lib/libonnxruntime_providers_shared.so", "libonnxruntime_providers_shared.so"),
            (f"{ORT_TOP}/lib/libonnxruntime_providers_cuda.so", "libonnxruntime_providers_cuda.so"),
            (f"{ORT_TOP}/LICENSE", "LICENSE-onnxruntime"),
        ),
        ((f"{ORT_TOP}/ThirdPartyNotices.txt", "ThirdPartyNotices-onnxruntime.txt"),),
    ),
    # NVIDIA wheels from PyPI (NVIDIA proprietary licences; never redistributed by this repository)
    "cuda-runtime": wheel(
        "bc/46/a92db19b8309581092a3add7e6fceb4c301a3fd233969856a8cbf042cd3c/"
        "nvidia_cuda_runtime_cu12-12.9.79-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
        "25bba2dfb01d48a9b59ca474a1ac43c6ebf7011f1b0b8cc44f54eb6ac48a96c3",
        3493179,
        f"cuda-runtime {CUDA_RUNTIME_VERSION}",
        "nvidia/cuda_runtime/lib",
        ["libcudart.so.12"],
    ),
    "cublas": wheel(
        "7b/ea/9b6c36aef90766eebb4763aded157039e797ae9789c9c216e960d1d3cd47/"
        "nvidia_cublas_cu12-12.9.3.13-py3-none-manylinux_2_27_x86_64.whl",
        "d7d51055f161b317c7105ddaae90e71eda059026074ffef93cf7cde2886bfe72",
        581217458,
        "cublas 12.9.3.13",
        "nvidia/cublas/lib",
        ["libcublas.so.12", "libcublasLt.so.12"],
    ),
    "curand": wheel(
        "31/44/193a0e171750ca9f8320626e8a1f2381e4077a65e69e2fb9708bd479e34a/"
        "nvidia_curand_cu12-10.3.10.19-py3-none-manylinux_2_27_x86_64.whl",
        "49b274db4780d421bd2ccd362e1415c13887c53c214f0d4b761752b8f9f6aa1e",
        68295626,
        "curand 10.3.10.19",
        "nvidia/curand/lib",
        ["libcurand.so.10"],
    ),
    "cufft": wheel(
        "95/f4/61e6996dd20481ee834f57a8e9dca28b1869366a135e0d42e2aa8493bdd4/"
        "nvidia_cufft_cu12-11.4.1.4-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
        "c67884f2a7d276b4b80eb56a79322a95df592ae5e765cf1243693365ccab4e28",
        200877592,
        "cufft 11.4.1.4",
        "nvidia/cufft/lib",
        ["libcufft.so.11"],
    ),
    "nvrtc": wheel(
        "b8/85/e4af82cc9202023862090bfca4ea827d533329e925c758f0cde964cb54b7/"
        "nvidia_cuda_nvrtc_cu12-12.9.86-py3-none-manylinux2010_x86_64.manylinux_2_12_x86_64.whl",
        "210cf05005a447e29214e9ce50851e83fc5f4358df8b453155d5e1918094dcb4",
        89568129,
        "nvrtc 12.9.86",
        "nvidia/cuda_nvrtc/lib",
        ["libnvrtc.so.12", "libnvrtc-builtins.so.12.9"],
    ),
    "cudnn": wheel(
        "ba/51/e123d997aa098c61d029f76663dedbfb9bc8dcf8c60cbd6adbe42f76d049/"
        "nvidia_cudnn_cu12-9.10.2.21-py3-none-manylinux_2_27_x86_64.whl",
        "949452be657fa16687d0930933f032835951ef0892b37d2d53824d1a84dc97a8",
        706758467,
        f"cudnn {CUDNN_VERSION}",
        "nvidia/cudnn/lib",
        [
            "libcudnn.so.9",
            "libcudnn_adv.so.9",
            "libcudnn_cnn.so.9",
            "libcudnn_engines_precompiled.so.9",
            "libcudnn_engines_runtime_compiled.so.9",
            "libcudnn_graph.so.9",
            "libcudnn_heuristic.so.9",
            "libcudnn_ops.so.9",
        ],
    ),
}

# The libraries dd-daemon preloads before registering the CUDA execution provider.
DAEMON_PRELOADS = (
    "libcudart.so.12",
    "libcublasLt.so.12",
    "libcublas.so.12",
    "libcurand.so.10",
    "libcufft.so.11",
    "libcudnn.so.9",
)

WHEEL_LICENCE = re.compile(r"(?:[^/]+\.dist-info/)?(?:License|LICENSE)\.txt")

Opener = Callable[..., object]


# ---------------------------------------------------------------------------------------------
# download


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(CHUNK), b""):
            h.update(chunk)
    return h.hexdigest()


def is_current(path: Path, pin: Pinned) -> bool:
    return path.is_file() and path.stat().st_size == pin.size and sha256_file(path) == pin.sha256


def guard_dir(path: Path) -> None:
    """Create path with a ``.gitignore`` of ``*``: nothing fetched can be staged by accident."""
    path.mkdir(parents=True, exist_ok=True)
    ignore = path / ".gitignore"
    if not ignore.exists():
        ignore.write_text("# Written by tools/fetch-cuda: downloaded NVIDIA and ONNX Runtime files, never committed\n*\n")


def parse_rate(text: str) -> int:
    """Bytes per second: a plain integer, or a number with a k/K (1024) or m/M (1024^2) suffix."""
    m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*", text)
    if not m:
        raise argparse.ArgumentTypeError(f"not a rate: {text!r} (use e.g. 3500000, 3500k or 3.5M)")
    value = float(m.group(1)) * {"": 1, "k": 1024, "m": 1024 * 1024}[m.group(2).lower()]
    if value < 1:
        raise argparse.ArgumentTypeError(f"rate must be at least 1 byte per second: {text!r}")
    return int(value)


class RateLimiter:
    """Keeps the average throughput since the first byte at or below ``rate`` bytes per second by
    sleeping after a chunk that got ahead of schedule."""

    def __init__(self, rate: int, clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep):
        self.rate, self.clock, self.sleep = rate, clock, sleep
        self.start: float | None = None
        self.sent = 0

    def delay(self, n: int) -> float:
        """Record n more bytes; return how long to sleep to stay on schedule."""
        now = self.clock()
        if self.start is None:
            self.start = now
        self.sent += n
        return max(0.0, self.sent / self.rate - (now - self.start))

    def throttle(self, n: int) -> None:
        d = self.delay(n)
        if d > 0:
            self.sleep(d)


def _status(r) -> int:
    status = getattr(r, "status", None)
    return int(status if status is not None else r.getcode())


def _header(r, name: str) -> str | None:
    headers = getattr(r, "headers", None)
    return None if headers is None else headers.get(name)


def _fail(part: Path, message: str) -> SystemExit:
    part.unlink(missing_ok=True)
    return SystemExit(message)


def download(
    pin: Pinned,
    out_dir: Path,
    opener: Opener = urllib.request.urlopen,
    limiter: RateLimiter | None = None,
    _retried: bool = False,
) -> Path:
    """Fetch pin into out_dir/pin.name, verified; resumes out_dir/pin.name.part."""
    dest = out_dir / pin.name
    if is_current(dest, pin):
        print(f"up to date: {dest}")
        return dest
    guard_dir(out_dir)
    part = dest.with_name(dest.name + ".part")

    h, done = hashlib.sha256(), 0
    if part.is_file():
        have = part.stat().st_size
        if have > pin.size:
            part.unlink()
        else:
            with part.open("rb") as f:
                for chunk in iter(lambda: f.read(CHUNK), b""):
                    h.update(chunk)
            done = have
            if done == pin.size:
                if h.hexdigest() == pin.sha256:
                    part.replace(dest)
                    print(f"verified {dest}")
                    return dest
                part.unlink()
                h, done = hashlib.sha256(), 0

    headers = {"User-Agent": "doggodash-fetch-cuda"}
    if done:
        headers["Range"] = f"bytes={done}-"
        print(f"resuming {pin.url} at {done / 1e6:.1f} of {pin.size / 1e6:.1f} MB")
    else:
        print(f"downloading {pin.url} ({pin.size / 1e6:.1f} MB)")
    req = urllib.request.Request(pin.url, headers=headers)
    last = time.monotonic()
    try:
        with opener(req, timeout=300) as r:
            mode = "wb"
            if done:
                if _status(r) == 206:
                    content_range = _header(r, "Content-Range")
                    if content_range is not None and not content_range.startswith(f"bytes {done}-"):
                        raise _fail(part, f"{pin.url} answered the range request with {content_range}")
                    mode = "ab"
                else:
                    print("  server ignored the range request: restarting from zero")
                    h, done = hashlib.sha256(), 0
            chunk_size = CHUNK if limiter is None else min(CHUNK, max(16 << 10, limiter.rate // 4))
            with part.open(mode) as f:
                for chunk in iter(lambda: r.read(chunk_size), b""):
                    done += len(chunk)
                    if done > pin.size:
                        f.close()
                        raise _fail(part, f"{pin.url} is larger than the pinned {pin.size} bytes")
                    h.update(chunk)
                    f.write(chunk)
                    if limiter is not None:
                        limiter.throttle(len(chunk))
                    if time.monotonic() - last > 5:
                        last = time.monotonic()
                        print(f"  {done / 1e6:.0f} / {pin.size / 1e6:.0f} MB", flush=True)
    except urllib.error.HTTPError as e:
        if e.code == 416 and part.exists() and not _retried:
            # the partial file is not a prefix the server recognises: start again
            part.unlink()
            return download(pin, out_dir, opener, limiter, _retried=True)
        raise
    except (KeyboardInterrupt, OSError, http.client.HTTPException):
        if part.exists():
            print(f"\ninterrupted: kept {part} ({part.stat().st_size} bytes); run again to resume", file=sys.stderr)
        raise
    got = h.hexdigest()
    if done != pin.size or got != pin.sha256:
        raise _fail(
            part,
            f"verification failed for {pin.url}: expected {pin.size} bytes sha256 {pin.sha256}, "
            f"got {done} bytes sha256 {got}",
        )
    part.replace(dest)
    print(f"verified {dest}")
    return dest


# ---------------------------------------------------------------------------------------------
# extract


def _member_name(name: str) -> str:
    return name[2:] if name.startswith("./") else name


def _copy(src, dest: Path) -> str:
    """Copy a stream into a new file dest (mode FILE_MODE); return its sha256."""
    h = hashlib.sha256()
    with dest.open("xb") as f:
        for chunk in iter(lambda: src.read(CHUNK), b""):
            h.update(chunk)
            f.write(chunk)
    dest.chmod(FILE_MODE)
    return h.hexdigest()


def _target(pin: Pinned, name: str) -> str | None:
    """The output file name for archive member name, or None to skip it. Members are matched by
    their exact archive path; the output name comes from the pin, never from the archive."""
    for member, out in pin.members + pin.optional:
        if name == member:
            return out
    if pin.kind == "wheel" and WHEEL_LICENCE.fullmatch(name):
        return f"LICENSE-{pin.project}.txt"
    return None


class _Writer:
    """Writes the members of one archive into dest, refusing duplicates and links."""

    def __init__(self, pin: Pinned, archive: Path, dest: Path):
        self.pin, self.archive, self.dest = pin, archive, dest
        self.written: dict[str, str] = {}

    def wants(self, name: str) -> str | None:
        out = _target(self.pin, _member_name(name))
        if out is None:
            return None
        if out in self.written:
            if out.startswith("LICENSE-") and out not in dict(self.pin.members).values():
                return None  # a second licence file: keep the first
            raise SystemExit(f"{self.archive.name} has {name} more than once")
        return out

    def refuse(self, name: str) -> SystemExit:
        return SystemExit(f"{self.archive.name}: {name} is not a regular file (links are refused)")

    def write(self, out: str, src) -> None:
        self.written[out] = _copy(src, self.dest / out)

    def done(self) -> dict[str, str]:
        missing = [m for m, out in self.pin.members if out not in self.written]
        if missing:
            raise SystemExit(f"{self.archive.name} is missing {', '.join(missing)}")
        return self.written


def extract_tgz(pin: Pinned, archive: Path, dest: Path) -> dict[str, str]:
    w = _Writer(pin, archive, dest)
    with tarfile.open(archive, "r|gz") as tar:  # one streaming pass over the archive
        for m in tar:
            out = w.wants(m.name)
            if out is None:
                continue
            if not m.isreg():
                raise w.refuse(m.name)
            src = tar.extractfile(m)
            assert src is not None
            w.write(out, src)
    return w.done()


def extract_wheel(pin: Pinned, archive: Path, dest: Path) -> dict[str, str]:
    w = _Writer(pin, archive, dest)
    with zipfile.ZipFile(archive) as zf:
        for info in zf.infolist():
            out = w.wants(info.filename)
            if out is None:
                continue
            # Unix file type in the high bits; zip writers that set no type bits mean a plain file
            kind = stat.S_IFMT(info.external_attr >> 16)
            if info.is_dir() or (kind and kind != stat.S_IFREG):
                raise w.refuse(info.filename)
            with zf.open(info) as src:
                w.write(out, src)
    return w.done()


def write_manifest(dest: Path, hashes: dict[str, str]) -> None:
    lines = "".join(f"{hashes[n]}  {n}\n" for n in sorted(hashes))
    (dest / "MANIFEST.sha256").write_text(lines)
    (dest / "MANIFEST.sha256").chmod(FILE_MODE)


def write_version(dest: Path, pins: list[Pinned]) -> None:
    (dest / "VERSION").write_text("".join(f"{p.version}\n" for p in pins))
    (dest / "VERSION").chmod(FILE_MODE)


def extract(pins: list[Pinned], downloads: Path, out: Path) -> Path:
    """Extract every pin's listed members into out, via out.tmp swapped into place."""
    tmp = out.with_name(out.name + ".tmp")
    old = out.with_name(out.name + ".old")
    if tmp.exists() or tmp.is_symlink():
        shutil.rmtree(tmp)
    tmp.mkdir(parents=True)
    try:
        hashes: dict[str, str] = {}
        for pin in pins:
            archive = downloads / pin.name
            got = (extract_tgz if pin.kind == "tgz" else extract_wheel)(pin, archive, tmp)
            clash = set(got) & set(hashes)
            if clash:
                raise SystemExit(f"{pin.name} writes {', '.join(sorted(clash))} again")
            hashes.update(got)
        if ORT_LIB in hashes:
            for link, target in ORT_SYMLINKS:
                (tmp / link).symlink_to(target)
        write_manifest(tmp, hashes)
        write_version(tmp, pins)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    if old.exists():
        shutil.rmtree(old)
    if out.exists() or out.is_symlink():
        out.rename(old)
    tmp.rename(out)
    shutil.rmtree(old, ignore_errors=True)
    return out


# ---------------------------------------------------------------------------------------------
# cli


def is_linux_x86_64(system: str | None = None, machine: str | None = None) -> bool:
    system = platform.system() if system is None else system
    machine = (platform.machine() if machine is None else machine).lower()
    return system == "Linux" and machine in ("x86_64", "amd64")


def _inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def main(argv: list[str] | None = None, opener: Opener = urllib.request.urlopen) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--downloads", type=Path, default=DOWNLOADS, help=f"archives (default {DOWNLOADS})")
    ap.add_argument("--out", type=Path, default=OUT, help=f"flat lib directory (default {OUT})")
    ap.add_argument(
        "--limit-rate",
        type=parse_rate,
        default=None,
        metavar="BYTES_PER_SEC",
        help="cap the average download rate, e.g. 3500000, 3500k or 3.5M (k = 1024, M = 1024^2)",
    )
    ap.add_argument("--list", action="store_true", help="print the pinned files and exit")
    ap.add_argument("--no-extract", action="store_true", help="download and verify only")
    args = ap.parse_args(argv)

    pins = list(PINS.values())
    if args.list:
        for pin in pins:
            print(f"{pin.name}\n  {pin.url}\n  {pin.size} bytes  sha256 {pin.sha256}")
            for member, out in pin.members:
                print(f"  -> {out}  ({member})")
            for member, out in pin.optional:
                print(f"  -> {out}  ({member}, if present)")
            if pin.kind == "wheel":
                print(f"  -> LICENSE-{pin.project}.txt  (licence file, if present)")
        print(f"  symlinks: {', '.join(f'{a} -> {b}' for a, b in ORT_SYMLINKS)}")
        return 0

    if not is_linux_x86_64():
        print("note: these libraries are for Linux x86_64; fetching here to copy to that host", file=sys.stderr)
    for path in (args.downloads, args.out):
        if _inside(path, ROOT):
            guard_dir(ROOT)
    limiter = None if args.limit_rate is None else RateLimiter(args.limit_rate)
    for pin in pins:
        download(pin, args.downloads, opener, limiter)
    if args.no_extract:
        print(f"\ndownloaded and verified into {args.downloads}")
        return 0
    out = extract(pins, args.downloads, args.out)
    print(f"\nCUDA libraries: {out}")
    print(f"  install: deploy/linux/install.sh --cuda-libs {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

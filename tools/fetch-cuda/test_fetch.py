"""Offline tests for fetch.py: no network, small synthetic archives and fake downloads only.

    uv run --project tools/fetch-cuda --frozen pytest -q tools/fetch-cuda
"""

from __future__ import annotations

import hashlib
import io
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import urllib.error
import zipfile
from dataclasses import replace
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch  # noqa: E402


def pin_for(data: bytes, name: str = "x.whl") -> fetch.Pinned:
    return fetch.Pinned(
        name, f"https://example.invalid/{name}", hashlib.sha256(data).hexdigest(), len(data), "wheel", "x 1", ()
    )


class Response(io.BytesIO):
    def __init__(self, data: bytes, status: int = 200, headers: dict | None = None):
        super().__init__(data)
        self.status = status
        self.headers = headers or {}


def opener_of(data: bytes, calls: list | None = None, ranges: bool = True):
    """A fake urlopen serving data; honours Range when ranges is True, else answers 200."""

    def opener(req, timeout):
        rng = req.get_header("Range")
        if calls is not None:
            calls.append((req.full_url, rng))
        if rng and ranges:
            start = int(re.fullmatch(r"bytes=(\d+)-", rng).group(1))
            return Response(data[start:], 206, {"Content-Range": f"bytes {start}-{len(data) - 1}/{len(data)}"})
        return Response(data)

    return opener


# --- pins ------------------------------------------------------------------------------------


def test_every_pin_is_exact():
    names = set()
    outputs: list[str] = []
    for key, p in fetch.PINS.items():
        assert re.fullmatch(r"[0-9a-f]{64}", p.sha256), key
        assert p.size > 0 and p.url.startswith("https://") and p.url.endswith("/" + p.name), key
        assert p.kind in ("tgz", "wheel") and p.version
        assert p.name not in names
        names.add(p.name)
        outputs += [out for _, out in p.members + p.optional]
        if p.kind == "wheel":
            assert p.url.startswith("https://files.pythonhosted.org/packages/") and p.name.endswith(".whl")
            assert "x86_64" in p.name and p.project.startswith("nvidia-") and p.project.endswith("-cu12")
            outputs.append(f"LICENSE-{p.project}.txt")
    # every output basename is unique, and so is every member basename within the libs
    assert len(outputs) == len(set(outputs))
    libs = {o for o in outputs if ".so" in o}
    assert set(fetch.DAEMON_PRELOADS) <= libs
    assert {
        "libonnxruntime.so.1.31.0",
        "libonnxruntime_providers_shared.so",
        "libonnxruntime_providers_cuda.so",
    } <= libs
    for p in fetch.PINS.values():
        for member, out in p.members:
            if ".so" in out:
                assert member.rsplit("/", 1)[1] == out


def test_versions_are_the_pascal_ones():
    assert fetch.ORT_VERSION == "1.31.0" and fetch.CUDNN_VERSION == "9.10.2.21"
    ort = fetch.PINS["onnxruntime"]
    assert f"v{fetch.ORT_VERSION}/" in ort.url and "gpu_cuda12" in ort.name
    assert f"-{fetch.CUDNN_VERSION}-" in fetch.PINS["cudnn"].name
    assert all("_cu12-" in p.name for k, p in fetch.PINS.items() if k != "onnxruntime")


def test_deploy_pins_agree_when_present():
    """deploy/lib/common.sh may pin the same versions; when it does they must match."""
    common = (fetch.REPO / "deploy" / "lib" / "common.sh").read_text()
    checks = {
        "ORT_CUDA_VERSION": fetch.ORT_VERSION,
        "CUDNN_VERSION": fetch.CUDNN_VERSION,
    }
    for var, value in checks.items():
        m = re.search(rf'^\s*(?:readonly\s+)?{var}="([^"]*)"', common, re.M)
        if m:
            assert m.group(1) == value, var


def test_list_prints_every_pin(capsys):
    assert fetch.main(["--list"]) == 0
    out = capsys.readouterr().out
    for p in fetch.PINS.values():
        assert p.url in out and p.sha256 in out and str(p.size) in out
        for _, o in p.members:
            assert o in out


def test_parse_rate():
    assert fetch.parse_rate("3500000") == 3_500_000
    assert fetch.parse_rate("3500k") == 3500 * 1024
    assert fetch.parse_rate("3500K") == 3500 * 1024
    assert fetch.parse_rate("3.5M") == int(3.5 * 1024 * 1024)
    assert fetch.parse_rate("2m") == 2 * 1024 * 1024
    for bad in ("", "fast", "-1", "0", "3G", "1.2.3k"):
        with pytest.raises(Exception):
            fetch.parse_rate(bad)
    with pytest.raises(SystemExit):
        fetch.main(["--limit-rate", "nope", "--list"])


def test_rate_limiter_sleeps_to_schedule():
    now = [100.0]
    slept: list[float] = []

    def sleep(d):
        slept.append(d)
        now[0] += d

    lim = fetch.RateLimiter(1000, clock=lambda: now[0], sleep=sleep)
    lim.throttle(500)  # 0.5 s of budget used at t=0
    assert slept == [pytest.approx(0.5)]
    now[0] += 2.0  # slow network: already behind schedule, no sleep
    lim.throttle(500)
    assert slept == [pytest.approx(0.5)]
    lim.throttle(3000)  # 4000 bytes total = 4 s; elapsed 2.5 s
    assert slept[-1] == pytest.approx(1.5)
    assert fetch.RateLimiter(10, clock=lambda: 0.0).delay(25) == pytest.approx(2.5)


def test_download_uses_limiter(tmp_path):
    data = b"z" * 100_000
    seen: list[int] = []

    class Spy(fetch.RateLimiter):
        def throttle(self, n):
            seen.append(n)

    fetch.download(pin_for(data), tmp_path, opener_of(data), Spy(40_000))
    assert sum(seen) == len(data) and max(seen) <= 16 << 10


# --- download --------------------------------------------------------------------------------


def test_download_verifies_and_renames(tmp_path):
    data = b"wheel bytes" * 100
    path = fetch.download(pin_for(data), tmp_path, opener_of(data))
    assert path == tmp_path / "x.whl" and path.read_bytes() == data
    assert not (tmp_path / "x.whl.part").exists()
    assert (tmp_path / ".gitignore").read_text().splitlines()[-1] == "*"


def test_download_skips_a_current_file(tmp_path):
    data = b"current"
    (tmp_path / "x.whl").write_bytes(data)
    calls: list = []
    fetch.download(pin_for(data), tmp_path, opener_of(data, calls))
    assert calls == []


def test_download_replaces_a_mismatching_file(tmp_path):
    data = b"the right bytes"
    (tmp_path / "x.whl").write_bytes(b"the wrong bytes")
    calls: list = []
    fetch.download(pin_for(data), tmp_path, opener_of(data, calls))
    assert len(calls) == 1 and (tmp_path / "x.whl").read_bytes() == data


@pytest.mark.parametrize("served", [b"bad bytes!", b"short", b"this is far too long"])
def test_download_refuses_mismatch_and_removes_part(tmp_path, served):
    pin = pin_for(b"good bytes")
    with pytest.raises(SystemExit):
        fetch.download(pin, tmp_path, opener_of(served))
    assert not (tmp_path / "x.whl").exists() and not (tmp_path / "x.whl.part").exists()


def test_resume_with_206_continues(tmp_path):
    data = bytes(range(256)) * 40
    (tmp_path / "x.whl.part").write_bytes(data[:3000])
    calls: list = []
    path = fetch.download(pin_for(data), tmp_path, opener_of(data, calls))
    assert calls == [("https://example.invalid/x.whl", "bytes=3000-")]
    assert path.read_bytes() == data


def test_resume_with_200_restarts(tmp_path):
    data = bytes(range(256)) * 40
    (tmp_path / "x.whl.part").write_bytes(data[:3000])
    calls: list = []
    path = fetch.download(pin_for(data), tmp_path, opener_of(data, calls, ranges=False))
    assert calls[0][1] == "bytes=3000-"
    assert path.read_bytes() == data


def test_resume_of_a_bad_part_fails_and_removes_it(tmp_path):
    data = bytes(range(256)) * 40
    (tmp_path / "x.whl.part").write_bytes(b"\xff" * 3000)  # not a prefix of the real file
    with pytest.raises(SystemExit):
        fetch.download(pin_for(data), tmp_path, opener_of(data))
    assert not (tmp_path / "x.whl.part").exists()
    # the next run starts from zero and succeeds
    assert fetch.download(pin_for(data), tmp_path, opener_of(data)).read_bytes() == data


def test_complete_part_is_verified_without_a_request(tmp_path):
    data = b"complete part"
    (tmp_path / "x.whl.part").write_bytes(data)
    calls: list = []
    fetch.download(pin_for(data), tmp_path, opener_of(data, calls))
    assert calls == [] and (tmp_path / "x.whl").read_bytes() == data


def test_oversized_part_is_discarded(tmp_path):
    data = b"abc"
    (tmp_path / "x.whl.part").write_bytes(b"abcdef")
    calls: list = []
    fetch.download(pin_for(data), tmp_path, opener_of(data, calls))
    assert calls[0][1] is None and (tmp_path / "x.whl").read_bytes() == data


def test_interruption_keeps_the_part(tmp_path):
    data = b"q" * 5000

    class Broken(Response):
        def read(self, n=-1):
            if self.tell() >= 2000:
                raise ConnectionResetError("link dropped")
            return super().read(min(n, 1000))

    with pytest.raises(ConnectionResetError):
        fetch.download(pin_for(data), tmp_path, lambda req, timeout: Broken(data))
    assert (tmp_path / "x.whl.part").read_bytes() == data[:2000]
    calls: list = []
    fetch.download(pin_for(data), tmp_path, opener_of(data, calls))
    assert calls[0][1] == "bytes=2000-" and (tmp_path / "x.whl").read_bytes() == data


def test_keyboard_interrupt_keeps_the_part(tmp_path):
    data = b"k" * 3000

    class Stop(Response):
        def read(self, n=-1):
            if self.tell() >= 1000:
                raise KeyboardInterrupt
            return super().read(1000)

    with pytest.raises(KeyboardInterrupt):
        fetch.download(pin_for(data), tmp_path, lambda req, timeout: Stop(data))
    assert (tmp_path / "x.whl.part").stat().st_size == 1000


def test_416_restarts_from_zero(tmp_path):
    data = b"r" * 100
    (tmp_path / "x.whl.part").write_bytes(b"r" * 10)
    calls: list = []

    def opener(req, timeout):
        calls.append(req.get_header("Range"))
        if req.get_header("Range"):
            raise urllib.error.HTTPError(req.full_url, 416, "Range Not Satisfiable", {}, None)
        return Response(data)

    fetch.download(pin_for(data), tmp_path, opener)
    assert calls == ["bytes=10-", None] and (tmp_path / "x.whl").read_bytes() == data


# --- extract ---------------------------------------------------------------------------------

TOP = fetch.ORT_TOP


def _tar_add(tar: tarfile.TarFile, name: str, data: bytes = b"", kind: bytes = tarfile.REGTYPE, link: str = ""):
    info = tarfile.TarInfo(name)
    info.type = kind
    info.linkname = link
    info.size = len(data) if kind == tarfile.REGTYPE else 0
    tar.addfile(info, io.BytesIO(data) if kind == tarfile.REGTYPE else None)


def make_ort(path: Path, extra=None, skip: tuple[str, ...] = (), notices: bool = True) -> None:
    with tarfile.open(path, "w:gz") as tar:
        _tar_add(tar, TOP, kind=tarfile.DIRTYPE)
        for member, _ in fetch.PINS["onnxruntime"].members:
            if member not in skip:
                _tar_add(tar, member, f"content of {member}".encode())
        if notices:
            _tar_add(tar, f"{TOP}/ThirdPartyNotices.txt", b"notices")
        _tar_add(tar, f"{TOP}/lib/libonnxruntime.so.1", kind=tarfile.SYMTYPE, link=fetch.ORT_LIB)
        _tar_add(tar, f"{TOP}/lib/libonnxruntime.so", kind=tarfile.SYMTYPE, link="libonnxruntime.so.1")
        _tar_add(tar, f"{TOP}/include/onnxruntime_c_api.h", b"header, not extracted")
        for args in extra or ():
            _tar_add(tar, *args)


def make_wheel(pin: fetch.Pinned, path: Path, licence: bool = True, extra=None) -> None:
    dist = pin.name.split("-py3-")[0]
    with zipfile.ZipFile(path, "w") as zf:
        for member, _ in pin.members:
            zf.writestr(member, f"content of {member}".encode())
        zf.writestr(member.rsplit("/", 2)[0] + "/include/unused.h", b"not extracted")
        if licence:
            zf.writestr(f"{dist}.dist-info/License.txt", b"NVIDIA licence")
        zf.writestr(f"{dist}.dist-info/METADATA", b"Name: x")
        for name, data, mode in extra or ():
            info = zipfile.ZipInfo(name)
            info.external_attr = mode << 16
            zf.writestr(info, data)


def make_all(downloads: Path, licences: bool = True) -> list[fetch.Pinned]:
    downloads.mkdir(parents=True, exist_ok=True)
    pins = list(fetch.PINS.values())
    for p in pins:
        if p.kind == "tgz":
            make_ort(downloads / p.name)
        else:
            make_wheel(p, downloads / p.name, licence=licences)
    return pins


def expected_outputs(licences: bool = True) -> set[str]:
    out = {o for p in fetch.PINS.values() for _, o in p.members + p.optional}
    if licences:
        out |= {f"LICENSE-{p.project}.txt" for p in fetch.PINS.values() if p.kind == "wheel"}
    return out


def test_extract_writes_only_listed_members(tmp_path):
    pins = make_all(tmp_path / "dl")
    out = fetch.extract(pins, tmp_path / "dl", tmp_path / "lib")
    files = {p.name for p in out.iterdir() if not p.is_symlink()}
    assert files == expected_outputs() | {"MANIFEST.sha256", "VERSION"}
    assert (out / fetch.ORT_LIB).read_bytes() == f"content of {TOP}/lib/{fetch.ORT_LIB}".encode()
    assert (out / "LICENSE-onnxruntime").read_bytes() == f"content of {TOP}/LICENSE".encode()
    assert (out / "LICENSE-nvidia-cudnn-cu12.txt").read_bytes() == b"NVIDIA licence"
    for p in out.iterdir():
        if not p.is_symlink():
            assert stat.S_IMODE(p.stat().st_mode) == fetch.FILE_MODE, p.name
    assert not (tmp_path / "lib.tmp").exists() and not (tmp_path / "lib.old").exists()


def test_extract_without_optional_licences(tmp_path):
    pins = make_all(tmp_path / "dl", licences=False)
    make_ort(tmp_path / "dl" / pins[0].name, notices=False)
    out = fetch.extract(pins, tmp_path / "dl", tmp_path / "lib")
    names = {p.name for p in out.iterdir()}
    assert "ThirdPartyNotices-onnxruntime.txt" not in names and "LICENSE-onnxruntime" in names
    assert not any(n.startswith("LICENSE-nvidia") for n in names)
    assert "libcudnn.so.9" in names


def test_extract_creates_onnxruntime_symlinks(tmp_path):
    out = fetch.extract(make_all(tmp_path / "dl"), tmp_path / "dl", tmp_path / "lib")
    so1, so = out / "libonnxruntime.so.1", out / "libonnxruntime.so"
    assert so1.is_symlink() and so1.readlink() == Path(fetch.ORT_LIB)
    assert so.is_symlink() and so.readlink() == Path("libonnxruntime.so.1")
    assert so.read_bytes() == (out / fetch.ORT_LIB).read_bytes()


def test_manifest_and_version(tmp_path):
    out = fetch.extract(make_all(tmp_path / "dl"), tmp_path / "dl", tmp_path / "lib")
    lines = (out / "MANIFEST.sha256").read_text().splitlines()
    names = [line.split("  ", 1)[1] for line in lines]
    assert names == sorted(names) == sorted(expected_outputs())
    for line in lines:
        digest, name = line.split("  ", 1)
        assert re.fullmatch(r"[0-9a-f]{64}", digest)
        assert hashlib.sha256((out / name).read_bytes()).hexdigest() == digest
    version = (out / "VERSION").read_text().splitlines()
    assert "onnxruntime 1.31.0 cuda12" in version and "cudnn 9.10.2.21" in version
    assert "cuda-runtime 12.9.79" in version and len(version) == len(fetch.PINS)
    if shutil.which("sha256sum"):  # what the installer runs
        subprocess.run(["sha256sum", "-c", "MANIFEST.sha256"], cwd=out, check=True, capture_output=True)


def test_extract_swaps_the_directory(tmp_path):
    pins = make_all(tmp_path / "dl")
    lib = tmp_path / "lib"
    lib.mkdir()
    (lib / "stale.so").write_bytes(b"old")
    (tmp_path / "lib.tmp").mkdir()  # left by an earlier crash
    (tmp_path / "lib.tmp" / "half").write_bytes(b"half")
    fetch.extract(pins, tmp_path / "dl", lib)
    assert not (lib / "stale.so").exists() and (lib / "libcudart.so.12").is_file()
    assert not (tmp_path / "lib.tmp").exists() and not (tmp_path / "lib.old").exists()


def test_failed_extract_leaves_the_old_directory(tmp_path):
    pins = make_all(tmp_path / "dl")
    with zipfile.ZipFile(tmp_path / "dl" / pins[-1].name, "w") as zf:  # cudnn without its libs
        zf.writestr("nvidia/cudnn/lib/libcudnn.so.9", b"only one")
    lib = tmp_path / "lib"
    lib.mkdir()
    (lib / "keep").write_bytes(b"old")
    with pytest.raises(SystemExit, match="missing"):
        fetch.extract(pins, tmp_path / "dl", lib)
    assert (lib / "keep").read_bytes() == b"old"
    assert not (tmp_path / "lib.tmp").exists()


def test_tar_symlink_member_is_refused(tmp_path):
    pin = fetch.PINS["onnxruntime"]
    target = f"{TOP}/lib/libonnxruntime_providers_cuda.so"
    make_ort(tmp_path / pin.name, skip=(target,), extra=[(target, b"", tarfile.SYMTYPE, "/etc/passwd")])
    with pytest.raises(SystemExit, match="not a regular file"):
        fetch.extract([pin], tmp_path, tmp_path / "lib")
    assert not (tmp_path / "lib").exists() and not (tmp_path / "lib.tmp").exists()


def test_tar_hardlink_member_is_refused(tmp_path):
    pin = fetch.PINS["onnxruntime"]
    target = f"{TOP}/lib/libonnxruntime_providers_shared.so"
    make_ort(tmp_path / pin.name, skip=(target,), extra=[(target, b"", tarfile.LNKTYPE, f"{TOP}/LICENSE")])
    with pytest.raises(SystemExit, match="not a regular file"):
        fetch.extract([pin], tmp_path, tmp_path / "lib")


def test_zip_symlink_member_is_refused(tmp_path):
    pin = fetch.PINS["cuda-runtime"]
    dist = pin.name.split("-py3-")[0]
    with zipfile.ZipFile(tmp_path / pin.name, "w") as zf:
        info = zipfile.ZipInfo("nvidia/cuda_runtime/lib/libcudart.so.12")
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(info, b"/etc/passwd")
        zf.writestr(f"{dist}.dist-info/License.txt", b"licence")
    with pytest.raises(SystemExit, match="not a regular file"):
        fetch.extract([pin], tmp_path, tmp_path / "lib")


def test_path_tricks_are_ignored(tmp_path):
    pin = fetch.PINS["onnxruntime"]
    evil = [
        (f"{TOP}/lib/../../evil.so", b"evil"),
        ("/abs/libonnxruntime_providers_cuda.so", b"evil"),
        (f"../{TOP}/lib/libcublas.so.12", b"evil"),
    ]
    make_ort(tmp_path / pin.name, extra=evil)
    out = fetch.extract([pin], tmp_path, tmp_path / "lib")
    assert {p.name for p in out.iterdir()} == {
        o for _, o in pin.members + pin.optional
    } | {"MANIFEST.sha256", "VERSION", "libonnxruntime.so", "libonnxruntime.so.1"}
    assert not (tmp_path / "evil.so").exists() and not (tmp_path.parent / "evil.so").exists()
    assert (out / "libonnxruntime_providers_cuda.so").read_bytes() != b"evil"


def test_a_required_member_only_reachable_by_a_trick_is_missing(tmp_path):
    pin = fetch.PINS["cuda-runtime"]
    with zipfile.ZipFile(tmp_path / pin.name, "w") as zf:
        zf.writestr("nvidia/cuda_runtime/lib/../lib/libcudart.so.12", b"tricky")
    with pytest.raises(SystemExit, match="missing"):
        fetch.extract([pin], tmp_path, tmp_path / "lib")


def test_duplicate_member_is_refused(tmp_path):
    pin = fetch.PINS["onnxruntime"]
    make_ort(tmp_path / pin.name, extra=[(f"{TOP}/lib/{fetch.ORT_LIB}", b"again")])
    with pytest.raises(SystemExit, match="more than once"):
        fetch.extract([pin], tmp_path, tmp_path / "lib")


def test_main_downloads_and_extracts(tmp_path, capsys, monkeypatch):
    src = tmp_path / "src"
    make_all(src)
    blobs = {p.url: (src / p.name).read_bytes() for p in fetch.PINS.values()}
    pins = {k: replace(p, sha256=hashlib.sha256(blobs[p.url]).hexdigest(), size=len(blobs[p.url])) for k, p in fetch.PINS.items()}
    monkeypatch.setattr(fetch, "PINS", pins)

    def opener(req, timeout):
        return Response(blobs[req.full_url])

    dl, lib = tmp_path / "dl", tmp_path / "lib"
    assert fetch.main(["--downloads", str(dl), "--out", str(lib), "--limit-rate", "100M"], opener) == 0
    out = capsys.readouterr().out
    assert f"deploy/linux/install.sh --cuda-libs {lib}" in out
    assert (lib / "libcudnn_ops.so.9").is_file() and (lib / "MANIFEST.sha256").is_file()
    # a second run fetches nothing
    assert fetch.main(["--downloads", str(dl), "--out", str(lib), "--no-extract"], lambda *a, **k: 1 / 0) == 0


def test_is_linux_x86_64():
    assert fetch.is_linux_x86_64("Linux", "x86_64") and fetch.is_linux_x86_64("Linux", "AMD64")
    assert not fetch.is_linux_x86_64("Darwin", "arm64") and not fetch.is_linux_x86_64("Linux", "aarch64")

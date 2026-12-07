"""Offline tests for fetch.py: no network, fake downloads only.

    uv run --project tools/fetch-vlm --frozen pytest -q tools/fetch-vlm
"""

from __future__ import annotations

import hashlib
import io
import re
import sys
import tarfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch  # noqa: E402


def pin_for(data: bytes, name: str = "x.gguf") -> fetch.Pinned:
    return fetch.Pinned(name, f"https://example.invalid/{name}", hashlib.sha256(data).hexdigest(), len(data))


def opener_of(data: bytes, calls: list | None = None):
    def opener(url, timeout):
        if calls is not None:
            calls.append(url)
        return io.BytesIO(data)

    return opener


def test_every_pin_is_exact():
    pins = [fetch.LLAMA_CPP] + [p for m in fetch.MODELS.values() for p in m.values()]
    for p in pins:
        assert re.fullmatch(r"[0-9a-f]{64}", p.sha256), p.name
        assert p.size > 0 and p.url.startswith("https://") and p.url.endswith("/" + p.name)
        if "huggingface.co" in p.url:
            # pinned by full commit, never a branch
            assert re.search(r"/resolve/[0-9a-f]{40}/", p.url), p.url
    for m in fetch.MODELS.values():
        assert set(m) == {"model", "mmproj"} and m["mmproj"].name.startswith("mmproj-")
    assert fetch.LLAMA_CPP_TAG in fetch.LLAMA_CPP.url


def test_download_verifies_and_writes_gitignore(tmp_path):
    data = b"GGUF" + b"\0" * 100
    path = fetch.download(pin_for(data), tmp_path, opener_of(data))
    assert path.read_bytes() == data
    assert (tmp_path / ".gitignore").read_text().splitlines()[-1] == "*"
    fetch.check_gguf(path)


def test_download_skips_a_current_file(tmp_path):
    data = b"GGUF1234"
    (tmp_path / "x.gguf").write_bytes(data)
    calls: list = []
    fetch.download(pin_for(data), tmp_path, opener_of(data, calls))
    assert calls == []


def test_download_refuses_wrong_hash_and_keeps_nothing(tmp_path):
    pin = pin_for(b"GGUFgood")
    with pytest.raises(SystemExit):
        fetch.download(pin, tmp_path, opener_of(b"GGUFbad!"))
    assert not (tmp_path / "x.gguf").exists() and not (tmp_path / "x.gguf.part").exists()


def test_download_refuses_oversize(tmp_path):
    pin = pin_for(b"GGUF")
    with pytest.raises(SystemExit):
        fetch.download(pin, tmp_path, opener_of(b"GGUF" * 1000))
    assert list(tmp_path.glob("x.gguf*")) == []


def test_download_replaces_a_stale_file(tmp_path):
    (tmp_path / "x.gguf").write_bytes(b"old")
    data = b"GGUFnew"
    fetch.download(pin_for(data), tmp_path, opener_of(data))
    assert (tmp_path / "x.gguf").read_bytes() == data


def test_check_gguf_rejects_other_files(tmp_path):
    p = tmp_path / "a.gguf"
    p.write_bytes(b"<html>")
    with pytest.raises(SystemExit):
        fetch.check_gguf(p)


def make_tar(path: Path, members: list[tuple[str, str, str]]) -> Path:
    """members: (name, kind file|dir|sym|hard, content or link target)."""
    with tarfile.open(path, "w:gz") as tar:
        for name, kind, value in members:
            info = tarfile.TarInfo(name)
            if kind == "file":
                info.size = len(value)
                tar.addfile(info, io.BytesIO(value.encode()))
                continue
            info.type = {"dir": tarfile.DIRTYPE, "sym": tarfile.SYMTYPE, "hard": tarfile.LNKTYPE}[kind]
            info.linkname = value
            tar.addfile(info)
    return path


TOP = f"llama-{fetch.LLAMA_CPP_TAG}"


def test_check_archive_accepts_the_release_layout(tmp_path):
    tar = make_tar(
        tmp_path / "a.tar.gz",
        [
            (f"{TOP}/", "dir", ""),
            (f"{TOP}/llama-server", "file", "bin"),
            (f"{TOP}/libggml.1.2.0.dylib", "file", "lib"),
            (f"{TOP}/libggml.dylib", "sym", "libggml.1.2.0.dylib"),
        ],
    )
    assert fetch.check_archive(tar) == f"{TOP}/llama-server"


@pytest.mark.parametrize(
    "bad",
    [
        ("/etc/passwd", "file", "x"),
        (f"{TOP}/../escape", "file", "x"),
        ("other-dir/llama-server", "file", "x"),
        (f"{TOP}/link", "sym", "/usr/lib/libz.dylib"),
        (f"{TOP}/link", "sym", "../outside"),
        (f"{TOP}/link", "sym", "sub/inner"),
        (f"{TOP}/hard", "hard", f"{TOP}/llama-server"),
    ],
)
def test_check_archive_refuses_unsafe_members(tmp_path, bad):
    tar = make_tar(tmp_path / "a.tar.gz", [(f"{TOP}/llama-server", "file", "bin"), bad])
    with pytest.raises(SystemExit):
        fetch.check_archive(tar)


def test_check_archive_requires_llama_server(tmp_path):
    tar = make_tar(tmp_path / "a.tar.gz", [(f"{TOP}/llama-cli", "file", "bin")])
    with pytest.raises(SystemExit):
        fetch.check_archive(tar)


def test_pins_for_and_list(capsys):
    assert fetch.pins_for(None, True) == [fetch.LLAMA_CPP]
    assert len(fetch.pins_for("smolvlm2-2.2b", False)) == 2
    assert fetch.main(["--list", "--model", "qwen3-vl-2b"]) == 0
    out = capsys.readouterr().out
    assert fetch.MODELS["qwen3-vl-2b"]["model"].sha256 in out and fetch.LLAMA_CPP.sha256 in out


def test_deploy_pins_agree():
    common = (fetch.REPO / "deploy" / "lib" / "common.sh").read_text()
    assert f'LLAMA_CPP_TAG="{fetch.LLAMA_CPP_TAG}"' in common
    assert f'LLAMA_CPP_ARCHIVE_SHA256="{fetch.LLAMA_CPP.sha256}"' in common


def test_models_md_lists_every_pin():
    doc = (fetch.REPO / "models" / "MODELS.md").read_text()
    for p in [fetch.LLAMA_CPP] + [p for m in fetch.MODELS.values() for p in m.values()]:
        assert p.sha256 in doc, p.name
    assert fetch.QWEN_REVISION in doc and fetch.SMOL_REVISION in doc

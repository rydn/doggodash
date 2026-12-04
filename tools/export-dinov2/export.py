"""Export Meta's DINOv2-S (facebook/dinov2-small, Apache-2.0) to ONNX for DoggoDash.

Offline tooling only. Run from the repo root:

    uv run --project tools/export-dinov2 python tools/export-dinov2/export.py

What it does:

1. Downloads config.json and model.safetensors of facebook/dinov2-small from Hugging Face at a
   pinned commit and checks each file's sha256 (no other files, no remote code).
2. Loads them with transformers' Dinov2Model (eager attention) and wraps it so the graph returns
   only ``pooler_output`` (the final-LayerNorm CLS token, 384-d). No L2 normalisation in the
   graph: dd-vision does it.
3. Bakes the position embeddings, which DINOv2 interpolates from its 37x37 training grid to the
   16x16 grid of a 224x224 input with bicubic resize, as a constant: the input size is fixed, so
   no Resize op is traced (the exporter checks the graph has none).
4. Exports with torch.onnx (TorchScript exporter, opset 17, static batch 1): input
   ``pixel_values`` [1, 3, 224, 224] float32 (RGB, /255, ImageNet mean/std, NCHW), output
   ``embedding`` [1, 384] float32.
5. Checks ONNX Runtime (CPU) against torch on three synthetic images generated in code (integer
   recipes, no photos): max abs difference <= 1e-4.
6. Writes crates/dd-vision/tests/fixtures/dinov2_reference.json (the model sha256, the image
   recipes with the sha256 of each image's RGB bytes, and the L2-normalised ONNX embeddings) for
   the Rust parity test, and prints the sha256, size and I/O of models/dinov2-s.onnx (gitignored)
   for models/MODELS.md.

Downloads are cached under ~/.cache/doggodash/export-dinov2 (or $XDG_CACHE_HOME).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import tempfile
import urllib.request
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parents[2]

HF_REPO = "facebook/dinov2-small"
HF_REVISION = "ed25f3a31f01632728cabb09d1542f84ab7b0056"  # 2023-09-06, Apache-2.0
SOURCE_BASE = f"https://huggingface.co/{HF_REPO}/resolve/{HF_REVISION}"
SOURCES = {
    "config.json": "1809f83e3bdb1609a501a610ad4a742f4fd8ae44d72ca4aa0df52d1f2ac8628d",  # 547 bytes
    "model.safetensors": "ae1e99fcefd534ed978cdeb8326f08030c96e28b7a81ffcbc98a857c84d14be1",  # 88249960
}

OPSET = 17
SIZE = 224
DIM = 384
# ImageNet mean/std, as dd-vision preprocess::MEAN / STD.
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
VERIFY_ABS = 1e-4
FIXTURE = REPO / "crates" / "dd-vision" / "tests" / "fixtures" / "dinov2_reference.json"

# Synthetic test images: 224x224 RGB, row-major, 3 bytes per pixel, built from integer formulas
# so the Rust parity test can regenerate them exactly. x is the column, y the row, 0..223; `//`
# is integer division (all operands are non-negative), `%` the remainder.
RECIPES = [
    {
        "name": "gradient",
        "kind": "gradient",
        "formula": "r = x*255//223, g = y*255//223, b = (x+y)*255//446",
    },
    {
        "name": "checkerboard",
        "kind": "checkerboard",
        "cell": 28,
        "a": [230, 60, 40],
        "b": [30, 90, 200],
        "formula": "a if (x//cell + y//cell) % 2 == 0 else b",
    },
    {
        "name": "rings",
        "kind": "rings",
        "cx": 112,
        "cy": 100,
        "band": 600,
        "a": [250, 220, 40],
        "b": [20, 20, 20],
        "formula": "d2 = (x-cx)^2 + (y-cy)^2; a if (d2//band) % 2 == 0 else b",
    },
]


def cache_dir() -> Path:
    base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    d = base / "doggodash" / "export-dinov2" / HF_REVISION[:12]
    d.mkdir(parents=True, exist_ok=True)
    return d


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(url: str, dest: Path, sha256: str) -> Path:
    """Download url to dest unless a file with the right hash is already there."""
    if dest.exists() and sha256_file(dest) == sha256:
        return dest
    print(f"downloading {url}")
    tmp = dest.with_suffix(dest.suffix + ".part")
    with urllib.request.urlopen(url, timeout=300) as r, tmp.open("wb") as f:
        shutil.copyfileobj(r, f)
    got = sha256_file(tmp)
    if got != sha256:
        tmp.unlink()
        raise SystemExit(f"sha256 mismatch for {url}: expected {sha256}, got {got}")
    tmp.replace(dest)
    return dest


def make_image(recipe: dict) -> np.ndarray:
    """The recipe's image as uint8 [224, 224, 3] (HWC, RGB)."""
    y, x = np.mgrid[0:SIZE, 0:SIZE].astype(np.int64)
    kind = recipe["kind"]
    if kind == "gradient":
        img = np.stack([x * 255 // 223, y * 255 // 223, (x + y) * 255 // 446], axis=-1)
    elif kind == "checkerboard":
        cell = recipe["cell"]
        pick_a = ((x // cell + y // cell) % 2 == 0)[..., None]
        img = np.where(pick_a, np.array(recipe["a"]), np.array(recipe["b"]))
    elif kind == "rings":
        d2 = (x - recipe["cx"]) ** 2 + (y - recipe["cy"]) ** 2
        pick_a = ((d2 // recipe["band"]) % 2 == 0)[..., None]
        img = np.where(pick_a, np.array(recipe["a"]), np.array(recipe["b"]))
    else:
        raise ValueError(f"unknown recipe kind {kind}")
    return img.astype(np.uint8)


def preprocess(rgb: np.ndarray) -> np.ndarray:
    """uint8 [224, 224, 3] -> float32 [1, 3, 224, 224], computed in f32 like dd-vision."""
    x = (rgb.astype(np.float32) / np.float32(255.0) - MEAN) / STD
    return np.ascontiguousarray(x.transpose(2, 0, 1)[None], dtype=np.float32)


def load_model(src: Path):
    import torch
    from transformers import Dinov2Model

    model = Dinov2Model.from_pretrained(str(src), local_files_only=True, attn_implementation="eager")
    model.eval()

    class Embed(torch.nn.Module):
        def __init__(self, inner: torch.nn.Module) -> None:
            super().__init__()
            self.inner = inner

        def forward(self, pixel_values: torch.Tensor) -> torch.Tensor:
            return self.inner(pixel_values=pixel_values).pooler_output

    wrapped = Embed(model).eval()
    bake_position_embeddings(model, wrapped)
    return wrapped


def bake_position_embeddings(model, wrapped) -> None:
    """Freeze the interpolated position embeddings for the fixed 224x224 input.

    transformers interpolates them with bicubic resize on every forward pass; traced, that would
    become an ONNX Resize whose cubic coefficients differ from torch's. The input size is fixed,
    so the result is a constant: compute it once eagerly and return it while tracing.
    """
    import torch

    module = model.embeddings
    if not hasattr(module, "interpolate_pos_encoding"):
        raise RuntimeError("Dinov2Embeddings.interpolate_pos_encoding not found; transformers layout changed?")
    original = module.interpolate_pos_encoding
    cache: list[torch.Tensor] = []

    def frozen(embeddings, height, width):
        if not cache:
            cache.append(original(embeddings, height, width).detach().clone())
        if (height, width) != (SIZE, SIZE):
            raise RuntimeError(f"baked for {SIZE}x{SIZE}, got {height}x{width}")
        return cache[0]

    module.interpolate_pos_encoding = frozen
    with torch.no_grad():
        wrapped(torch.zeros(1, 3, SIZE, SIZE))  # eager pass fills the cache
    if not cache:
        raise RuntimeError("position embeddings were not computed; transformers layout changed?")


def convert(wrapped, out: Path) -> None:
    import onnx
    import torch

    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        raw = Path(tmp) / "raw.onnx"
        with torch.no_grad():
            torch.onnx.export(
                wrapped,
                (torch.zeros(1, 3, SIZE, SIZE),),
                str(raw),
                input_names=["pixel_values"],
                output_names=["embedding"],
                opset_version=OPSET,
                dynamo=False,
                do_constant_folding=True,
            )
        proto = onnx.load(str(raw))
    ops = {n.op_type for n in proto.graph.node}
    if "Resize" in ops or "Upsample" in ops:
        raise SystemExit("the graph still interpolates position embeddings (Resize op found)")
    proto.doc_string = (
        f"DINOv2-S ({HF_REPO}@{HF_REVISION[:12]}), Apache-2.0. Input pixel_values [1,3,224,224] RGB "
        "/255 ImageNet mean/std; output embedding [1,384] = pooler_output (CLS after the final "
        "LayerNorm), not normalised."
    )
    onnx.checker.check_model(proto)
    with tempfile.NamedTemporaryFile(dir=out.parent, suffix=".onnx.part", delete=False) as f:
        f.write(proto.SerializeToString())
        tmp_file = Path(f.name)
    tmp_file.replace(out)


def verify(wrapped, out: Path) -> dict:
    import onnxruntime as ort
    import torch

    sess = ort.InferenceSession(str(out), providers=["CPUExecutionProvider"])
    inputs = [(i.name, i.shape, i.type) for i in sess.get_inputs()]
    outputs = [(o.name, o.shape, o.type) for o in sess.get_outputs()]
    if inputs != [("pixel_values", [1, 3, SIZE, SIZE], "tensor(float)")] or outputs != [
        ("embedding", [1, DIM], "tensor(float)")
    ]:
        raise SystemExit(f"unexpected I/O: inputs {inputs}, outputs {outputs}")

    images, embeddings, worst = [], [], 0.0
    for recipe in RECIPES:
        rgb = make_image(recipe)
        x = preprocess(rgb)
        with torch.no_grad():
            ref = wrapped(torch.from_numpy(x)).numpy()
        (got,) = sess.run(["embedding"], {"pixel_values": x})
        err = float(np.max(np.abs(got - ref)))
        worst = max(worst, err)
        print(f"  {recipe['name']:<13} ONNX vs torch max abs {err:.2e}")
        v = got[0].astype(np.float64)
        v /= np.linalg.norm(v)
        images.append({**recipe, "rgbSha256": hashlib.sha256(rgb.tobytes()).hexdigest()})
        embeddings.append([round(float(e), 8) for e in v])
    if worst > VERIFY_ABS:
        raise SystemExit(f"ONNX output differs from torch by {worst:.2e} > {VERIFY_ABS}")
    return {"inputs": inputs, "outputs": outputs, "maxAbs": worst, "images": images, "embeddings": embeddings}


def write_fixture(path: Path, model_sha: str, checked: dict) -> None:
    fixture = {
        "model": "dinov2-s",
        "modelSha256": model_sha,
        "source": f"https://huggingface.co/{HF_REPO} @ {HF_REVISION}",
        "input": "pixel_values [1,3,224,224] f32: RGB bytes /255, minus ImageNet mean, over std, NCHW",
        "note": "Synthetic images only (integer recipes, see tools/export-dinov2/export.py). "
        "embeddings[i] is the L2-normalised ONNX Runtime CPU output for images[i].",
        "images": checked["images"],
        "embeddings": checked["embeddings"],
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(fixture, indent=1) + "\n")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=REPO / "models" / "dinov2-s.onnx")
    ap.add_argument("--fixture", type=Path, default=FIXTURE, help="reference embeddings for the Rust parity test")
    ap.add_argument("--no-fixture", action="store_true", help="do not write the reference fixture")
    args = ap.parse_args()

    src = cache_dir()
    for name, sha in SOURCES.items():
        fetch(f"{SOURCE_BASE}/{name}", src / name, sha)

    import torch

    torch.manual_seed(0)
    wrapped = load_model(src)
    convert(wrapped, args.out)
    checked = verify(wrapped, args.out)
    model_sha = sha256_file(args.out)
    if not args.no_fixture:
        write_fixture(args.fixture, model_sha, checked)
        print(f"fixture -> {args.fixture}")

    size = args.out.stat().st_size
    print(f"\n{args.out}")
    for name, shape, dtype in checked["inputs"]:
        print(f"  input  {name}: {shape} {dtype}")
    for name, shape, dtype in checked["outputs"]:
        print(f"  output {name}: {shape} {dtype}")
    print(f"  opset  {OPSET}")
    print(f"  check  ONNX vs torch max abs {checked['maxAbs']:.2e} on {len(RECIPES)} synthetic images")
    print(f"  size   {size} bytes ({size / 1e6:.1f} MB)")
    print(f"  sha256 {model_sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Fetch OpenMMLab's RTMPose-m AP-10K ONNX model for DoggoDash and pin it to a static shape.

Offline tooling only. Run from the repo root:

    uv run --project tools/export-rtmpose python tools/export-rtmpose/export.py

What it does:

1. Downloads OpenMMLab's ONNX SDK zip for ``rtmpose-m_simcc-ap10k`` (the "onnx" link of the
   RTMPose-m AP-10K row in mmpose's projects/rtmpose/README.md) and checks the sha256 of the zip
   and of the ``end2end.onnx`` inside it. Nothing else is fetched and no remote code runs.
2. Pins the dynamic batch axis to 1 and the keypoint axis to 17, drops the stale intermediate
   shape annotations, re-runs ONNX shape inference, sets a doc string and metadata (source,
   licence, keypoint order), checks the model and writes it atomically to
   ``models/rtmpose-m-ap10k.onnx`` (gitignored). The graph itself (247 nodes, opset 11) is not
   changed, and the same input bytes always give the same output bytes.
3. Asserts the I/O with ONNX Runtime (CPU): input ``input`` [1, 3, 256, 256] float32, outputs
   ``simcc_x`` [1, 17, 512] and ``simcc_y`` [1, 17, 512] float32, and checks that the pinned
   model gives exactly the outputs of the original one on synthetic images.
4. Writes crates/dd-vision/tests/fixtures/rtmpose_reference.json (the model sha256, integer image
   recipes with the sha256 of each image's RGB bytes, and per keypoint the SimCC argmax, maximum,
   decoded keypoint and a strided sample of the raw outputs) for the Rust parity test, and prints
   the sha256, size and I/O for models/MODELS.md.

Downloads are cached under ~/.cache/doggodash/export-rtmpose (or $XDG_CACHE_HOME).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import tempfile
import urllib.request
import zipfile
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parents[2]

STEM = "rtmpose-m_simcc-ap10k_pt-aic-coco_210e-256x256-7a041aa1_20230206"
ZIP_URL = f"https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/{STEM}.zip"
ZIP_SHA256 = "2d75445331cf2f21d6e164430f96ffa765cd874872965ae1736932dda03987f0"  # 50709303 bytes
ZIP_MEMBER = f"20230831/rtmpose_onnx/{STEM}/end2end.onnx"
MEMBER_SHA256 = "1cfd1c86e0d9e5d5f95178bcd95ee9a4e8386a624cd3c57519f27ff58cac7f28"  # 54478120 bytes
# The PyTorch checkpoint the ONNX was exported from (detail.json in the zip). Not used by this
# tool; pinned for the manual fallback export described in README.md.
PTH_URL = f"https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/{STEM}.pth"
PTH_SHA256 = "896e3665d849ef7eb9b6ec0995955796cc9810f024fa0aa0bdc18acb0d68bf52"  # 54721413 bytes
SOURCE = "OpenMMLab mmpose RTMPose-m AP-10K (" + STEM + "), Apache-2.0"

SIZE = 256
KEYPOINTS = 17
BINS = 512  # SIZE * SIMCC_SPLIT_RATIO
SIMCC_SPLIT_RATIO = 2.0
# AP-10K keypoint order (mmpose configs/_base_/datasets/ap10k.py).
KEYPOINT_NAMES = [
    "left_eye",
    "right_eye",
    "nose",
    "neck",
    "tail_root",
    "left_shoulder",
    "left_elbow",
    "left_front_paw",
    "right_shoulder",
    "right_elbow",
    "right_front_paw",
    "left_hip",
    "left_knee",
    "left_back_paw",
    "right_hip",
    "right_knee",
    "right_back_paw",
]
# mmpose's data preprocessor for this config: RGB, mean/std on 0..255 (= ImageNet mean/std * 255).
MEAN = np.array([123.675, 116.28, 103.53], dtype=np.float32)
STD = np.array([58.395, 57.12, 57.375], dtype=np.float32)
VERIFY_ABS = 1e-4
SAMPLE_STRIDE = 32  # raw SimCC values kept in the fixture: every 32nd bin, 16 per keypoint and axis
FIXTURE = REPO / "crates" / "dd-vision" / "tests" / "fixtures" / "rtmpose_reference.json"
EXPECTED_INPUTS = [("input", [1, 3, SIZE, SIZE], "tensor(float)")]
EXPECTED_OUTPUTS = [
    ("simcc_x", [1, KEYPOINTS, BINS], "tensor(float)"),
    ("simcc_y", [1, KEYPOINTS, BINS], "tensor(float)"),
]

# Synthetic test images: 256x256 RGB, row-major, 3 bytes per pixel, built from integer formulas
# so the Rust parity test can regenerate them exactly. x is the column, y the row, 0..255; `//`
# is integer division (all operands are non-negative), `%` the remainder.
RECIPES = [
    {
        "name": "gradient",
        "kind": "gradient",
        "formula": "r = x*255//255, g = y*255//255, b = (x+y)*255//510",
    },
    {
        "name": "checkerboard",
        "kind": "checkerboard",
        "cell": 32,
        "a": [230, 60, 40],
        "b": [30, 90, 200],
        "formula": "a if (x//cell + y//cell) % 2 == 0 else b",
    },
    {
        "name": "rings",
        "kind": "rings",
        "cx": 128,
        "cy": 112,
        "band": 700,
        "a": [250, 220, 40],
        "b": [20, 20, 20],
        "formula": "d2 = (x-cx)^2 + (y-cy)^2; a if (d2//band) % 2 == 0 else b",
    },
    {
        # A crude four-legged shape on grass: body, head, ears, legs and tail as filled ellipses,
        # painted in order (a later one covers an earlier one).
        "name": "silhouette",
        "kind": "ellipses",
        "background": [90, 140, 70],
        "ellipses": [
            {"cx": 120, "cy": 130, "rx": 70, "ry": 32, "color": [150, 110, 70]},
            {"cx": 200, "cy": 95, "rx": 26, "ry": 22, "color": [140, 100, 60]},
            {"cx": 222, "cy": 102, "rx": 12, "ry": 8, "color": [60, 40, 30]},
            {"cx": 192, "cy": 72, "rx": 7, "ry": 12, "color": [110, 80, 50]},
            {"cx": 75, "cy": 185, "rx": 9, "ry": 34, "color": [150, 110, 70]},
            {"cx": 100, "cy": 188, "rx": 9, "ry": 34, "color": [140, 100, 60]},
            {"cx": 150, "cy": 185, "rx": 9, "ry": 34, "color": [150, 110, 70]},
            {"cx": 172, "cy": 188, "rx": 9, "ry": 34, "color": [140, 100, 60]},
            {"cx": 40, "cy": 105, "rx": 24, "ry": 6, "color": [150, 110, 70]},
        ],
        "formula": "background, then for each ellipse in order: color if "
        "(x-cx)^2*ry^2 + (y-cy)^2*rx^2 <= rx^2*ry^2",
    },
]


def cache_dir() -> Path:
    base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    d = base / "doggodash" / "export-rtmpose"
    d.mkdir(parents=True, exist_ok=True)
    return d


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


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


def read_member(zip_path: Path, member: str, sha256: str) -> bytes:
    """The bytes of one zip member, refused unless they have the pinned sha256."""
    with zipfile.ZipFile(zip_path) as z:
        try:
            data = z.read(member)
        except KeyError:
            raise SystemExit(f"{member} not found in {zip_path}") from None
    got = sha256_bytes(data)
    if got != sha256:
        raise SystemExit(f"sha256 mismatch for {member}: expected {sha256}, got {got}")
    return data


def make_image(recipe: dict) -> np.ndarray:
    """The recipe's image as uint8 [256, 256, 3] (HWC, RGB)."""
    y, x = np.mgrid[0:SIZE, 0:SIZE].astype(np.int64)
    kind = recipe["kind"]
    if kind == "gradient":
        img = np.stack([x * 255 // 255, y * 255 // 255, (x + y) * 255 // 510], axis=-1)
    elif kind == "checkerboard":
        cell = recipe["cell"]
        pick_a = ((x // cell + y // cell) % 2 == 0)[..., None]
        img = np.where(pick_a, np.array(recipe["a"]), np.array(recipe["b"]))
    elif kind == "rings":
        d2 = (x - recipe["cx"]) ** 2 + (y - recipe["cy"]) ** 2
        pick_a = ((d2 // recipe["band"]) % 2 == 0)[..., None]
        img = np.where(pick_a, np.array(recipe["a"]), np.array(recipe["b"]))
    elif kind == "ellipses":
        img = np.broadcast_to(np.array(recipe["background"]), (SIZE, SIZE, 3)).copy()
        for e in recipe["ellipses"]:
            rx2, ry2 = e["rx"] ** 2, e["ry"] ** 2
            inside = (x - e["cx"]) ** 2 * ry2 + (y - e["cy"]) ** 2 * rx2 <= rx2 * ry2
            img[inside] = e["color"]
    else:
        raise ValueError(f"unknown recipe kind {kind}")
    return img.astype(np.uint8)


def preprocess(rgb: np.ndarray) -> np.ndarray:
    """uint8 [256, 256, 3] -> float32 [1, 3, 256, 256]: (value - mean) / std in f32, NCHW."""
    x = (rgb.astype(np.float32) - MEAN) / STD
    return np.ascontiguousarray(x.transpose(2, 0, 1)[None], dtype=np.float32)


def decode_simcc(simcc_x: np.ndarray, simcc_y: np.ndarray) -> list[list[float]]:
    """mmpose's SimCC decode (get_simcc_maximum, normalize=False) for one image.

    simcc_x, simcc_y: [17, 512]. Returns per keypoint [x, y, score] in model-input pixels
    (0..256): x = argmax / split ratio, score = min(max_x, max_y). The first maximum wins a tie
    (numpy argmax). A keypoint whose score is <= 0 is [-1, -1, score], as in mmpose.
    """
    out = []
    for k in range(simcc_x.shape[0]):
        ix, iy = int(np.argmax(simcc_x[k])), int(np.argmax(simcc_y[k]))
        score = float(min(simcc_x[k, ix], simcc_y[k, iy]))
        if score <= 0.0:
            out.append([-1.0, -1.0, score])
        else:
            out.append([ix / SIMCC_SPLIT_RATIO, iy / SIMCC_SPLIT_RATIO, score])
    return out


def pin_static_shapes(proto, batch: int = 1, keypoints: int = KEYPOINTS):
    """Pin every graph input/output's symbolic dims: axis 0 -> batch, axis 1 of outputs -> keypoints.

    The SDK model has a dynamic ``batch`` axis and a symbolic keypoint axis on its outputs. The
    intermediate value_info carries the same symbols, so it is dropped and re-inferred.
    """
    import onnx

    for i, v in enumerate(list(proto.graph.input) + list(proto.graph.output)):
        is_output = i >= len(proto.graph.input)
        dims = v.type.tensor_type.shape.dim
        for axis, d in enumerate(dims):
            if d.dim_value:
                continue
            if axis == 0:
                d.dim_value = batch
            elif axis == 1 and is_output:
                d.dim_value = keypoints
            else:
                raise SystemExit(f"unexpected symbolic axis {axis} ({d.dim_param}) on {v.name}")
    del proto.graph.value_info[:]
    return onnx.shape_inference.infer_shapes(proto, strict_mode=True)


def convert(data: bytes, out: Path) -> bytes:
    """Pin shapes, annotate, check and write atomically. Returns the written bytes."""
    import onnx

    proto = onnx.load_from_string(data)
    proto = pin_static_shapes(proto)
    proto.doc_string = (
        f"{SOURCE}. Input input [1,3,256,256] RGB, (v - mean) / std with mean "
        "[123.675,116.28,103.53], std [58.395,57.12,57.375] on 0..255, top-down affine crop "
        "(box x1.25, aspect 1:1). Outputs simcc_x, simcc_y [1,17,512]: SimCC logits, split ratio 2.0."
    )
    del proto.metadata_props[:]
    for key, value in [
        ("source", ZIP_URL),
        ("source_sha256", ZIP_SHA256),
        ("licence", "Apache-2.0 (mmpose code and weights); trained on AP-10K (CC-BY-4.0)"),
        ("keypoints", ",".join(KEYPOINT_NAMES)),
        ("simcc_split_ratio", "2.0"),
    ]:
        entry = proto.metadata_props.add()
        entry.key, entry.value = key, value
    onnx.checker.check_model(proto, full_check=True)
    blob = proto.SerializeToString(deterministic=True)
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=out.parent, suffix=".onnx.part", delete=False) as f:
        f.write(blob)
        tmp_file = Path(f.name)
    tmp_file.replace(out)
    return blob


def io_of(sess) -> tuple[list, list]:
    inputs = [(i.name, i.shape, i.type) for i in sess.get_inputs()]
    outputs = [(o.name, o.shape, o.type) for o in sess.get_outputs()]
    return inputs, outputs


def round_list(values, digits: int = 7) -> list[float]:
    return [float(f"{float(v):.{digits}g}") for v in values]


def verify(original: bytes, pinned: bytes) -> dict:
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1  # deterministic reductions for the fixture
    sess = ort.InferenceSession(pinned, opts, providers=["CPUExecutionProvider"])
    inputs, outputs = io_of(sess)
    if inputs != EXPECTED_INPUTS or outputs != EXPECTED_OUTPUTS:
        raise SystemExit(f"unexpected I/O: inputs {inputs}, outputs {outputs}")
    ref = ort.InferenceSession(original, opts, providers=["CPUExecutionProvider"])

    images, worst = [], 0.0
    for recipe in RECIPES:
        rgb = make_image(recipe)
        x = preprocess(rgb)
        sx, sy = sess.run(["simcc_x", "simcc_y"], {"input": x})
        rx, ry = ref.run(["simcc_x", "simcc_y"], {"input": x})
        err = float(max(np.max(np.abs(sx - rx)), np.max(np.abs(sy - ry))))
        worst = max(worst, err)
        if not (np.array_equal(sx.argmax(-1), rx.argmax(-1)) and np.array_equal(sy.argmax(-1), ry.argmax(-1))):
            raise SystemExit(f"pinned model decodes other keypoints than the original on {recipe['name']}")
        sx, sy = sx[0], sy[0]
        kps = decode_simcc(sx, sy)
        mean_score = sum(k[2] for k in kps) / len(kps)
        print(f"  {recipe['name']:<13} pinned vs original max abs {err:.2e}, mean score {mean_score:.3f}")
        images.append(
            {
                **recipe,
                "rgbSha256": sha256_bytes(rgb.tobytes()),
                "simccXArgmax": [int(np.argmax(r)) for r in sx],
                "simccYArgmax": [int(np.argmax(r)) for r in sy],
                "simccXMax": round_list(sx.max(axis=1)),
                "simccYMax": round_list(sy.max(axis=1)),
                "keypoints": [round_list(k) for k in kps],
                "simccXSample": [round_list(r[::SAMPLE_STRIDE]) for r in sx],
                "simccYSample": [round_list(r[::SAMPLE_STRIDE]) for r in sy],
            }
        )
    if worst > VERIFY_ABS:
        raise SystemExit(f"pinned model differs from the original by {worst:.2e} > {VERIFY_ABS}")
    return {"inputs": inputs, "outputs": outputs, "maxAbs": worst, "images": images}


def write_fixture(path: Path, model_sha: str, checked: dict) -> None:
    fixture = {
        "model": "rtmpose-m-ap10k",
        "modelSha256": model_sha,
        "source": f"{ZIP_URL} (sha256 {ZIP_SHA256}), member end2end.onnx, shapes pinned",
        "input": "input [1,3,256,256] f32: RGB bytes, (v - mean) / std, NCHW",
        "mean": [float(m) for m in MEAN],
        "std": [float(s) for s in STD],
        "keypointNames": KEYPOINT_NAMES,
        "simccSplitRatio": SIMCC_SPLIT_RATIO,
        "sampleStride": SAMPLE_STRIDE,
        "note": "Synthetic images only (integer recipes, see tools/export-rtmpose/export.py). Per "
        "image: SimCC argmax and max per keypoint, keypoints [x, y, score] in model-input pixels "
        "(argmax / 2, score = min(maxX, maxY)), and simcc*Sample[k] = raw output row k at bins "
        "0, 32, ..., 480. ONNX Runtime CPU, one intra-op thread.",
        "images": checked["images"],
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(fixture, indent=1) + "\n")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=REPO / "models" / "rtmpose-m-ap10k.onnx")
    ap.add_argument("--fixture", type=Path, default=FIXTURE, help="reference outputs for the Rust parity test")
    ap.add_argument("--no-fixture", action="store_true", help="do not write the reference fixture")
    args = ap.parse_args()

    zip_path = fetch(ZIP_URL, cache_dir() / f"{STEM}.zip", ZIP_SHA256)
    original = read_member(zip_path, ZIP_MEMBER, MEMBER_SHA256)
    pinned = convert(original, args.out)
    checked = verify(original, pinned)
    model_sha = sha256_bytes(pinned)
    if sha256_file(args.out) != model_sha:
        raise SystemExit(f"{args.out} changed while it was being checked")
    if not args.no_fixture:
        write_fixture(args.fixture, model_sha, checked)
        print(f"fixture -> {args.fixture}")

    size = args.out.stat().st_size
    print(f"\n{args.out}")
    for name, shape, dtype in checked["inputs"]:
        print(f"  input  {name}: {shape} {dtype}")
    for name, shape, dtype in checked["outputs"]:
        print(f"  output {name}: {shape} {dtype}")
    print("  opset  11 (as published)")
    print(f"  check  pinned vs original max abs {checked['maxAbs']:.2e} on {len(RECIPES)} synthetic images")
    print(f"  size   {size} bytes ({size / 1e6:.1f} MB)")
    print(f"  sha256 {model_sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

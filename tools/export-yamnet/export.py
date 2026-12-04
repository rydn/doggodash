"""Export Google's YAMNet (Apache-2.0, AudioSet-trained) to ONNX for DoggoDash.

Offline tooling only. Run from the repo root:

    uv run --project tools/export-yamnet python tools/export-yamnet/export.py

What it does:

1. Downloads research/audioset/yamnet/{yamnet.py, params.py, features.py, yamnet_class_map.csv}
   from tensorflow/models at a pinned commit and checks each file's sha256.
2. Downloads the official weights (storage.googleapis.com/audioset/yamnet.h5) and checks their
   pinned sha256.
3. Builds the core network only: Input ``patches`` [N, 96, 64] (log-mel patches, see
   tools/audio-reference/yamnet_mel.py) -> yamnet.yamnet() -> (scores, embeddings). The
   waveform front end is not exported; dd-audio computes it in Rust.
4. Loads the weights, converts with tf2onnx (opset 17, dynamic batch) and renames the outputs
   to ``scores`` [N, 521] (sigmoid, AudioSet class index) and ``embeddings`` [N, 1024].
5. Checks ONNX Runtime against Keras on 16 random patches (max abs error <= 1e-4).
6. Prints the sha256, size and I/O of models/yamnet.onnx (gitignored) for models/MODELS.md, and
   copies the class map to crates/dd-audio/data/yamnet_class_map.csv.

Downloads are cached under ~/.cache/doggodash/export-yamnet (or $XDG_CACHE_HOME).
"""

from __future__ import annotations

import argparse
import hashlib
import importlib
import os
import shutil
import sys
import tempfile
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]

MODELS_COMMIT = "c14bf9ad91962cf189f9f58db2132c06247fcd53"  # tensorflow/models, 2025-02-18
SOURCE_BASE = f"https://raw.githubusercontent.com/tensorflow/models/{MODELS_COMMIT}/research/audioset/yamnet"
SOURCES = {
    "yamnet.py": "7ef3df32b7ecb782490b5a04d7581a23cfcf701dbf476bc4d03deefe22cdb040",
    "params.py": "925bb1e62461016031f98aea09aeac28975dd516f5747513767de5d1b06b6145",
    "features.py": "e6cd53f81d072c7c43be4c7fff2b9dd0c5ccc7d64f2fbcfc85b44013d6d2ed5e",
    "yamnet_class_map.csv": "cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2",
}
WEIGHTS_URL = "https://storage.googleapis.com/audioset/yamnet.h5"
WEIGHTS_SHA256 = "13c3308955bbfaef262f175ac9c40e47b134573a93984f009220dd7cc12a1744"  # 15296092 bytes

OPSET = 17
PATCH_FRAMES, MEL_BANDS, NUM_CLASSES, EMBEDDING = 96, 64, 521, 1024
VERIFY_PATCHES = 16
VERIFY_ABS = 1e-4
CLASS_MAP_DEST = REPO / "crates" / "dd-audio" / "data" / "yamnet_class_map.csv"


def cache_dir() -> Path:
    base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    d = base / "doggodash" / "export-yamnet" / MODELS_COMMIT[:12]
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
    with urllib.request.urlopen(url, timeout=120) as r, tmp.open("wb") as f:  # noqa: S310 (fixed https URLs)
        shutil.copyfileobj(r, f)
    got = sha256_file(tmp)
    if got != sha256:
        tmp.unlink()
        raise SystemExit(f"sha256 mismatch for {url}: expected {sha256}, got {got}")
    tmp.replace(dest)
    return dest


def build_keras(src: Path, weights: Path):  # noqa: ANN201 (tf_keras.Model)
    sys.path.insert(0, str(src))
    import params as yamnet_params  # type: ignore[import-not-found]
    import tf_keras
    import yamnet as yamnet_lib  # type: ignore[import-not-found]

    importlib.reload(yamnet_params)
    params = yamnet_params.Params()
    patches = tf_keras.layers.Input(shape=(PATCH_FRAMES, MEL_BANDS), dtype="float32", name="patches")
    scores, embeddings = yamnet_lib.yamnet(patches, params)
    model = tf_keras.Model(inputs=patches, outputs=[scores, embeddings], name="yamnet_patches")
    # The .h5 holds yamnet_frames_model's weights; the front-end layers there have none, so the
    # weighted layers line up one to one in topological order.
    model.load_weights(str(weights))
    return model


def rename_outputs(model_proto, names: list[str]) -> None:  # noqa: ANN001 (onnx.ModelProto)
    graph = model_proto.graph
    for out, new in zip(graph.output, names, strict=True):
        old = out.name
        if old == new:
            continue
        for node in graph.node:
            node.output[:] = [new if o == old else o for o in node.output]
            node.input[:] = [new if i == old else i for i in node.input]
        out.name = new


def name_batch_dim(model_proto, name: str = "N") -> None:  # noqa: ANN001 (onnx.ModelProto)
    """Give the dynamic batch dimension one readable name on every input and output."""
    for value in [*model_proto.graph.input, *model_proto.graph.output]:
        dim = value.type.tensor_type.shape.dim[0]
        if not dim.HasField("dim_value"):
            dim.dim_param = name


def convert(model, out: Path) -> None:  # noqa: ANN001
    import onnx
    import tensorflow as tf
    import tf2onnx

    spec = (tf.TensorSpec((None, PATCH_FRAMES, MEL_BANDS), tf.float32, name="patches"),)
    proto, _ = tf2onnx.convert.from_keras(model, input_signature=spec, opset=OPSET)
    rename_outputs(proto, ["scores", "embeddings"])
    name_batch_dim(proto)
    proto.doc_string = (
        f"YAMNet (tensorflow/models@{MODELS_COMMIT[:12]}, yamnet.h5 sha256 {WEIGHTS_SHA256[:16]}...), "
        "Apache-2.0. Input patches [N,96,64] log-mel; outputs scores [N,521] sigmoid, embeddings [N,1024]."
    )
    onnx.checker.check_model(proto)
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=out.parent, suffix=".onnx.part", delete=False) as f:
        f.write(proto.SerializeToString())
        tmp = Path(f.name)
    tmp.replace(out)


def verify(model, out: Path) -> dict:  # noqa: ANN001
    import numpy as np
    import onnxruntime as ort

    sess = ort.InferenceSession(str(out), providers=["CPUExecutionProvider"])
    inputs = [(i.name, i.shape, i.type) for i in sess.get_inputs()]
    outputs = [(o.name, o.shape, o.type) for o in sess.get_outputs()]
    if [i[0] for i in inputs] != ["patches"] or [o[0] for o in outputs] != ["scores", "embeddings"]:
        raise SystemExit(f"unexpected I/O: inputs {inputs}, outputs {outputs}")
    rng = np.random.default_rng(0)
    # Realistic log-mel range: ln(0.001) = -6.9 (silence) up to about +3.
    x = rng.uniform(-6.9, 3.0, size=(VERIFY_PATCHES, PATCH_FRAMES, MEL_BANDS)).astype(np.float32)
    k_scores, k_emb = (t.numpy() if hasattr(t, "numpy") else t for t in model(x, training=False))
    o_scores, o_emb = sess.run(["scores", "embeddings"], {"patches": x})
    if o_scores.shape != (VERIFY_PATCHES, NUM_CLASSES) or o_emb.shape != (VERIFY_PATCHES, EMBEDDING):
        raise SystemExit(f"unexpected output shapes {o_scores.shape}, {o_emb.shape}")
    err_s = float(np.max(np.abs(o_scores - k_scores)))
    err_e = float(np.max(np.abs(o_emb - k_emb)))
    print(f"ONNX vs Keras on {VERIFY_PATCHES} random patches: scores {err_s:.2e}, embeddings {err_e:.2e}")
    if max(err_s, err_e) > VERIFY_ABS:
        raise SystemExit(f"ONNX output differs from Keras by more than {VERIFY_ABS}")
    return {"inputs": inputs, "outputs": outputs, "scoresAbs": err_s, "embeddingsAbs": err_e}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=REPO / "models" / "yamnet.onnx")
    ap.add_argument("--no-class-map", action="store_true", help="do not copy the class map into crates/dd-audio")
    args = ap.parse_args()

    src = cache_dir()
    for name, sha in SOURCES.items():
        fetch(f"{SOURCE_BASE}/{name}", src / name, sha)
    weights = fetch(WEIGHTS_URL, src / "yamnet.h5", WEIGHTS_SHA256)

    model = build_keras(src, weights)
    convert(model, args.out)
    io = verify(model, args.out)

    if not args.no_class_map:
        CLASS_MAP_DEST.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src / "yamnet_class_map.csv", CLASS_MAP_DEST)
        print(f"class map -> {CLASS_MAP_DEST.relative_to(REPO)}")

    size = args.out.stat().st_size
    print(f"\n{args.out}")
    for name, shape, dtype in io["inputs"]:
        print(f"  input  {name}: {shape} {dtype}")
    for name, shape, dtype in io["outputs"]:
        print(f"  output {name}: {shape} {dtype}")
    print(f"  opset  {OPSET}")
    print(f"  size   {size} bytes ({size / 1e6:.1f} MB)")
    print(f"  sha256 {sha256_file(args.out)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

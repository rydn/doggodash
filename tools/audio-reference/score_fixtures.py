"""Run models/yamnet.onnx on every fixture and write the reference scores for dd-audio.

Manual (needs the gitignored model; never in CI). Run from the repo root after an export:

    uv run --project tools/audio-reference --frozen --extra model python tools/audio-reference/score_fixtures.py

For each clip in crates/dd-audio/tests/fixtures/manifest.json it takes the numpy log-mel patches
(yamnet_mel.patches of the committed .logmel.f32), runs ONNX Runtime on the CPU and writes
``<name>.scores.json``:

    {"model": "yamnet", "modelSha256": "...", "kindMids": {...},
     "patches": [{"startMs": 0, "bark": .., "howl": .., "whine": .., "growl": .., "dog": ..,
                  "top5": [[classIndex, score], ...]}, ...]}

Kind scores follow design-3 (model/classes.rs): each kind is the max over its AudioSet mids,
bark = max(Bark, Yip, Bow-wow, Dog), dog = Dog on its own. crates/dd-audio/tests/scores.rs
compares YamnetTagger with these (<= 2e-3 abs) when DD_YAMNET_MODEL points at a model with the
same sha256.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))

import yamnet_mel as ym  # noqa: E402
from make_fixtures import format_json  # noqa: E402

FIXTURES = REPO / "crates" / "dd-audio" / "tests" / "fixtures"
CLASS_MAP = REPO / "crates" / "dd-audio" / "data" / "yamnet_class_map.csv"

KIND_MIDS = {
    "bark": ["/m/05tny_", "/m/07r_k2n", "/m/07rc7d9", "/m/0bt9lr"],  # Bark, Yip, Bow-wow, Dog
    "howl": ["/m/07qf0zm"],  # Howl
    "whine": ["/t/dd00136"],  # Whimper (dog)
    "growl": ["/m/0ghcn6"],  # Growling
    "dog": ["/m/0bt9lr"],  # Dog
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def class_indices() -> dict[str, list[int]]:
    with CLASS_MAP.open(newline="") as f:
        by_mid = {row["mid"]: int(row["index"]) for row in csv.DictReader(f)}
    return {kind: [by_mid[m] for m in mids] for kind, mids in KIND_MIDS.items()}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", type=Path, default=REPO / "models" / "yamnet.onnx")
    args = ap.parse_args()

    import onnxruntime as ort

    if not args.model.exists():
        raise SystemExit(f"{args.model} not found; run tools/export-yamnet/export.py first")
    model_sha = sha256_file(args.model)
    sess = ort.InferenceSession(str(args.model), providers=["CPUExecutionProvider"])
    kinds = class_indices()
    manifest = json.loads((FIXTURES / "manifest.json").read_text())

    written = []
    for name, entry in manifest["files"].items():
        lm = np.fromfile(FIXTURES / f"{name}.logmel.f32", dtype="<f4").reshape(-1, ym.MEL_BANDS)
        patches = ym.patches(lm)
        scores = sess.run(["scores"], {"patches": patches})[0] if len(patches) else np.zeros((0, 521))
        rows = []
        for k, s in enumerate(scores):
            row: dict = {"startMs": entry["patchStartMs"][k]}
            for kind, idx in kinds.items():
                row[kind] = round(float(np.max(s[idx])), 6)
            top = np.argsort(-s, kind="stable")[:5]
            row["top5"] = [[int(i), round(float(s[i]), 6)] for i in top]
            rows.append(row)
        out = {
            "model": "yamnet",
            "modelSha256": model_sha,
            "kindMids": KIND_MIDS,
            "patches": rows,
        }
        path = FIXTURES / f"{name}.scores.json"
        path.write_text(json.dumps(out, indent=2) + "\n")
        written.append(path)
        peak = {kind: max((r[kind] for r in rows), default=0.0) for kind in kinds}
        print(f"{name:18} {len(rows):2} patches  " + "  ".join(f"{k}={v:.3f}" for k, v in peak.items()))
    format_json(written)
    print(f"model sha256 {model_sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

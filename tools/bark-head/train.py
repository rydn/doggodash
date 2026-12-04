"""Train the bark head: per-kind logistic regression over YAMNet embeddings.

Input: a dataset exported from the labelling page (POST /api/audio/export), i.e. a directory with
``labels.csv`` (file, cameraAlias, label, startMs, endMs, barkCount, episodeUuid) and
``clips/*.wav`` (16 kHz mono s16). Output: ``bark-head.json`` in the format crates/dd-audio
reads (``model/head.rs``)::

    {"version":1,"embedding":"yamnet","embeddingSha256":"…","kinds":[…],
     "weights":[[1024 floats] x K],"bias":[K],"suggestedThresholds":{…},
     "trainedOn":{"clips":N,"date":"YYYY-MM-DD",…}}

Pipeline: wav -> log-mel (tools/audio-reference/yamnet_mel.py, the reference the Rust DSP is
tested against) -> 0.96 s patches -> models/yamnet.onnx (onnxruntime, CPU) -> 1024-d embeddings.
Every patch of a clip carries the clip's label. Labels bark/howl/whine/growl are positives of
their kind and negatives of the others; not_dog (and the export's negative windows, any other
label) are negatives of every kind; other_dog and unsure are left out (ambiguous).

Training: for each kind with enough positives, L2-regularised logistic regression with balanced
class weights, fitted by Newton's method (IRLS) in numpy. 20 % of the clips (stratified by label,
seeded) are held back; the suggested threshold is the lowest one whose precision on that split is
at least --precision (0.9). Suggested thresholds are only shown in the UI; the settings
thresholds always apply.

Usage::

    uv run --project tools/bark-head python tools/bark-head/train.py <dataset dir> \\
        --model models/yamnet.onnx [--out models/bark-head.json]

Then configure ``analytics.audio_head`` and ``audio_head_sha256`` (printed) in the server config.
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import json
import sys
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "audio-reference"))
import yamnet_mel  # noqa: E402  (imported by path from tools/audio-reference)

KINDS = ("bark", "howl", "whine", "growl")
NEGATIVE_FOR_ALL = "not_dog"
EXCLUDED = ("other_dog", "unsure")
EMBEDDING_DIM = 1024
HEAD_VERSION = 1

# (patches [N, 96, 64] float32) -> embeddings [N, 1024] float32
Embedder = Callable[[np.ndarray], np.ndarray]


@dataclass(frozen=True)
class Clip:
    path: Path
    label: str


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def read_dataset(directory: Path) -> list[Clip]:
    """The clips of labels.csv that take part in training (other_dog and unsure are dropped)."""
    clips = []
    with (directory / "labels.csv").open(newline="") as f:
        for row in csv.DictReader(f):
            label = row["label"].strip()
            if label in EXCLUDED:
                continue
            path = Path(row["file"])
            if not path.is_absolute():
                path = directory / path
            clips.append(Clip(path, label))
    if not clips:
        raise SystemExit(f"{directory / 'labels.csv'}: no usable clips")
    return clips


def read_wav(path: Path) -> np.ndarray:
    """Float samples in [-1, 1) of a 16 kHz mono 16-bit WAV."""
    with wave.open(str(path), "rb") as w:
        if w.getframerate() != yamnet_mel.SAMPLE_RATE or w.getnchannels() != 1 or w.getsampwidth() != 2:
            raise SystemExit(
                f"{path}: expected 16 kHz mono s16, got {w.getframerate()} Hz, "
                f"{w.getnchannels()} channels, {8 * w.getsampwidth()} bit"
            )
        raw = w.readframes(w.getnframes())
    return yamnet_mel.s16_to_float(np.frombuffer(raw, dtype="<i2"))


def clip_patches(samples: np.ndarray) -> np.ndarray:
    """[P, 96, 64] patches; a clip shorter than one patch is padded with silence."""
    if len(samples) < yamnet_mel.PATCH_SAMPLES:
        samples = np.concatenate([samples, np.zeros(yamnet_mel.PATCH_SAMPLES - len(samples))])
    return yamnet_mel.patches(yamnet_mel.log_mel(samples))


def onnx_embedder(model: Path) -> Embedder:
    """YAMNet through onnxruntime (CPU): input `patches`, output `embeddings`."""
    import onnxruntime as ort

    session = ort.InferenceSession(str(model), providers=["CPUExecutionProvider"])

    def embed(patches: np.ndarray) -> np.ndarray:
        out = []
        for i in range(0, len(patches), 64):
            (emb,) = session.run(["embeddings"], {"patches": patches[i : i + 64].astype(np.float32)})
            out.append(emb)
        return np.concatenate(out).astype(np.float32)

    return embed


def embed_clips(clips: Sequence[Clip], embed: Embedder) -> tuple[np.ndarray, np.ndarray]:
    """Embeddings of every patch, and the index of the clip each came from."""
    xs, owners = [], []
    for i, clip in enumerate(clips):
        e = embed(clip_patches(read_wav(clip.path)))
        if e.ndim != 2 or e.shape[1] != EMBEDDING_DIM:
            raise SystemExit(f"embedder returned shape {e.shape}, expected [N, {EMBEDDING_DIM}]")
        xs.append(e)
        owners.append(np.full(len(e), i))
    return np.concatenate(xs).astype(np.float64), np.concatenate(owners)


def split_clips(labels: Sequence[str], val_fraction: float, seed: int) -> np.ndarray:
    """A boolean mask of validation clips: val_fraction of each label (at least one when a label
    has two or more clips), chosen with a seeded shuffle."""
    rng = np.random.default_rng(seed)
    val = np.zeros(len(labels), dtype=bool)
    for label in sorted(set(labels)):
        idx = np.flatnonzero(np.asarray(labels) == label)
        rng.shuffle(idx)
        n = int(round(val_fraction * len(idx)))
        if len(idx) >= 2:
            n = min(max(n, 1), len(idx) - 1)
        else:
            n = 0
        val[idx[:n]] = True
    return val


def sigmoid(z: np.ndarray) -> np.ndarray:
    return 0.5 * (1.0 + np.tanh(0.5 * z))


def fit_logistic(x: np.ndarray, y: np.ndarray, l2: float, iterations: int = 50) -> tuple[np.ndarray, float]:
    """Balanced, L2-regularised logistic regression by Newton's method. Returns (w, b)."""
    y = y.astype(np.float64)
    pos = max(float(y.sum()), 1.0)
    neg = max(float(len(y) - y.sum()), 1.0)
    # Balanced weights: each class contributes half of the total weight.
    sw = np.where(y > 0.5, len(y) / (2.0 * pos), len(y) / (2.0 * neg))
    xa = np.hstack([x, np.ones((len(x), 1))])
    theta = np.zeros(xa.shape[1])
    reg = np.full(xa.shape[1], l2 * len(y))
    reg[-1] = 0.0  # no penalty on the bias
    for _ in range(iterations):
        p = sigmoid(xa @ theta)
        grad = xa.T @ (sw * (p - y)) + reg * theta
        hess = (xa * (sw * p * (1.0 - p))[:, None]).T @ xa + np.diag(reg) + 1e-9 * np.eye(len(theta))
        step = np.linalg.solve(hess, grad)
        theta -= step
        if np.max(np.abs(step)) < 1e-7:
            break
    return theta[:-1], float(theta[-1])


def pick_threshold(scores: np.ndarray, y: np.ndarray, precision: float) -> float | None:
    """The lowest threshold whose precision is at least `precision` (most recall), or None."""
    best = None
    for t in np.unique(scores)[::-1]:
        predicted = scores >= t
        tp = int(np.sum(predicted & (y > 0.5)))
        if tp == 0:
            continue
        if tp / int(np.sum(predicted)) >= precision:
            best = float(t)
    return best


def train(
    dataset: Path,
    embed: Embedder,
    embedding_sha256: str,
    *,
    kinds: Sequence[str] = KINDS,
    l2: float = 1e-3,
    val_fraction: float = 0.2,
    precision: float = 0.9,
    min_positives: int = 5,
    seed: int = 0,
    today: str | None = None,
) -> dict:
    """Trains and returns the head as a dict (bark-head.json)."""
    clips = read_dataset(dataset)
    x, owners = embed_clips(clips, embed)
    labels = [c.label for c in clips]
    val_clip = split_clips(labels, val_fraction, seed)
    val = val_clip[owners]
    patch_labels = np.asarray(labels)[owners]

    head_kinds, weights, bias, suggested, report = [], [], [], {}, {}
    for kind in kinds:
        y = (patch_labels == kind).astype(np.float64)
        positives = int(np.sum([label == kind for label in labels]))
        if positives < min_positives:
            report[kind] = {"skipped": f"{positives} clips < {min_positives}"}
            continue
        w, b = fit_logistic(x[~val], y[~val], l2)
        head_kinds.append(kind)
        weights.append([round(float(v), 7) for v in w])
        bias.append(round(b, 7))
        entry = {"clips": positives, "trainPatches": int(np.sum(~val)), "valPatches": int(np.sum(val))}
        if np.any(val) and np.any(y[val] > 0.5):
            scores = sigmoid(x[val] @ w + b)
            t = pick_threshold(scores, y[val], precision)
            if t is not None:
                suggested[kind] = round(min(max(t, 0.05), 0.99), 4)
                hit = scores >= t
                entry["valRecall"] = float(np.sum(hit & (y[val] > 0.5)) / np.sum(y[val] > 0.5))
        report[kind] = entry
    if not head_kinds:
        raise SystemExit(f"no kind has {min_positives} or more labelled clips: {report}")
    return {
        "version": HEAD_VERSION,
        "embedding": "yamnet",
        "embeddingSha256": embedding_sha256,
        "kinds": head_kinds,
        "weights": weights,
        "bias": bias,
        "suggestedThresholds": suggested,
        "trainedOn": {
            "clips": len(clips),
            "patches": int(len(x)),
            "date": today or dt.date.today().isoformat(),
            "kinds": report,
        },
    }


def write_head(head: dict, out: Path) -> str:
    """Writes the head and returns its sha256."""
    out.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(head, separators=(",", ":")).encode()
    out.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("dataset", type=Path, help="exported dataset dir (labels.csv + clips/)")
    ap.add_argument("--model", type=Path, default=ROOT / "models" / "yamnet.onnx")
    ap.add_argument("--out", type=Path, default=ROOT / "models" / "bark-head.json")
    ap.add_argument("--kinds", default=",".join(KINDS))
    ap.add_argument("--l2", type=float, default=1e-3)
    ap.add_argument("--val", type=float, default=0.2, help="fraction of clips held back")
    ap.add_argument("--precision", type=float, default=0.9)
    ap.add_argument("--min-positives", type=int, default=5)
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args(argv)

    kinds = [k.strip() for k in args.kinds.split(",") if k.strip()]
    unknown = [k for k in kinds if k not in KINDS]
    if unknown:
        ap.error(f"unknown kinds {unknown}")
    if not args.model.is_file():
        ap.error(f"{args.model}: no such model (run tools/export-yamnet)")
    head = train(
        args.dataset,
        onnx_embedder(args.model),
        sha256_file(args.model),
        kinds=kinds,
        l2=args.l2,
        val_fraction=args.val,
        precision=args.precision,
        min_positives=args.min_positives,
        seed=args.seed,
    )
    sha = write_head(head, args.out)
    print(json.dumps(head["trainedOn"], indent=2))
    print(f"suggested thresholds: {head['suggestedThresholds']}")
    print(f"wrote {args.out}")
    print(f"audio_head_sha256: {sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

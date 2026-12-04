"""Train the posture head: a softmax (multinomial logistic) regression over crop embeddings.

Input: an identity dataset exported from the labelling page (POST /api/identity/export), i.e. a
directory with ``embeddings.jsonl``, one JSON object per line::

    {"embeddingId":"…","model":"dinov2-s","lighting":"day","vector":"<base64>",
     "identityLabel":"dog","postureLabel":"lying", …}

``vector`` is base64 (standard, padded) of 384 little-endian f32, L2-normalised, exactly as the
daemon produced it, so no model runs here. Only ``embeddings.jsonl`` is read; the crop images
next to it are never opened.

Held-out data is never read: the server refuses to export anything inside a held-out span, and
this trainer refuses a dataset in which any row is marked ``"heldOut": true`` (it stops before
training, it does not skip). Evaluate a head on the held-out day in the app, not here.

Output: ``posture-head.json`` in the format crates/dd-vision reads (``embed/posture.rs``)::

    {"version":1,"embedding":"dinov2-s","embeddingSha256":"…",
     "classes":["lying","sitting","standing","other"],
     "weights":[[384 floats] x 4],"bias":[4],"trainedOn":{"crops":N,"date":"YYYY-MM-DD",…}}

``embeddingSha256`` is the sha256 of the ONNX model the embeddings came from (the daemon refuses
the head with any other model); for the fake embedder used in tests it is ``"fake"``.

Training: rows with a posture label (and not labelled ``bad_crop``) are used. A seeded,
class-stratified 20 % is held back for a validation accuracy (grouped by ``trackId`` when the
export has it, so one track's crops stay on one side); the head is fitted on the rest with
class-balanced weights and L2 regularisation by Newton's method in numpy.

Usage::

    uv run --project tools/posture-head python tools/posture-head/train.py <dataset dir> \\
        --model models/dinov2-s.onnx [--out models/posture-head.json]

Then configure ``analytics.posture_head`` and ``posture_head_sha256`` (printed) in the server
config.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]

CLASSES = ("lying", "sitting", "standing", "other")
EMBEDDING_DIM = 384
HEAD_VERSION = 1
MODELS = ("dinov2-s", "fake")
EXCLUDED_IDENTITY = ("bad_crop",)
DATASET_FILE = "embeddings.jsonl"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


@dataclass(frozen=True)
class Example:
    embedding_id: str
    group: str  # trackId when exported, else the embedding id
    label: str
    vector: np.ndarray


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def decode_vector(b64: str) -> np.ndarray:
    """base64 of little-endian f32 -> float32 array."""
    raw = base64.b64decode(b64, validate=True)
    if len(raw) % 4:
        raise ValueError(f"vector is {len(raw)} bytes, not a multiple of 4")
    return np.frombuffer(raw, dtype="<f4").astype(np.float32)


def encode_vector(v: np.ndarray) -> str:
    return base64.b64encode(np.asarray(v, dtype="<f4").tobytes()).decode()


def read_dataset(directory: Path) -> tuple[str, list[Example]]:
    """The model name and the posture-labelled examples of an identity export.

    Refuses (SystemExit) a dataset with held-out rows, mixed or unknown models, or vectors of
    the wrong size."""
    path = directory / DATASET_FILE
    if not path.is_file():
        raise SystemExit(f"{path}: not found (export the dataset from the identity labelling page)")
    models: set[str] = set()
    examples: list[Example] = []
    with path.open() as f:
        for n, line in enumerate(f, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            where = f"{path}:{n}"
            if row.get("heldOut") is True:
                raise SystemExit(f"{where}: held-out row in the dataset; refusing to read held-out data")
            model = row.get("model")
            if model not in MODELS:
                raise SystemExit(f"{where}: unknown embedding model {model!r} (expected one of {MODELS})")
            models.add(model)
            label = row.get("postureLabel")
            if label is None or row.get("identityLabel") in EXCLUDED_IDENTITY:
                continue
            if label not in CLASSES:
                raise SystemExit(f"{where}: unknown posture label {label!r}")
            vector = decode_vector(row["vector"])
            if vector.shape != (EMBEDDING_DIM,) or not np.all(np.isfinite(vector)):
                raise SystemExit(f"{where}: vector has {vector.size} values, expected {EMBEDDING_DIM} finite")
            eid = str(row["embeddingId"])
            examples.append(Example(eid, str(row.get("trackId") or eid), label, vector))
    if len(models) > 1:
        raise SystemExit(f"{path}: embeddings from several models {sorted(models)}; export one model at a time")
    if not examples:
        raise SystemExit(f"{path}: no posture-labelled crops")
    return models.pop(), examples


def split_groups(labels: Sequence[str], groups: Sequence[str], val_fraction: float, seed: int) -> np.ndarray:
    """A boolean validation mask: about val_fraction of each class's groups (at least one when a
    class has two or more groups), chosen with a seeded shuffle. A group is assigned by its first
    example's label, and all of its examples go to the same side."""
    rng = np.random.default_rng(seed)
    first_label: dict[str, str] = {}
    for label, group in zip(labels, groups, strict=True):
        first_label.setdefault(group, label)
    val_groups: set[str] = set()
    for label in CLASSES:
        members = sorted(g for g, lab in first_label.items() if lab == label)
        rng.shuffle(members)
        n = round(val_fraction * len(members))
        n = min(max(n, 1), len(members) - 1) if len(members) >= 2 else 0
        val_groups.update(members[:n])
    return np.array([g in val_groups for g in groups], dtype=bool)


def softmax(z: np.ndarray) -> np.ndarray:
    z = z - z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=1, keepdims=True)


def fit_softmax(x: np.ndarray, y: np.ndarray, k: int, l2: float, iterations: int = 50) -> tuple[np.ndarray, np.ndarray]:
    """Class-balanced, L2-regularised multinomial logistic regression by damped Newton's method.

    x [n, d], y [n] class indices. Returns (weights [k, d], bias [k]). The bias carries a tiny
    penalty so a class without examples keeps a finite (very negative) bias."""
    n, d = x.shape
    counts = np.bincount(y, minlength=k).astype(np.float64)
    present = int(np.sum(counts > 0))
    sw = n / (present * counts[y])  # each present class carries the same total weight
    xa = np.hstack([x, np.ones((n, 1))])
    da = d + 1
    onehot = np.eye(k)[y]
    reg = np.full(da, l2 * n)
    reg[-1] = 1e-6 * n
    reg_all = np.tile(reg, k)
    theta = np.zeros(k * da)

    def loss(t: np.ndarray) -> float:
        z = xa @ t.reshape(k, da).T
        zmax = z.max(axis=1, keepdims=True)
        logp = z - zmax - np.log(np.exp(z - zmax).sum(axis=1, keepdims=True))
        return float(-np.sum(sw * np.sum(onehot * logp, axis=1)) + 0.5 * np.sum(reg_all * t * t))

    current = loss(theta)
    for _ in range(iterations):
        p = softmax(xa @ theta.reshape(k, da).T)
        grad = ((sw[:, None] * (p - onehot)).T @ xa).reshape(-1) + reg_all * theta
        hess = np.empty((k * da, k * da))
        for a in range(k):
            for b in range(a, k):
                c = sw * p[:, a] * ((1.0 if a == b else 0.0) - p[:, b])
                block = (xa * c[:, None]).T @ xa
                hess[a * da : (a + 1) * da, b * da : (b + 1) * da] = block
                hess[b * da : (b + 1) * da, a * da : (a + 1) * da] = block.T
        hess += np.diag(reg_all) + 1e-9 * np.eye(k * da)
        step = np.linalg.solve(hess, grad)
        rate = 1.0
        while rate > 1e-4:
            candidate = theta - rate * step
            value = loss(candidate)
            if value <= current:
                break
            rate *= 0.5
        else:
            break
        theta, previous, current = candidate, current, value
        if np.max(np.abs(rate * step)) < 1e-7 or previous - current < 1e-10 * max(1.0, abs(current)):
            break
    t = theta.reshape(k, da)
    return t[:, :-1], t[:, -1]


def predict(head: dict, vectors: np.ndarray) -> np.ndarray:
    """Softmax probabilities [n, classes] of a head dict, as dd-vision computes them."""
    w = np.asarray(head["weights"], dtype=np.float64)
    b = np.asarray(head["bias"], dtype=np.float64)
    return softmax(np.asarray(vectors, dtype=np.float64) @ w.T + b)


def train(
    dataset: Path,
    embedding_sha256: str | None,
    *,
    l2: float = 1e-3,
    val_fraction: float = 0.2,
    min_per_class: int = 5,
    seed: int = 0,
    today: str | None = None,
) -> dict:
    """Trains and returns the head as a dict (posture-head.json)."""
    model, examples = read_dataset(dataset)
    if model == "fake":
        embedding_sha256 = "fake"
    elif embedding_sha256 is None or not SHA256_RE.match(embedding_sha256):
        raise SystemExit(f"embeddings come from {model}: give --model (the ONNX file) or --embedding-sha256")
    labels = [e.label for e in examples]
    per_class = {c: labels.count(c) for c in CLASSES}
    short = {c: n for c, n in per_class.items() if n < min_per_class}
    if short:
        raise SystemExit(f"classes with fewer than {min_per_class} labelled crops: {short} (all: {per_class})")

    x = np.stack([e.vector for e in examples]).astype(np.float64)
    y = np.array([CLASSES.index(label) for label in labels])
    val = split_groups(labels, [e.group for e in examples], val_fraction, seed)
    w, b = fit_softmax(x[~val], y[~val], len(CLASSES), l2)
    head = {
        "version": HEAD_VERSION,
        "embedding": model,
        "embeddingSha256": embedding_sha256,
        "classes": list(CLASSES),
        "weights": [[round(float(v), 7) for v in row] for row in w],
        "bias": [round(float(v), 7) for v in b],
    }
    trained_on: dict = {
        "crops": len(examples),
        "date": today or dt.date.today().isoformat(),
        "perClass": per_class,
        "trainCrops": int(np.sum(~val)),
        "valCrops": int(np.sum(val)),
        "l2": l2,
    }
    if np.any(val):
        pred = np.argmax(predict(head, x[val]), axis=1)
        trained_on["valAccuracy"] = round(float(np.mean(pred == y[val])), 4)
        confusion = np.zeros((len(CLASSES), len(CLASSES)), dtype=int)
        for truth, guess in zip(y[val], pred, strict=True):
            confusion[truth, guess] += 1
        trained_on["valConfusion"] = confusion.tolist()  # rows truth, columns prediction
    head["trainedOn"] = trained_on
    return head


def write_head(head: dict, out: Path) -> str:
    """Writes the head and returns its sha256."""
    out.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(head, separators=(",", ":")).encode()
    out.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("dataset", type=Path, help="exported identity dataset dir (embeddings.jsonl)")
    ap.add_argument("--model", type=Path, default=ROOT / "models" / "dinov2-s.onnx", help="ONNX model to hash")
    ap.add_argument("--embedding-sha256", help="sha256 of the embedding model, instead of hashing --model")
    ap.add_argument("--out", type=Path, default=ROOT / "models" / "posture-head.json")
    ap.add_argument("--l2", type=float, default=1e-3)
    ap.add_argument("--val", type=float, default=0.2, help="fraction of tracks held back for validation")
    ap.add_argument("--min-per-class", type=int, default=5)
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args(argv)

    sha = args.embedding_sha256
    if sha is None and args.model.is_file():
        sha = sha256_file(args.model)
    head = train(
        args.dataset,
        sha,
        l2=args.l2,
        val_fraction=args.val,
        min_per_class=args.min_per_class,
        seed=args.seed,
    )
    head_sha = write_head(head, args.out)
    print(json.dumps(head["trainedOn"], indent=2))
    print(f"wrote {args.out}")
    print(f"posture_head_sha256: {head_sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

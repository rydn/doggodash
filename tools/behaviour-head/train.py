"""Train the behaviour head: a 1-layer GRU over behaviour windows (eating, digging, toileting, other).

Input: a behaviour dataset exported by the server (``POST /api/behaviour/export``), i.e. a
directory with ``windows.jsonl``, one window per line::

    {"windowId":"…","trackId":12,"cameraId":"…","day":"2026-12-07","startMs":…,"endMs":…,
     "model":"dinov2-s","poseModel":"rtmpose-m-ap10k"|null,"windowSteps":6,"stepHz":2,
     "label":"eating","labelSource":"user"|"vlm","heldOut":false,
     "steps":[{"tMs":…,"vector":"<base64 384 LE f16>","pose":[[x,y,score] x 17]|null,
               "kinematics":[8 floats]}, …]}

The step layout and the features are specified in ``head.py``. Only ``windows.jsonl`` is read; no
model runs here (the vectors and poses are the daemon's own).

Held-out data is never read: the server refuses to export windows inside a held-out identity span,
and this trainer refuses a dataset in which any row is marked ``"heldOut": true`` (it stops before
training, it does not skip). Evaluate a head on the held-out spans in the app, not here.

Labels: ``user`` labels weigh 1; ``vlm`` weak labels weigh 0.3 and are used only for the positive
classes (eating, digging, toileting). ``not_visible`` windows are skipped. The loss is
class-balanced; the validation split is seeded and grouped by ``(trackId, day)``; training stops
early on the validation macro F1 (user labels only) and keeps the best epoch.

Output: ``models/behaviour-head.json`` (gitignored) in the format crates/dd-vision reads::

    {"version":1,"embedding":"dinov2-s","embeddingSha256":"…","pose":"rtmpose-m-ap10k"|null,
     "poseSha256":"…"|null,"classes":["eating","digging","toileting","other"],"windowSteps":6,
     "stepHz":2,"featureDim":443,"hiddenSize":64,"gru":{"wIh","wHh","bIh","bHh"},"out":{"w","b"},
     "norm":{"mean","std"},"trainedOn":{"windows","userLabels","weakLabels","date",…}}

Usage::

    uv run --project tools/behaviour-head python tools/behaviour-head/train.py <dataset dir> \\
        --model models/dinov2-s.onnx --pose-model models/rtmpose-m-ap10k.onnx \\
        [--out models/behaviour-head.json]
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
from torch import nn

import head as spec

ROOT = Path(__file__).resolve().parents[2]

CLASSES = spec.CLASSES
POSITIVE = ("eating", "digging", "toileting")
SKIPPED_LABELS = ("not_visible",)
EMBEDDING_MODELS = ("dinov2-s", "fake")
POSE_MODELS = ("rtmpose-m-ap10k", "fake")
SOURCES = {"user": 1.0, "vlm": 0.3}
DATASET_FILE = "windows.jsonl"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


@dataclass(frozen=True)
class Window:
    window_id: str
    group: str  # (trackId, day)
    label: int
    source: str
    features: np.ndarray  # [T, D] raw


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


@dataclass(frozen=True)
class Dataset:
    model: str
    pose_model: str | None
    window_steps: int
    step_hz: float
    windows: list[Window]
    skipped: int


def read_dataset(directory: Path) -> Dataset:
    """The labelled windows of a behaviour export.

    Refuses (SystemExit) a dataset with held-out rows, mixed or unknown models, mixed window
    shapes or malformed steps."""
    path = directory / DATASET_FILE
    if not path.is_file():
        raise SystemExit(f"{path}: not found (export the dataset from the behaviour page)")
    models: set[str] = set()
    pose_models: set[str | None] = set()
    shapes: set[tuple[int, float]] = set()
    windows: list[Window] = []
    skipped = 0
    with path.open() as f:
        for n, line in enumerate(f, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            where = f"{path}:{n}"
            if row.get("heldOut") is True:
                raise SystemExit(f"{where}: held-out row in the dataset; refusing to read held-out data")
            model = row.get("model")
            if model not in EMBEDDING_MODELS:
                raise SystemExit(f"{where}: unknown embedding model {model!r} (expected one of {EMBEDDING_MODELS})")
            models.add(model)
            pose_model = row.get("poseModel")
            if pose_model is not None and pose_model not in POSE_MODELS:
                raise SystemExit(f"{where}: unknown pose model {pose_model!r} (expected one of {POSE_MODELS} or null)")
            pose_models.add(pose_model)
            window_steps, step_hz = (
                int(row.get("windowSteps", spec.WINDOW_STEPS)),
                float(row.get("stepHz", spec.STEP_HZ)),
            )
            shapes.add((window_steps, step_hz))
            label, source = row.get("label"), row.get("labelSource")
            if source not in SOURCES:
                raise SystemExit(f"{where}: unknown labelSource {source!r} (expected one of {tuple(SOURCES)})")
            if label in SKIPPED_LABELS or (source == "vlm" and label not in POSITIVE):
                skipped += 1
                continue
            if label not in CLASSES:
                raise SystemExit(f"{where}: unknown behaviour label {label!r}")
            steps = row.get("steps") or []
            if not window_steps - 1 <= len(steps) <= window_steps:
                raise SystemExit(f"{where}: {len(steps)} steps, expected {window_steps - 1}..{window_steps}")
            times = [int(s["tMs"]) for s in steps]
            if any(b <= a for a, b in zip(times, times[1:])):
                raise SystemExit(f"{where}: step times are not increasing")
            if pose_model is None and any(s.get("pose") is not None for s in steps):
                raise SystemExit(f"{where}: steps carry a pose but poseModel is null")
            try:
                features = spec.window_features(steps)
            except (KeyError, ValueError) as e:
                raise SystemExit(f"{where}: {e}") from None
            group = json.dumps([row.get("trackId"), row.get("day")])
            windows.append(Window(str(row.get("windowId", n)), group, CLASSES.index(label), source, features))
    if len(models) > 1:
        raise SystemExit(f"{path}: embeddings from several models {sorted(models)}; export one model at a time")
    if len(pose_models) > 1:
        raise SystemExit(f"{path}: poses from several models {sorted(map(str, pose_models))}; export one at a time")
    if len(shapes) > 1:
        raise SystemExit(f"{path}: several window shapes (windowSteps, stepHz) {sorted(shapes)}")
    if not windows:
        raise SystemExit(f"{path}: no labelled windows")
    (window_steps, step_hz) = shapes.pop()
    return Dataset(models.pop(), pose_models.pop(), window_steps, step_hz, windows, skipped)


def split_groups(labels: Sequence[int], groups: Sequence[str], val_fraction: float, seed: int) -> np.ndarray:
    """A boolean validation mask: about val_fraction of each class's groups (at least one when a
    class has two or more groups), chosen with a seeded shuffle. A group is assigned by its first
    window's label, and all of its windows go to the same side."""
    rng = np.random.default_rng(seed)
    first_label: dict[str, int] = {}
    for label, group in zip(labels, groups, strict=True):
        first_label.setdefault(group, label)
    val_groups: set[str] = set()
    for c in range(len(CLASSES)):
        members = sorted(g for g, lab in first_label.items() if lab == c)
        rng.shuffle(members)
        n = round(val_fraction * len(members))
        n = min(max(n, 1), len(members) - 1) if len(members) >= 2 else 0
        val_groups.update(members[:n])
    return np.array([g in val_groups for g in groups], dtype=bool)


class GruHead(nn.Module):
    """GRU -> [mean, last] -> linear; the torch twin of head.forward (inputs already standardised)."""

    def __init__(self, feature_dim: int, hidden: int, classes: int) -> None:
        super().__init__()
        self.gru = nn.GRU(feature_dim, hidden, num_layers=1, batch_first=True)
        self.out = nn.Linear(2 * hidden, classes)

    def forward(self, x: torch.Tensor, lengths: torch.Tensor) -> torch.Tensor:
        # Right padding is harmless: a GRU output at step t depends on steps <= t only.
        o, _ = self.gru(x)
        steps = torch.arange(x.shape[1], device=x.device)
        mask = (steps[None, :] < lengths[:, None]).to(o.dtype)
        mean = (o * mask[:, :, None]).sum(dim=1) / lengths[:, None].to(o.dtype)
        last = o[torch.arange(o.shape[0]), lengths - 1]
        return self.out(torch.cat([mean, last], dim=1))


def to_head_dict(model: GruHead, mean: np.ndarray, std: np.ndarray) -> dict:
    def rows(t: torch.Tensor) -> list:
        return np.round(t.detach().double().numpy(), 7).tolist()

    return {
        "gru": {
            "wIh": rows(model.gru.weight_ih_l0),
            "wHh": rows(model.gru.weight_hh_l0),
            "bIh": rows(model.gru.bias_ih_l0),
            "bHh": rows(model.gru.bias_hh_l0),
        },
        "out": {"w": rows(model.out.weight), "b": rows(model.out.bias)},
        "norm": {"mean": np.round(mean, 7).tolist(), "std": np.round(std, 7).tolist()},
    }


def pad(windows: Sequence[Window], mean: np.ndarray, std: np.ndarray, steps: int) -> tuple[torch.Tensor, torch.Tensor]:
    x = np.zeros((len(windows), steps, spec.FEATURE_DIM), dtype=np.float32)
    lengths = np.zeros(len(windows), dtype=np.int64)
    for i, w in enumerate(windows):
        x[i, : len(w.features)] = (w.features - mean) / std
        lengths[i] = len(w.features)
    return torch.from_numpy(x), torch.from_numpy(lengths)


def per_class_metrics(truth: np.ndarray, pred: np.ndarray) -> tuple[float, dict, list]:
    """Macro F1 over the classes present in truth, per-class P/R/F1/support and the confusion
    matrix (rows truth, columns prediction)."""
    k = len(CLASSES)
    confusion = np.zeros((k, k), dtype=int)
    for t, p in zip(truth, pred, strict=True):
        confusion[t, p] += 1
    stats: dict = {}
    f1s = []
    for c, name in enumerate(CLASSES):
        tp = confusion[c, c]
        support = int(confusion[c].sum())
        predicted = int(confusion[:, c].sum())
        precision = tp / predicted if predicted else 0.0
        recall = tp / support if support else 0.0
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
        stats[name] = {
            "precision": round(float(precision), 4),
            "recall": round(float(recall), 4),
            "f1": round(float(f1), 4),
            "support": support,
        }
        if support:
            f1s.append(f1)
    return float(np.mean(f1s)) if f1s else 0.0, stats, confusion.tolist()


def train(
    dataset: Path,
    embedding_sha256: str | None,
    pose_sha256: str | None,
    *,
    hidden: int = spec.HIDDEN,
    val_fraction: float = 0.2,
    min_per_class: int = 5,
    max_epochs: int = 200,
    patience: int = 20,
    batch_size: int = 64,
    lr: float = 3e-3,
    weight_decay: float = 1e-4,
    seed: int = 0,
    today: str | None = None,
) -> dict:
    """Trains and returns the head as a dict (behaviour-head.json)."""
    data = read_dataset(dataset)
    if data.model == "fake":
        embedding_sha256 = "fake"
    elif embedding_sha256 is None or not SHA256_RE.match(embedding_sha256):
        raise SystemExit(f"embeddings come from {data.model}: give --model (the ONNX file) or --embedding-sha256")
    if data.pose_model is None:
        pose_sha256 = None
    elif data.pose_model == "fake":
        pose_sha256 = "fake"
    elif pose_sha256 is None or not SHA256_RE.match(pose_sha256):
        raise SystemExit(f"poses come from {data.pose_model}: give --pose-model (the ONNX file) or --pose-sha256")

    windows = data.windows
    labels = [w.label for w in windows]
    per_class = {c: labels.count(i) for i, c in enumerate(CLASSES)}
    short = {c: n for c, n in per_class.items() if n < min_per_class}
    if short:
        raise SystemExit(f"classes with fewer than {min_per_class} labelled windows: {short} (all: {per_class})")

    torch.manual_seed(seed)
    torch.use_deterministic_algorithms(True)
    torch.set_num_threads(1)
    rng = np.random.default_rng(seed)

    val = split_groups(labels, [w.group for w in windows], val_fraction, seed)
    train_set = [w for w, v in zip(windows, val, strict=True) if not v]
    val_set = [w for w, v in zip(windows, val, strict=True) if v and w.source == "user"]

    all_steps = np.concatenate([w.features for w in train_set])
    mean = all_steps.mean(axis=0)
    std = np.maximum(all_steps.std(axis=0), spec.STD_FLOOR)

    # Class-balanced: every present class carries the same total (source-weighted) weight.
    source_w = np.array([SOURCES[w.source] for w in train_set])
    y_train = np.array([w.label for w in train_set])
    class_total = np.bincount(y_train, weights=source_w, minlength=len(CLASSES))
    present = int(np.sum(class_total > 0))
    class_w = np.where(class_total > 0, source_w.sum() / (present * np.maximum(class_total, 1e-12)), 0.0)
    sample_w = torch.from_numpy((source_w * class_w[y_train]).astype(np.float32))

    steps = data.window_steps
    x_train, len_train = pad(train_set, mean, std, steps)
    y_train_t = torch.from_numpy(y_train)
    if val_set:
        x_val, len_val = pad(val_set, mean, std, steps)
        y_val = np.array([w.label for w in val_set])

    model = GruHead(spec.FEATURE_DIM, hidden, len(CLASSES))
    optimiser = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=weight_decay)
    loss_fn = nn.CrossEntropyLoss(reduction="none")

    best: tuple[float, int, dict] | None = None
    stale = 0
    for epoch in range(1, max_epochs + 1):
        model.train()
        order = rng.permutation(len(train_set))
        for start in range(0, len(order), batch_size):
            idx = torch.from_numpy(order[start : start + batch_size])
            logits = model(x_train[idx], len_train[idx])
            w = sample_w[idx]
            loss = (loss_fn(logits, y_train_t[idx]) * w).sum() / w.sum()
            optimiser.zero_grad()
            loss.backward()
            optimiser.step()
        if not val_set:
            continue
        model.eval()
        with torch.no_grad():
            pred = model(x_val, len_val).argmax(dim=1).numpy()
        f1, _, _ = per_class_metrics(y_val, pred)
        if best is None or f1 > best[0]:
            best = (f1, epoch, {k: v.clone() for k, v in model.state_dict().items()})
            stale = 0
        else:
            stale += 1
            if stale >= patience:
                break
    if best is not None:
        model.load_state_dict(best[2])

    head = {
        "version": spec.HEAD_VERSION,
        "embedding": data.model,
        "embeddingSha256": embedding_sha256,
        "pose": data.pose_model,
        "poseSha256": pose_sha256,
        "classes": list(CLASSES),
        "windowSteps": steps,
        "stepHz": data.step_hz,
        "featureDim": spec.FEATURE_DIM,
        "hiddenSize": hidden,
        **to_head_dict(model, mean, std),
    }
    trained_on: dict = {
        "windows": len(windows),
        "userLabels": sum(1 for w in windows if w.source == "user"),
        "weakLabels": sum(1 for w in windows if w.source == "vlm"),
        "date": today or dt.date.today().isoformat(),
        "perClass": per_class,
        "skipped": data.skipped,
        "trainWindows": len(train_set),
        "valWindows": len(val_set),
        "seed": seed,
    }
    if val_set and best is not None:
        # Recomputed from the exported (rounded) weights, as the daemon will run them.
        pred = np.array([int(np.argmax(spec.forward(head, w.features))) for w in val_set])
        f1, stats, confusion = per_class_metrics(y_val, pred)
        trained_on.update(
            {"epoch": best[1], "valMacroF1": round(f1, 4), "valPerClass": stats, "valConfusion": confusion}
        )
    head["trainedOn"] = trained_on
    spec.check_head(head)
    return head


def write_head(head: dict, out: Path) -> str:
    """Writes the head and returns its sha256."""
    out.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(head, separators=(",", ":")).encode()
    out.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("dataset", type=Path, help="exported behaviour dataset dir (windows.jsonl)")
    ap.add_argument("--model", type=Path, default=ROOT / "models" / "dinov2-s.onnx", help="embedding ONNX to hash")
    ap.add_argument("--embedding-sha256", help="sha256 of the embedding model, instead of hashing --model")
    ap.add_argument(
        "--pose-model", type=Path, default=ROOT / "models" / "rtmpose-m-ap10k.onnx", help="pose ONNX to hash"
    )
    ap.add_argument("--pose-sha256", help="sha256 of the pose model, instead of hashing --pose-model")
    ap.add_argument("--out", type=Path, default=ROOT / "models" / "behaviour-head.json")
    ap.add_argument("--val", type=float, default=0.2, help="fraction of (track, day) groups held back for validation")
    ap.add_argument("--min-per-class", type=int, default=5)
    ap.add_argument("--max-epochs", type=int, default=200)
    ap.add_argument("--patience", type=int, default=20)
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args(argv)

    sha = args.embedding_sha256
    if sha is None and args.model.is_file():
        sha = sha256_file(args.model)
    pose_sha = args.pose_sha256
    if pose_sha is None and args.pose_model.is_file():
        pose_sha = sha256_file(args.pose_model)
    head = train(
        args.dataset,
        sha,
        pose_sha,
        val_fraction=args.val,
        min_per_class=args.min_per_class,
        max_epochs=args.max_epochs,
        patience=args.patience,
        seed=args.seed,
    )
    head_sha = write_head(head, args.out)
    print(json.dumps(head["trainedOn"], indent=2))
    print(f"wrote {args.out}")
    print(f"behaviour_head_sha256: {head_sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

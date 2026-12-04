"""Tests for train.py on a synthetic dataset (synth.py; no real recordings). Run locally:

    uv run --project tools/bark-head pytest tools/bark-head

Most tests use a deterministic stand-in embedder (log-mel statistics), so they need neither the
model nor onnxruntime. The last one runs the real YAMNet when models/yamnet.onnx exists.
"""

from __future__ import annotations

import csv
import hashlib
import json
import wave
from pathlib import Path

import numpy as np
import pytest

import train
import synth  # tools/audio-reference, on sys.path via train

FAKE_SHA = "ab" * 32


def write_wav(path: Path, samples: np.ndarray) -> None:
    s16 = np.clip(np.round(samples * 32768.0), -32768, 32767).astype("<i2")
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16_000)
        w.writeframes(s16.tobytes())


def stat_embedder(patches: np.ndarray) -> np.ndarray:
    """Per-band mean and max of each patch, zero-padded to 1024 (a stand-in for YAMNet)."""
    feats = np.concatenate([patches.mean(axis=1), patches.max(axis=1)], axis=1)
    out = np.zeros((len(patches), train.EMBEDDING_DIM), dtype=np.float32)
    out[:, : feats.shape[1]] = feats
    return out


def make_dataset(root: Path, barks: int = 12, negatives: int = 12) -> Path:
    """labels.csv + clips/*.wav like the server's export: bark clips, not_dog clips, two howls
    (too few to train), and excluded other_dog / unsure clips."""
    rate = synth.RATE
    rows = []

    def add(name: str, samples: np.ndarray, label: str) -> None:
        write_wav(root / "clips" / f"{name}.wav", samples)
        rows.append({"file": f"clips/{name}.wav", "cameraAlias": "cam-1", "label": label,
                     "startMs": 0, "endMs": 1200, "barkCount": "", "episodeUuid": ""})

    for i in range(barks):
        rng = np.random.default_rng(100 + i)
        add(f"bark-{i}", synth.with_events(1.2, rate, rng, [(0.2 + 0.03 * i, synth.bark(rate, rng))]), "bark")
    for i in range(negatives):
        rng = np.random.default_rng(200 + i)
        n = int(1.2 * rate)
        if i % 3 == 0:
            x = synth.white(n, rng, -30.0 - i)
        elif i % 3 == 1:
            x = synth.sine(n, rate, 2500.0 + 100 * i, -25.0) + synth.white(n, rng, -60.0)
        else:
            x = synth.pink(n, rng, -35.0)
        add(f"neg-{i}", x, "not_dog")
    for i in range(2):
        add(f"howl-{i}", synth.with_events(1.2, rate, np.random.default_rng(300 + i), []), "howl")
    add("other", synth.white(int(1.2 * rate), np.random.default_rng(1), -40.0), "other_dog")
    add("unsure", synth.white(int(1.2 * rate), np.random.default_rng(2), -40.0), "unsure")
    with (root / "labels.csv").open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    return root


def test_reads_the_export_and_drops_ambiguous_labels(tmp_path: Path) -> None:
    clips = train.read_dataset(make_dataset(tmp_path))
    labels = [c.label for c in clips]
    assert labels.count("bark") == 12 and labels.count("not_dog") == 12 and labels.count("howl") == 2
    assert "other_dog" not in labels and "unsure" not in labels
    assert all(c.path.is_file() for c in clips)
    x = train.read_wav(clips[0].path)
    assert x.dtype == np.float64 and len(x) == int(1.2 * synth.RATE)
    assert train.clip_patches(x).shape == (1, 96, 64)
    # A clip shorter than one patch is padded.
    assert train.clip_patches(x[:4000]).shape == (1, 96, 64)


def test_trains_a_head_in_the_rust_format(tmp_path: Path) -> None:
    head = train.train(make_dataset(tmp_path), stat_embedder, FAKE_SHA, today="2026-12-04")
    assert head["version"] == 1
    assert head["embedding"] == "yamnet"
    assert head["embeddingSha256"] == FAKE_SHA
    assert head["kinds"] == ["bark"]  # howl has 2 clips < 5; whine/growl none
    assert len(head["weights"]) == 1 and len(head["weights"][0]) == train.EMBEDDING_DIM
    assert len(head["bias"]) == 1
    assert set(head["suggestedThresholds"]) <= {"bark"}
    for t in head["suggestedThresholds"].values():
        assert 0.05 <= t <= 0.99
    on = head["trainedOn"]
    assert on["clips"] == 26 and on["patches"] == 26 and on["date"] == "2026-12-04"
    assert "skipped" in on["kinds"]["howl"]

    # The head separates the synthetic barks from the negatives.
    w = np.asarray(head["weights"][0])
    b = head["bias"][0]
    clips = train.read_dataset(tmp_path)
    x, owners = train.embed_clips(clips, stat_embedder)
    scores = train.sigmoid(x @ w + b)
    is_bark = np.array([clips[i].label == "bark" for i in owners])
    assert scores[is_bark].min() > scores[~is_bark].max()

    sha = train.write_head(head, tmp_path / "out" / "bark-head.json")
    data = (tmp_path / "out" / "bark-head.json").read_bytes()
    assert sha == hashlib.sha256(data).hexdigest()
    assert json.loads(data) == head


def test_logistic_regression_and_threshold() -> None:
    rng = np.random.default_rng(0)
    x = np.vstack([rng.normal(-1.0, 0.5, (200, 3)), rng.normal(1.0, 0.5, (40, 3))])
    y = np.r_[np.zeros(200), np.ones(40)]
    w, b = train.fit_logistic(x, y, l2=1e-3)
    p = train.sigmoid(x @ w + b)
    # Balanced weights: the minority class is not swamped.
    assert np.mean(p[y > 0.5] > 0.5) > 0.95 and np.mean(p[y < 0.5] < 0.5) > 0.95

    scores = np.array([0.1, 0.2, 0.3, 0.6, 0.7, 0.8, 0.9])
    labels = np.array([0, 0, 1, 0, 1, 1, 1])
    assert train.pick_threshold(scores, labels, 0.9) == 0.7
    assert train.pick_threshold(scores, labels, 0.75) == 0.3  # 4 of 5 at 0.3
    assert train.pick_threshold(scores, np.zeros(7), 0.9) is None


def test_split_is_stratified_and_seeded() -> None:
    labels = ["bark"] * 10 + ["not_dog"] * 5 + ["howl"]
    a = train.split_clips(labels, 0.2, seed=3)
    assert a.sum() == 2 + 1  # 2 of 10 barks, 1 of 5 negatives, never the lone howl
    assert not a[-1]
    assert np.array_equal(a, train.split_clips(labels, 0.2, seed=3))


def test_refuses_a_dataset_without_enough_positives(tmp_path: Path) -> None:
    with pytest.raises(SystemExit):
        train.train(make_dataset(tmp_path, barks=3), stat_embedder, FAKE_SHA)


def test_cli_needs_the_model(tmp_path: Path) -> None:
    with pytest.raises(SystemExit):
        train.main([str(make_dataset(tmp_path)), "--model", str(tmp_path / "missing.onnx")])


MODEL = train.ROOT / "models" / "yamnet.onnx"


@pytest.mark.skipif(not MODEL.is_file(), reason="models/yamnet.onnx not exported")
def test_with_the_real_yamnet(tmp_path: Path) -> None:
    pytest.importorskip("onnxruntime")
    dataset = make_dataset(tmp_path)
    out = tmp_path / "bark-head.json"
    assert train.main([str(dataset), "--model", str(MODEL), "--out", str(out)]) == 0
    head = json.loads(out.read_text())
    assert head["embeddingSha256"] == train.sha256_file(MODEL)
    assert head["kinds"] == ["bark"]
    assert len(head["weights"][0]) == train.EMBEDDING_DIM

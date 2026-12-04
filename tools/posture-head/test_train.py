"""Tests for train.py on synthetic embeddings (random class clusters; no crops, no user data).
Run locally:

    uv run --project tools/posture-head pytest tools/posture-head
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest
import train

FAKE_SHA = "cd" * 32


def synthetic_rows(
    *, per_class: int = 24, crops_per_track: int = 3, noise: float = 0.9, model: str = "dinov2-s", seed: int = 1
) -> list[dict]:
    """Posture-labelled rows around one random centre per class, crops grouped into tracks."""
    rng = np.random.default_rng(seed)
    centres = rng.normal(size=(len(train.CLASSES), train.EMBEDDING_DIM))
    rows = []
    for c, label in enumerate(train.CLASSES):
        for i in range(per_class):
            v = centres[c] + noise * rng.normal(size=train.EMBEDDING_DIM)
            v /= np.linalg.norm(v)
            rows.append(
                {
                    "embeddingId": f"{label}-{i}",
                    "trackId": f"{label}-track-{i // crops_per_track}",
                    "model": model,
                    "lighting": "day" if i % 2 else "ir",
                    "vector": train.encode_vector(v),
                    "identityLabel": "dog",
                    "postureLabel": label,
                }
            )
    return rows


def write_dataset(directory: Path, rows: list[dict]) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "embeddings.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    return directory


def test_vector_round_trip() -> None:
    v = np.linspace(-1, 1, train.EMBEDDING_DIM).astype(np.float32)
    b64 = train.encode_vector(v)
    assert len(b64) == -(-train.EMBEDDING_DIM * 4 // 3) * 4
    np.testing.assert_array_equal(train.decode_vector(b64), v)


def test_trains_a_head_in_the_dd_vision_format(tmp_path: Path) -> None:
    ds = write_dataset(tmp_path / "ds", synthetic_rows())
    head = train.train(ds, FAKE_SHA, today="2026-12-04")

    assert head["version"] == 1
    assert head["embedding"] == "dinov2-s"
    assert head["embeddingSha256"] == FAKE_SHA
    assert head["classes"] == ["lying", "sitting", "standing", "other"]
    assert np.asarray(head["weights"]).shape == (4, train.EMBEDDING_DIM)
    assert len(head["bias"]) == 4
    assert head["trainedOn"]["crops"] == 96
    assert head["trainedOn"]["date"] == "2026-12-04"
    assert head["trainedOn"]["trainCrops"] + head["trainedOn"]["valCrops"] == 96
    assert head["trainedOn"]["valAccuracy"] >= 0.9

    out = tmp_path / "posture-head.json"
    sha = train.write_head(head, out)
    assert sha == hashlib.sha256(out.read_bytes()).hexdigest()
    assert json.loads(out.read_text()) == head


def test_probabilities_are_a_softmax_that_ranks_the_true_class_first(tmp_path: Path) -> None:
    rows = synthetic_rows()
    head = train.train(write_dataset(tmp_path / "ds", rows), FAKE_SHA)
    x = np.stack([train.decode_vector(r["vector"]) for r in rows])
    p = train.predict(head, x)
    np.testing.assert_allclose(p.sum(axis=1), 1.0, atol=1e-9)
    truth = [train.CLASSES.index(r["postureLabel"]) for r in rows]
    assert np.mean(np.argmax(p, axis=1) == truth) >= 0.95


def test_training_is_deterministic(tmp_path: Path) -> None:
    ds = write_dataset(tmp_path / "ds", synthetic_rows())
    a = train.train(ds, FAKE_SHA, today="2026-12-04")
    b = train.train(ds, FAKE_SHA, today="2026-12-04")
    assert a == b


def test_a_track_stays_on_one_side_of_the_split() -> None:
    rows = synthetic_rows()
    labels = [r["postureLabel"] for r in rows]
    groups = [r["trackId"] for r in rows]
    val = train.split_groups(labels, groups, 0.2, 0)
    for group in set(groups):
        sides = {bool(v) for v, g in zip(val, groups, strict=True) if g == group}
        assert len(sides) == 1
    for label in train.CLASSES:
        assert any(v for v, lab in zip(val, labels, strict=True) if lab == label)


def test_refuses_held_out_rows(tmp_path: Path) -> None:
    rows = synthetic_rows()
    rows[5]["heldOut"] = True
    with pytest.raises(SystemExit, match="held-out"):
        train.train(write_dataset(tmp_path / "ds", rows), FAKE_SHA)


def test_refuses_mixed_models(tmp_path: Path) -> None:
    rows = synthetic_rows() + synthetic_rows(model="fake")
    with pytest.raises(SystemExit, match="several models"):
        train.train(write_dataset(tmp_path / "ds", rows), FAKE_SHA)


def test_needs_the_model_sha_for_dinov2(tmp_path: Path) -> None:
    ds = write_dataset(tmp_path / "ds", synthetic_rows())
    with pytest.raises(SystemExit, match="--embedding-sha256"):
        train.train(ds, None)
    with pytest.raises(SystemExit, match="--embedding-sha256"):
        train.train(ds, "not-a-sha")


def test_fake_embeddings_record_fake_as_the_model_sha(tmp_path: Path) -> None:
    head = train.train(write_dataset(tmp_path / "ds", synthetic_rows(model="fake")), None)
    assert head["embedding"] == "fake"
    assert head["embeddingSha256"] == "fake"


def test_skips_unlabelled_and_bad_crops(tmp_path: Path) -> None:
    rows = synthetic_rows()
    extra = dict(rows[0], embeddingId="no-posture", postureLabel=None)
    bad = dict(rows[0], embeddingId="bad", identityLabel="bad_crop")
    head = train.train(write_dataset(tmp_path / "ds", [*rows, extra, bad]), FAKE_SHA)
    assert head["trainedOn"]["crops"] == len(rows)


def test_refuses_too_few_crops_of_a_class(tmp_path: Path) -> None:
    rows = [r for r in synthetic_rows() if not (r["postureLabel"] == "other" and not r["embeddingId"].endswith("-0"))]
    with pytest.raises(SystemExit, match="fewer than 5"):
        train.train(write_dataset(tmp_path / "ds", rows), FAKE_SHA)


def test_refuses_wrong_vector_size(tmp_path: Path) -> None:
    rows = synthetic_rows()
    rows[0]["vector"] = train.encode_vector(np.ones(10))
    with pytest.raises(SystemExit, match="expected 384"):
        train.train(write_dataset(tmp_path / "ds", rows), FAKE_SHA)


def test_cli_writes_the_head_and_prints_its_sha(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    ds = write_dataset(tmp_path / "ds", synthetic_rows())
    out = tmp_path / "head.json"
    assert train.main([str(ds), "--embedding-sha256", FAKE_SHA, "--out", str(out)]) == 0
    printed = capsys.readouterr().out
    assert f"posture_head_sha256: {hashlib.sha256(out.read_bytes()).hexdigest()}" in printed

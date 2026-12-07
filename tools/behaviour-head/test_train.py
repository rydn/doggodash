"""Tests for the behaviour head trainer and the parity fixture, on synthetic windows only (random
class clusters; no footage, no user data). Run locally:

    uv run --project tools/behaviour-head pytest tools/behaviour-head
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import head as spec
import numpy as np
import pytest
import reference
import torch
import train

FAKE_SHA = "cd" * 32
POSE_SHA = "ef" * 32
EPOCHS = 40


def synthetic_rows(
    *,
    per_class: int = 24,
    windows_per_track: int = 3,
    model: str = "dinov2-s",
    pose_model: str | None = "rtmpose-m-ap10k",
    seed: int = 1,
) -> list[dict]:
    """Labelled windows around one random embedding centre per class, grouped into tracks."""
    rng = np.random.default_rng(seed)
    centres = rng.normal(size=(len(spec.CLASSES), spec.EMBEDDING_DIM))
    rows = []
    for c, label in enumerate(spec.CLASSES):
        for i in range(per_class):
            steps = []
            for s in range(spec.WINDOW_STEPS):
                v = centres[c] + 1.2 * rng.normal(size=spec.EMBEDDING_DIM)
                v /= np.linalg.norm(v)
                pose = None
                if pose_model is not None:
                    pose = np.hstack([rng.uniform(0, 1, (17, 2)), rng.uniform(0, 1, (17, 1))]).tolist()
                kin = [0.1 * c, 1.0 + 0.1 * c, 0.0, 0.0, 0.25, 0.25, 0.25, 0.25]
                steps.append({"tMs": 1000 + 500 * s, "vector": spec.encode_f16(v), "pose": pose, "kinematics": kin})
            rows.append(
                {
                    "windowId": f"{label}-{i}",
                    "trackId": f"{label}-track-{i // windows_per_track}",
                    "cameraId": "cam-a",
                    "day": "2026-12-0" + str(1 + i % 2),
                    "startMs": 1000,
                    "endMs": 4000,
                    "model": model,
                    "poseModel": pose_model,
                    "windowSteps": spec.WINDOW_STEPS,
                    "stepHz": spec.STEP_HZ,
                    "label": label,
                    "labelSource": "user",
                    "heldOut": False,
                    "steps": steps,
                }
            )
    return rows


def write_dataset(directory: Path, rows: list[dict]) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "windows.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    return directory


def fit(ds: Path, **kw) -> dict:
    kw.setdefault("max_epochs", EPOCHS)
    kw.setdefault("today", "2026-12-07")
    return train.train(ds, kw.pop("sha", FAKE_SHA), kw.pop("pose_sha", POSE_SHA), **kw)


def load_head(model: train.GruHead, head: dict) -> None:
    """Copies a head dict's weights into a float64 GruHead."""

    def t(v: list) -> torch.Tensor:
        return torch.tensor(v, dtype=torch.float64)

    with torch.no_grad():
        model.gru.weight_ih_l0.copy_(t(head["gru"]["wIh"]))
        model.gru.weight_hh_l0.copy_(t(head["gru"]["wHh"]))
        model.gru.bias_ih_l0.copy_(t(head["gru"]["bIh"]))
        model.gru.bias_hh_l0.copy_(t(head["gru"]["bHh"]))
        model.out.weight.copy_(t(head["out"]["w"]))
        model.out.bias.copy_(t(head["out"]["b"]))


def test_f16_vector_round_trip() -> None:
    v = np.linspace(-1, 1, spec.EMBEDDING_DIM).astype(np.float16)
    b64 = spec.encode_f16(v)
    assert len(b64) == -(-spec.EMBEDDING_DIM * 2 // 3) * 4
    np.testing.assert_array_equal(spec.decode_f16(b64), v.astype(np.float32))


def test_step_features_layout() -> None:
    v = np.zeros(spec.EMBEDDING_DIM)
    v[0], v[1] = 3.0, 4.0
    kin = list(range(8))
    f = spec.step_features({"tMs": 0, "vector": v.tolist(), "pose": None, "kinematics": kin})
    assert f.shape == (spec.FEATURE_DIM,) == (443,)
    np.testing.assert_allclose(f[:2], [0.6, 0.8])
    np.testing.assert_array_equal(f[spec.EMBEDDING_DIM : spec.EMBEDDING_DIM + 51], 0.0)
    np.testing.assert_array_equal(f[-8:], kin)
    pose = [[k, k + 0.5, 0.9] for k in range(17)]
    f = spec.step_features({"tMs": 0, "vector": spec.encode_f16(v), "pose": pose, "kinematics": kin})
    np.testing.assert_array_equal(f[spec.EMBEDDING_DIM : spec.EMBEDDING_DIM + 3], [0, 0.5, 0.9])
    with pytest.raises(ValueError, match="expected 384"):
        spec.step_features({"vector": [1.0] * 10, "pose": None, "kinematics": kin})
    with pytest.raises(ValueError, match="kinematics"):
        spec.step_features({"vector": v.tolist(), "pose": None, "kinematics": [0.0]})


def test_numpy_forward_matches_torch_on_variable_lengths() -> None:
    torch.manual_seed(3)
    model = train.GruHead(spec.FEATURE_DIM, spec.HIDDEN, len(spec.CLASSES)).double()
    rng = np.random.default_rng(3)
    mean, std = rng.normal(0, 0.1, spec.FEATURE_DIM), rng.uniform(0.5, 2, spec.FEATURE_DIM)
    head = {"featureDim": spec.FEATURE_DIM, "hiddenSize": spec.HIDDEN, "classes": list(spec.CLASSES)}
    head |= train.to_head_dict(model, mean, std)
    load_head(model, head)  # the rounded weights, so both run the same numbers
    std_r = np.asarray(head["norm"]["std"])
    mean_r = np.asarray(head["norm"]["mean"])
    raw = [rng.normal(size=(n, spec.FEATURE_DIM)) for n in (6, 5, 6, 1)]
    x = torch.zeros(len(raw), 6, spec.FEATURE_DIM, dtype=torch.float64)
    for i, r in enumerate(raw):
        x[i, : len(r)] = torch.from_numpy((r - mean_r) / std_r)
    lengths = torch.tensor([len(r) for r in raw])
    with torch.no_grad():
        got = model(x, lengths).numpy()
    for i, r in enumerate(raw):
        np.testing.assert_allclose(spec.forward(head, r), got[i], rtol=0, atol=1e-10)


def test_trains_a_head_in_the_dd_vision_format(tmp_path: Path) -> None:
    head = fit(write_dataset(tmp_path / "ds", synthetic_rows()))
    spec.check_head(head)
    assert head["version"] == 1
    assert head["embedding"] == "dinov2-s"
    assert head["embeddingSha256"] == FAKE_SHA
    assert head["pose"] == "rtmpose-m-ap10k"
    assert head["poseSha256"] == POSE_SHA
    assert head["classes"] == ["eating", "digging", "toileting", "other"]
    assert (head["windowSteps"], head["stepHz"], head["featureDim"], head["hiddenSize"]) == (6, 2, 443, 64)
    assert np.asarray(head["gru"]["wIh"]).shape == (192, 443)
    assert np.asarray(head["out"]["w"]).shape == (4, 128)
    t = head["trainedOn"]
    assert (t["windows"], t["userLabels"], t["weakLabels"], t["date"]) == (96, 96, 0, "2026-12-07")
    assert t["trainWindows"] + t["valWindows"] == 96
    assert t["valMacroF1"] >= 0.9

    out = tmp_path / "behaviour-head.json"
    sha = train.write_head(head, out)
    assert sha == hashlib.sha256(out.read_bytes()).hexdigest()
    assert json.loads(out.read_text()) == head


def test_training_is_deterministic(tmp_path: Path) -> None:
    ds = write_dataset(tmp_path / "ds", synthetic_rows())
    assert fit(ds, max_epochs=5) == fit(ds, max_epochs=5)


def test_a_track_day_stays_on_one_side_of_the_split() -> None:
    rows = synthetic_rows()
    labels = [spec.CLASSES.index(r["label"]) for r in rows]
    groups = [json.dumps([r["trackId"], r["day"]]) for r in rows]
    val = train.split_groups(labels, groups, 0.2, 0)
    for group in set(groups):
        assert len({bool(v) for v, g in zip(val, groups, strict=True) if g == group}) == 1
    for c in range(len(spec.CLASSES)):
        assert any(v for v, lab in zip(val, labels, strict=True) if lab == c)


def test_refuses_held_out_rows(tmp_path: Path) -> None:
    rows = synthetic_rows()
    rows[5]["heldOut"] = True
    with pytest.raises(SystemExit, match="held-out"):
        fit(write_dataset(tmp_path / "ds", rows))


def test_refuses_mixed_models(tmp_path: Path) -> None:
    rows = synthetic_rows() + synthetic_rows(model="fake")
    with pytest.raises(SystemExit, match="several models"):
        fit(write_dataset(tmp_path / "ds", rows))
    rows = synthetic_rows() + synthetic_rows(pose_model=None)
    with pytest.raises(SystemExit, match="poses from several models"):
        fit(write_dataset(tmp_path / "ds2", rows))


def test_needs_the_model_shas(tmp_path: Path) -> None:
    ds = write_dataset(tmp_path / "ds", synthetic_rows())
    with pytest.raises(SystemExit, match="--embedding-sha256"):
        fit(ds, sha=None)
    with pytest.raises(SystemExit, match="--pose-sha256"):
        fit(ds, pose_sha="not-a-sha")


def test_fake_models_and_no_pose(tmp_path: Path) -> None:
    head = fit(write_dataset(tmp_path / "ds", synthetic_rows(model="fake", pose_model=None)), sha=None, pose_sha=None)
    assert (head["embedding"], head["embeddingSha256"], head["pose"], head["poseSha256"]) == (
        "fake",
        "fake",
        None,
        None,
    )


def test_refuses_a_pose_without_a_pose_model(tmp_path: Path) -> None:
    rows = synthetic_rows(pose_model=None)
    rows[0]["steps"][0]["pose"] = [[0.5, 0.5, 0.9]] * 17
    with pytest.raises(SystemExit, match="poseModel is null"):
        fit(write_dataset(tmp_path / "ds", rows))


def test_refuses_short_windows(tmp_path: Path) -> None:
    rows = synthetic_rows()
    rows[0]["steps"] = rows[0]["steps"][:4]
    with pytest.raises(SystemExit, match="4 steps, expected 5..6"):
        fit(write_dataset(tmp_path / "ds", rows))


def test_accepts_a_window_missing_one_step(tmp_path: Path) -> None:
    rows = synthetic_rows()
    del rows[0]["steps"][2]
    assert fit(write_dataset(tmp_path / "ds", rows), max_epochs=2)["trainedOn"]["windows"] == 96


def test_weak_labels_and_skipped_rows(tmp_path: Path) -> None:
    rows = synthetic_rows()
    weak = [dict(r, windowId=r["windowId"] + "-vlm", labelSource="vlm") for r in rows[:30]]  # eating + digging
    weak_other = dict(rows[-1], windowId="vlm-other", labelSource="vlm")  # "other" is not a weak positive
    not_visible = dict(rows[0], windowId="nv", label="not_visible")
    head = fit(write_dataset(tmp_path / "ds", [*rows, *weak, weak_other, not_visible]), max_epochs=2)
    t = head["trainedOn"]
    assert (t["windows"], t["userLabels"], t["weakLabels"], t["skipped"]) == (126, 96, 30, 2)


def test_refuses_unknown_labels_and_sources(tmp_path: Path) -> None:
    rows = synthetic_rows()
    rows[0]["label"] = "zoomies"
    with pytest.raises(SystemExit, match="unknown behaviour label"):
        fit(write_dataset(tmp_path / "ds", rows))
    rows = synthetic_rows()
    rows[0]["labelSource"] = "guess"
    with pytest.raises(SystemExit, match="labelSource"):
        fit(write_dataset(tmp_path / "ds2", rows))


def test_refuses_too_few_windows_of_a_class(tmp_path: Path) -> None:
    rows = [r for r in synthetic_rows() if not (r["label"] == "toileting" and not r["windowId"].endswith("-0"))]
    with pytest.raises(SystemExit, match="fewer than 5"):
        fit(write_dataset(tmp_path / "ds", rows))


def test_cli_writes_the_head_and_prints_its_sha(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    ds = write_dataset(tmp_path / "ds", synthetic_rows())
    out = tmp_path / "head.json"
    argv = [str(ds), "--embedding-sha256", FAKE_SHA, "--pose-sha256", POSE_SHA, "--out", str(out), "--max-epochs", "3"]
    assert train.main(argv) == 0
    printed = capsys.readouterr().out
    assert f"behaviour_head_sha256: {hashlib.sha256(out.read_bytes()).hexdigest()}" in printed


def test_committed_fixture_matches_the_generator() -> None:
    committed = json.loads(reference.DEFAULT_OUT.read_text())
    fresh = reference.build()
    assert committed["head"] == fresh["head"]
    assert committed["head"]["embeddingSha256"] == "fake"  # synthetic, never a trained head
    assert [w["steps"] for w in committed["windows"]] == [w["steps"] for w in fresh["windows"]]
    for c, f in zip(committed["windows"], fresh["windows"], strict=True):
        np.testing.assert_allclose(c["logits"], f["logits"], atol=1e-8)
        np.testing.assert_allclose(c["probs"], f["probs"], atol=1e-8)
        np.testing.assert_allclose(sum(c["probs"]), 1.0, atol=1e-8)
    assert {len(w["steps"]) for w in committed["windows"]} == {5, 6}
    assert any(s["pose"] is None for w in committed["windows"] for s in w["steps"])


def test_fixture_logits_are_the_torch_logits() -> None:
    fixture = reference.build()
    h = fixture["head"]
    model = train.GruHead(h["featureDim"], h["hiddenSize"], len(h["classes"])).double()
    load_head(model, h)
    with torch.no_grad():
        for w in fixture["windows"]:
            f = spec.window_features(w["steps"])
            x = (f - np.asarray(h["norm"]["mean"])) / np.asarray(h["norm"]["std"])
            got = model(torch.from_numpy(x)[None], torch.tensor([len(f)]))[0].numpy()
            np.testing.assert_allclose(got, w["logits"], atol=1e-8)

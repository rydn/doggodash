"""Offline tests for export.py: no download, no model file needed.

    uv run --project tools/export-rtmpose --frozen pytest -q tools/export-rtmpose
"""

from __future__ import annotations

import hashlib
import json
import sys
import zipfile
from pathlib import Path

import numpy as np
import onnx
import pytest
from onnx import TensorProto, helper

sys.path.insert(0, str(Path(__file__).resolve().parent))
import export  # noqa: E402


def test_recipes_are_valid_images():
    for recipe in export.RECIPES:
        img = export.make_image(recipe)
        assert img.shape == (256, 256, 3) and img.dtype == np.uint8
        assert len(np.unique(img.reshape(-1, 3), axis=0)) > 1, recipe["name"]
    with pytest.raises(ValueError):
        export.make_image({"kind": "nope"})


def test_silhouette_paints_ellipses_in_order():
    recipe = next(r for r in export.RECIPES if r["kind"] == "ellipses")
    img = export.make_image(recipe)
    assert img[0, 0].tolist() == recipe["background"]
    nose = recipe["ellipses"][2]  # painted over the head
    assert img[nose["cy"], nose["cx"]].tolist() == nose["color"]


def test_preprocess_matches_mmpose_normalisation():
    rgb = np.zeros((256, 256, 3), dtype=np.uint8)
    rgb[0, 1] = [255, 0, 128]
    x = export.preprocess(rgb)
    assert x.shape == (1, 3, 256, 256) and x.dtype == np.float32 and x.flags.c_contiguous
    np.testing.assert_allclose(x[0, :, 0, 1], (np.array([255, 0, 128]) - export.MEAN) / export.STD, rtol=1e-6)
    np.testing.assert_allclose(x[0, :, 0, 0], -export.MEAN / export.STD, rtol=1e-6)


def test_decode_simcc():
    sx = np.zeros((17, 512), dtype=np.float32)
    sy = np.zeros((17, 512), dtype=np.float32)
    sx[0, 100], sy[0, 301] = 0.9, 0.6
    sx[1, 7] = sx[1, 9] = 0.5  # tie: first maximum wins
    sy[1, 0] = 0.8
    sx[2, 10], sy[2, 20] = -0.1, 0.4  # max_x <= 0 -> invalid
    kps = export.decode_simcc(sx, sy)
    assert len(kps) == 17
    assert kps[0] == pytest.approx([50.0, 150.5, 0.6])
    assert kps[1] == pytest.approx([3.5, 0.0, 0.5])
    assert kps[2][:2] == [-1.0, -1.0]
    assert kps[3] == [-1.0, -1.0, 0.0]  # all zeros


def _dynamic_model(extra_symbol: bool = False) -> onnx.ModelProto:
    in_dims = ["batch", 17, "w" if extra_symbol else 8]
    x = helper.make_tensor_value_info("x", TensorProto.FLOAT, in_dims)
    y = helper.make_tensor_value_info("y", TensorProto.FLOAT, ["batch", "kp", 8])
    mid = helper.make_tensor_value_info("mid", TensorProto.FLOAT, ["batch", "kp", 8])
    graph = helper.make_graph(
        [helper.make_node("Relu", ["x"], ["mid"]), helper.make_node("Identity", ["mid"], ["y"])],
        "g",
        [x],
        [y],
        value_info=[mid],
    )
    return helper.make_model(graph, opset_imports=[helper.make_opsetid("", 11)])


def test_pin_static_shapes():
    pinned = export.pin_static_shapes(_dynamic_model())
    dims = lambda v: [d.dim_value for d in v.type.tensor_type.shape.dim]  # noqa: E731
    assert dims(pinned.graph.input[0]) == [1, 17, 8]
    assert dims(pinned.graph.output[0]) == [1, 17, 8]
    assert all(dims(v) == [1, 17, 8] for v in pinned.graph.value_info)
    onnx.checker.check_model(pinned, full_check=True)


def test_pin_refuses_unknown_symbolic_axes():
    with pytest.raises(SystemExit):
        export.pin_static_shapes(_dynamic_model(extra_symbol=True))


def test_convert_is_deterministic(tmp_path):
    data = _dynamic_model().SerializeToString()
    a = export.convert(data, tmp_path / "a.onnx")
    b = export.convert(data, tmp_path / "b.onnx")
    assert a == b == (tmp_path / "a.onnx").read_bytes()
    meta = {p.key: p.value for p in onnx.load_from_string(a).metadata_props}
    assert meta["source_sha256"] == export.ZIP_SHA256
    assert meta["keypoints"].split(",") == export.KEYPOINT_NAMES


def test_read_member_checks_sha256(tmp_path):
    z = tmp_path / "a.zip"
    with zipfile.ZipFile(z, "w") as f:
        f.writestr("dir/end2end.onnx", b"abc")
    good = hashlib.sha256(b"abc").hexdigest()
    assert export.read_member(z, "dir/end2end.onnx", good) == b"abc"
    with pytest.raises(SystemExit):
        export.read_member(z, "dir/end2end.onnx", "0" * 64)
    with pytest.raises(SystemExit):
        export.read_member(z, "missing.onnx", good)


def test_committed_fixture_is_consistent():
    fixture = json.loads(export.FIXTURE.read_text())
    assert fixture["model"] == "rtmpose-m-ap10k"
    assert len(fixture["modelSha256"]) == 64
    assert fixture["keypointNames"] == export.KEYPOINT_NAMES
    assert [i["name"] for i in fixture["images"]] == [r["name"] for r in export.RECIPES]
    for image, recipe in zip(fixture["images"], export.RECIPES):
        rgb = export.make_image(recipe)
        assert image["rgbSha256"] == hashlib.sha256(rgb.tobytes()).hexdigest(), recipe["name"]
        for k in range(17):
            x, y, score = image["keypoints"][k]
            assert score == pytest.approx(min(image["simccXMax"][k], image["simccYMax"][k]), abs=1e-6)
            if score > 0:
                assert (x, y) == (image["simccXArgmax"][k] / 2, image["simccYArgmax"][k] / 2)
            assert len(image["simccXSample"][k]) == len(image["simccYSample"][k]) == 512 // 32

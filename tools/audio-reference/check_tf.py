"""Check the numpy front end and the ONNX export against the official TensorFlow YAMNet.

Manual, run once after an export (needs TensorFlow, so it runs in the export-yamnet environment;
never in CI):

    uv run --project tools/export-yamnet python tools/audio-reference/check_tf.py

It reuses export.py's pinned, hash-checked downloads (yamnet.py, features.py, params.py,
yamnet.h5) and, for every fixture in crates/dd-audio/tests/fixtures, reports:

- mel matrix: yamnet_mel.mel_matrix() (float64) vs tf.signal.linear_to_mel_weight_matrix
- log-mel: yamnet_mel.log_mel() vs features.waveform_to_log_mel_spectrogram_patches (TF float32)
- scores: models/yamnet.onnx on the numpy patches vs yamnet_frames_model (Keras, official
  weights) on the waveform. The frames model pads the end of the waveform; its first patches
  are the same audio as ours, so only those are compared.

Prints a markdown table for the README.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))

import yamnet_mel as ym  # noqa: E402

FIXTURES = REPO / "crates" / "dd-audio" / "tests" / "fixtures"


def load_export_module():  # noqa: ANN201
    spec = importlib.util.spec_from_file_location("export_yamnet", REPO / "tools" / "export-yamnet" / "export.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", type=Path, default=REPO / "models" / "yamnet.onnx")
    args = ap.parse_args()

    export = load_export_module()
    src = export.cache_dir()
    for name, sha in export.SOURCES.items():
        export.fetch(f"{export.SOURCE_BASE}/{name}", src / name, sha)
    weights = export.fetch(export.WEIGHTS_URL, src / "yamnet.h5", export.WEIGHTS_SHA256)
    sys.path.insert(0, str(src))

    import features as yamnet_features  # type: ignore[import-not-found]
    import onnxruntime as ort
    import params as yamnet_params  # type: ignore[import-not-found]
    import tensorflow as tf
    import yamnet as yamnet_lib  # type: ignore[import-not-found]

    params = yamnet_params.Params()
    frames_model = yamnet_lib.yamnet_frames_model(params)
    frames_model.load_weights(str(weights))
    sess = ort.InferenceSession(str(args.model), providers=["CPUExecutionProvider"])

    tf_matrix = tf.signal.linear_to_mel_weight_matrix(64, 257, 16000, 125.0, 7500.0).numpy()
    matrix_err = float(np.max(np.abs(ym.mel_matrix() - tf_matrix.astype(np.float64))))
    print(f"mel matrix: numpy float64 vs TF float32, max abs {matrix_err:.2e}\n")

    manifest = json.loads((FIXTURES / "manifest.json").read_text())
    print("| Fixture | Frames | Patches | log-mel max abs (numpy vs TF) | scores max abs (ONNX vs Keras) | top class (ONNX, patch 0) |")
    print("| --- | --- | --- | --- | --- | --- |")
    worst_mel = worst_scores = 0.0
    names = yamnet_lib.class_names(str(src / "yamnet_class_map.csv"))
    for name, entry in manifest["files"].items():
        pcm = np.fromfile(FIXTURES / f"{name}.s16", dtype="<i2")
        x = ym.s16_to_float(pcm)
        ours = ym.log_mel(x)
        tf_lm, _ = yamnet_features.waveform_to_log_mel_spectrogram_patches(tf.constant(x, tf.float32), params)
        mel_err = float(np.max(np.abs(ours.astype(np.float64) - tf_lm.numpy())))
        patches = ym.patches(ours)
        onnx_scores = sess.run(["scores"], {"patches": patches})[0]
        keras_scores = frames_model(x.astype(np.float32))[0].numpy()[: len(patches)]
        score_err = float(np.max(np.abs(onnx_scores - keras_scores)))
        top = int(np.argmax(onnx_scores[0]))
        worst_mel, worst_scores = max(worst_mel, mel_err), max(worst_scores, score_err)
        print(
            f"| {name} | {entry['frames']} | {entry['patches']} | {mel_err:.2e} | {score_err:.2e} "
            f"| {names[top]} ({onnx_scores[0, top]:.2f}) |"
        )
    print(f"\nworst: log-mel {worst_mel:.2e}, scores {worst_scores:.2e}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Behaviour head: the step features, the head JSON format and a plain numpy forward pass.

This module is the specification crates/dd-vision (``embed/behaviour.rs``) implements; the trainer
(``train.py``) and the parity fixture (``reference.py``) both go through it.

A window is ``windowSteps`` (6) steps at ``stepHz`` (2) of one dog track; a window may miss one
step (Node assembles at least windowSteps - 1). Each step is::

    {"tMs": int, "vector": <384 floats or base64 of 384 LE f16>,
     "pose": [[x, y, score] x 17] | null,   # keypoints normalised to the box: (kx - x) / w, (ky - y) / h
     "kinematics": [8 floats]}              # KINEMATICS below, computed by Node

Step features (``FEATURE_DIM`` = 443), in this order:

1. the 384-d DINOv2 vector, L2-normalised again here (f16 storage leaves it slightly off unit length;
   a zero vector stays zero);
2. the 17 keypoints flattened as x0, y0, s0, x1, …; a missing pose is 51 zeros;
3. the 8 kinematics values, as given.

The features are standardised, ``(f - norm.mean) / norm.std`` (``std`` is stored already floored,
so it is never 0), then a 1-layer GRU (PyTorch gate order r, z, n; h0 = 0) runs over the present
steps in time order::

    r  = sigmoid(Wir x + bir + Whr h + bhr)
    z  = sigmoid(Wiz x + biz + Whz h + bhz)
    n  = tanh(Win x + bin + r * (Whn h + bhn))
    h' = (1 - z) * n + z * h

``gru.wIh`` [3H][D], ``gru.wHh`` [3H][H], ``gru.bIh`` [3H], ``gru.bHh`` [3H], rows in blocks r, z, n.
The pooled vector is ``[mean_t h_t, h_last]`` (2H), and ``logits = out.w · pooled + out.b``
(``out.w`` [C][2H]); probabilities are the softmax of the logits.
"""

from __future__ import annotations

import base64
from collections.abc import Sequence

import numpy as np

CLASSES = ("eating", "digging", "toileting", "other")
EMBEDDING_DIM = 384
KEYPOINTS = 17
POSE_DIM = KEYPOINTS * 3
KINEMATICS = (
    "speed",  # smoothed track speed, body lengths per second
    "aspect",  # box w / h (frame-normalised box)
    "dyCentre",  # box centre y minus the previous present step's (frame-normalised); 0 on the first step
    "dHeight",  # box h / previous present step's h - 1; 0 on the first step
    "pLying",  # posture head probabilities; all 0 when the crop had no posture
    "pSitting",
    "pStanding",
    "pOther",
)
KINEMATICS_DIM = len(KINEMATICS)
FEATURE_DIM = EMBEDDING_DIM + POSE_DIM + KINEMATICS_DIM
HIDDEN = 64
WINDOW_STEPS = 6
STEP_HZ = 2
HEAD_VERSION = 1
STD_FLOOR = 1e-3


def decode_f16(b64: str) -> np.ndarray:
    """base64 of little-endian f16 -> float32 array."""
    raw = base64.b64decode(b64, validate=True)
    if len(raw) % 2:
        raise ValueError(f"vector is {len(raw)} bytes, not a multiple of 2")
    return np.frombuffer(raw, dtype="<f2").astype(np.float32)


def encode_f16(v: np.ndarray) -> str:
    return base64.b64encode(np.asarray(v, dtype="<f2").tobytes()).decode()


def step_features(step: dict) -> np.ndarray:
    """The FEATURE_DIM raw (not yet standardised) features of one step. Raises ValueError on a
    malformed step."""
    vector = step["vector"]
    v = decode_f16(vector) if isinstance(vector, str) else np.asarray(vector, dtype=np.float32)
    if v.shape != (EMBEDDING_DIM,) or not np.all(np.isfinite(v)):
        raise ValueError(f"vector has {v.size} values, expected {EMBEDDING_DIM} finite")
    v = v.astype(np.float64)
    norm = float(np.linalg.norm(v))
    if norm > 0:
        v = v / norm
    pose = step.get("pose")
    if pose is None:
        p = np.zeros(POSE_DIM)
    else:
        p = np.asarray(pose, dtype=np.float64)
        if p.shape != (KEYPOINTS, 3) or not np.all(np.isfinite(p)):
            raise ValueError(f"pose must be {KEYPOINTS} finite [x, y, score] triples")
        p = p.reshape(-1)
    k = np.asarray(step["kinematics"], dtype=np.float64)
    if k.shape != (KINEMATICS_DIM,) or not np.all(np.isfinite(k)):
        raise ValueError(f"kinematics must be {KINEMATICS_DIM} finite values")
    return np.concatenate([v, p, k])


def window_features(steps: Sequence[dict]) -> np.ndarray:
    """[len(steps), FEATURE_DIM] raw features of a window's present steps, in order."""
    return np.stack([step_features(s) for s in steps])


def sigmoid(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-x))


def softmax(z: np.ndarray) -> np.ndarray:
    z = z - np.max(z, axis=-1, keepdims=True)
    e = np.exp(z)
    return e / np.sum(e, axis=-1, keepdims=True)


def forward(head: dict, features: np.ndarray) -> np.ndarray:
    """Logits [classes] of one window from its raw step features [T, D], in float64, exactly as
    the module docstring specifies."""
    x = np.asarray(features, dtype=np.float64)
    mean = np.asarray(head["norm"]["mean"], dtype=np.float64)
    std = np.asarray(head["norm"]["std"], dtype=np.float64)
    x = (x - mean) / std
    g = head["gru"]
    w_ih = np.asarray(g["wIh"], dtype=np.float64)
    w_hh = np.asarray(g["wHh"], dtype=np.float64)
    b_ih = np.asarray(g["bIh"], dtype=np.float64)
    b_hh = np.asarray(g["bHh"], dtype=np.float64)
    hidden = w_hh.shape[1]
    h = np.zeros(hidden)
    outputs = []
    for xt in x:
        gi = w_ih @ xt + b_ih
        gh = w_hh @ h + b_hh
        r = sigmoid(gi[:hidden] + gh[:hidden])
        z = sigmoid(gi[hidden : 2 * hidden] + gh[hidden : 2 * hidden])
        n = np.tanh(gi[2 * hidden :] + r * gh[2 * hidden :])
        h = (1.0 - z) * n + z * h
        outputs.append(h)
    pooled = np.concatenate([np.mean(outputs, axis=0), h])
    return np.asarray(head["out"]["w"], dtype=np.float64) @ pooled + np.asarray(head["out"]["b"], dtype=np.float64)


def check_head(head: dict) -> None:
    """Raises ValueError when a head dict does not have the shapes of the format."""
    d = int(head["featureDim"])
    hidden = int(head["hiddenSize"])
    c = len(head["classes"])
    shapes = {
        "gru.wIh": (np.asarray(head["gru"]["wIh"]).shape, (3 * hidden, d)),
        "gru.wHh": (np.asarray(head["gru"]["wHh"]).shape, (3 * hidden, hidden)),
        "gru.bIh": (np.asarray(head["gru"]["bIh"]).shape, (3 * hidden,)),
        "gru.bHh": (np.asarray(head["gru"]["bHh"]).shape, (3 * hidden,)),
        "out.w": (np.asarray(head["out"]["w"]).shape, (c, 2 * hidden)),
        "out.b": (np.asarray(head["out"]["b"]).shape, (c,)),
        "norm.mean": (np.asarray(head["norm"]["mean"]).shape, (d,)),
        "norm.std": (np.asarray(head["norm"]["std"]).shape, (d,)),
    }
    for name, (got, want) in shapes.items():
        if got != want:
            raise ValueError(f"{name} has shape {got}, expected {want}")
    if d != FEATURE_DIM:
        raise ValueError(f"featureDim {d}, expected {FEATURE_DIM}")
    if min(head["norm"]["std"]) <= 0:
        raise ValueError("norm.std must be positive")

"""numpy port of the YAMNet log-mel front end (tensorflow/models research/audioset/yamnet).

This is the reference the Rust DSP in crates/dd-audio/src/dsp is tested against. It follows
yamnet ``params.py`` and ``features.py``:

- input 16 kHz mono, float = s16 / 32768
- frames of 400 samples (25 ms) every 160 samples (10 ms), no centre padding
  (``tf.signal.stft`` with ``pad_end=False``); each frame is zero-padded to an FFT of 512
- periodic Hann window, magnitude spectrum (not power), bins 0..256
- ``tf.signal.linear_to_mel_weight_matrix(64, 257, 16000, 125.0, 7500.0)``
- ``log(mel + 0.001)``
- patches of 96 frames every 48 frames

One intentional difference from yamnet's ``yamnet_frames_model``: the waveform is not padded
(``features.pad_waveform``). The live analyser streams, so a patch only exists once its 15600
samples have arrived; patch k starts at sample k * 48 * 160.

All maths is float64; results are returned as float32. Works on Python 3.11 too, so check_tf.py
can import it from the export-yamnet environment.
"""

from __future__ import annotations

import numpy as np

SAMPLE_RATE = 16_000
FRAME_LEN = 400
HOP = 160
FFT_LEN = 512
NUM_BINS = FFT_LEN // 2 + 1  # 257
MEL_BANDS = 64
MEL_MIN_HZ = 125.0
MEL_MAX_HZ = 7500.0
LOG_OFFSET = 0.001
PATCH_FRAMES = 96
PATCH_HOP = 48
PATCH_SAMPLES = (PATCH_FRAMES - 1) * HOP + FRAME_LEN  # 15600

# Constants of tf.signal's mel scale (HTK formula with natural log).
_MEL_BREAK_HZ = 700.0
_MEL_HIGH_Q = 1127.0


def params() -> dict:
    """The front-end parameters, as written into the fixture manifest."""
    return {
        "sampleRate": SAMPLE_RATE,
        "frameLen": FRAME_LEN,
        "hop": HOP,
        "fftLen": FFT_LEN,
        "melBands": MEL_BANDS,
        "melMinHz": MEL_MIN_HZ,
        "melMaxHz": MEL_MAX_HZ,
        "logOffset": LOG_OFFSET,
        "patchFrames": PATCH_FRAMES,
        "patchHop": PATCH_HOP,
        "window": "hann-periodic",
        "spectrum": "magnitude",
    }


def hz_to_mel(hz: np.ndarray | float) -> np.ndarray:
    return _MEL_HIGH_Q * np.log1p(np.asarray(hz, dtype=np.float64) / _MEL_BREAK_HZ)


def mel_matrix() -> np.ndarray:
    """[257, 64] float64, row = FFT bin, column = mel band; row 0 (DC) is all zero."""
    nyquist = SAMPLE_RATE / 2.0
    linear_hz = np.linspace(0.0, nyquist, NUM_BINS, dtype=np.float64)[1:]
    bin_mel = hz_to_mel(linear_hz)[:, np.newaxis]
    edges = np.linspace(hz_to_mel(MEL_MIN_HZ), hz_to_mel(MEL_MAX_HZ), MEL_BANDS + 2)
    lower = edges[:-2][np.newaxis, :]
    centre = edges[1:-1][np.newaxis, :]
    upper = edges[2:][np.newaxis, :]
    lower_slopes = (bin_mel - lower) / (centre - lower)
    upper_slopes = (upper - bin_mel) / (upper - centre)
    weights = np.maximum(0.0, np.minimum(lower_slopes, upper_slopes))
    return np.concatenate([np.zeros((1, MEL_BANDS)), weights], axis=0)


def hann_periodic() -> np.ndarray:
    n = np.arange(FRAME_LEN, dtype=np.float64)
    return 0.5 - 0.5 * np.cos(2.0 * np.pi * n / FRAME_LEN)


def s16_to_float(samples: np.ndarray) -> np.ndarray:
    return np.asarray(samples, dtype=np.int16).astype(np.float64) / 32768.0


def num_frames(num_samples: int) -> int:
    return 0 if num_samples < FRAME_LEN else 1 + (num_samples - FRAME_LEN) // HOP


def num_patches(frames: int) -> int:
    return 0 if frames < PATCH_FRAMES else 1 + (frames - PATCH_FRAMES) // PATCH_HOP


def frame(samples: np.ndarray) -> np.ndarray:
    """[frames, 400] float64 views of the waveform, no padding."""
    x = np.asarray(samples, dtype=np.float64)
    n = num_frames(len(x))
    if n == 0:
        return np.zeros((0, FRAME_LEN))
    idx = np.arange(FRAME_LEN)[np.newaxis, :] + HOP * np.arange(n)[:, np.newaxis]
    return x[idx]


def magnitude(samples: np.ndarray) -> np.ndarray:
    """[frames, 257] float64 |STFT|."""
    frames = frame(samples) * hann_periodic()[np.newaxis, :]
    return np.abs(np.fft.rfft(frames, n=FFT_LEN, axis=1))


def log_mel(samples: np.ndarray, matrix: np.ndarray | None = None) -> np.ndarray:
    """[frames, 64] float32 log-mel of float samples in [-1, 1)."""
    m = mel_matrix() if matrix is None else matrix
    mel = magnitude(samples) @ m
    return np.log(mel + LOG_OFFSET).astype(np.float32)


def patches(log_mel_frames: np.ndarray) -> np.ndarray:
    """[patches, 96, 64] float32, patch k = frames [48k, 48k + 96)."""
    lm = np.asarray(log_mel_frames, dtype=np.float32)
    n = num_patches(lm.shape[0])
    if n == 0:
        return np.zeros((0, PATCH_FRAMES, MEL_BANDS), dtype=np.float32)
    idx = np.arange(PATCH_FRAMES)[np.newaxis, :] + PATCH_HOP * np.arange(n)[:, np.newaxis]
    return lm[idx]


def frame_energy_db(samples: np.ndarray) -> np.ndarray:
    """[frames] float64 RMS dBFS of each 400-sample frame (unwindowed), floored at -120."""
    frames = frame(samples)
    if frames.shape[0] == 0:
        return np.zeros(0)
    rms = np.sqrt(np.mean(frames * frames, axis=1))
    return np.maximum(-120.0, 20.0 * np.log10(np.maximum(rms, 1e-12)))

"""Deterministic synthetic test clips at 16 kHz s16. No real recordings, ever.

Every clip is a pure function of its name: noise comes from ``numpy.random.default_rng`` with a
fixed per-clip seed. Levels are RMS dBFS relative to a full-scale float of 1.0 (the same scale as
the Rust ``MelFrame::energy_db``), so a -6 dBFS sine has an amplitude of about 0.71.

The dog-like sounds are crude harmonic models, not recordings: good enough to exercise the
front end, the gate and the onset counter, and to see what YAMNet makes of them, but not a
substitute for labelled data.

``_8k`` variants are synthesised at 8 kHz and upsampled x2 with a windowed-sinc FIR, like the
camera path (G.711 at 8 kHz, resampled to 16 kHz by ffmpeg), so they carry nothing above 4 kHz.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

import numpy as np

RATE = 16_000
BACKGROUND_DBFS = -65.0  # quiet noise floor under the dog-like and marker clips


@dataclass(frozen=True)
class Clip:
    name: str
    seconds: float
    description: str
    render: Callable[[int, np.random.Generator], np.ndarray]  # (rate, rng) -> float64 samples
    seed: int
    onsets_ms: tuple[int, ...] = field(default=())  # ground-truth burst starts, for onset counts
    band_limited: bool = False  # synthesise at 8 kHz and upsample x2


def db_to_amp(db: float) -> float:
    return float(10.0 ** (db / 20.0))


def rms_normalise(x: np.ndarray, dbfs: float) -> np.ndarray:
    rms = float(np.sqrt(np.mean(x * x)))
    return x if rms == 0.0 else x * (db_to_amp(dbfs) / rms)


def times(n: int, rate: int) -> np.ndarray:
    return np.arange(n, dtype=np.float64) / rate


def raised_cosine_ramps(n: int, ramp: int) -> np.ndarray:
    env = np.ones(n)
    if ramp > 0 and n >= 2 * ramp:
        r = 0.5 - 0.5 * np.cos(np.pi * np.arange(ramp) / ramp)
        env[:ramp] = r
        env[n - ramp :] = r[::-1]
    return env


def place(dst: np.ndarray, src: np.ndarray, at: int) -> None:
    end = min(len(dst), at + len(src))
    dst[at:end] += src[: end - at]


def glide_phase(f_start: float, f_end: float, n: int, rate: int, glide: int | None = None) -> np.ndarray:
    """Phase (radians) of a tone gliding linearly f_start -> f_end over `glide` samples, then holding."""
    glide = n if glide is None else min(glide, n)
    f = np.full(n, f_end, dtype=np.float64)
    f[:glide] = np.linspace(f_start, f_end, glide, endpoint=False)
    return 2.0 * np.pi * np.cumsum(f) / rate


def harmonic_tone(phase: np.ndarray, f0: np.ndarray, harmonics: int, rate: int, emphasis: bool) -> np.ndarray:
    """Sum of harmonics with 1/k amplitudes, optionally boosted around 1-2 kHz; none above Nyquist."""
    out = np.zeros_like(phase)
    for k in range(1, harmonics + 1):
        fk = f0 * k
        gain = 1.0 / k
        if emphasis:
            gain = gain * (1.0 + 2.0 * np.exp(-(((fk - 1500.0) / 450.0) ** 2)))
        gain = np.where(fk < rate / 2 * 0.95, gain, 0.0)
        out += gain * np.sin(k * phase)
    return out


# --- sources -----------------------------------------------------------------------------


def silence(n: int) -> np.ndarray:
    return np.zeros(n)


def white(n: int, rng: np.random.Generator, dbfs: float) -> np.ndarray:
    return rms_normalise(rng.standard_normal(n), dbfs)


def pink(n: int, rng: np.random.Generator, dbfs: float) -> np.ndarray:
    spec = np.fft.rfft(rng.standard_normal(n))
    f = np.arange(len(spec), dtype=np.float64)
    f[0] = 1.0
    spec = spec / np.sqrt(f)
    spec[0] = 0.0
    return rms_normalise(np.fft.irfft(spec, n=n), dbfs)


def sine(n: int, rate: int, hz: float, dbfs: float) -> np.ndarray:
    x = np.sin(2.0 * np.pi * hz * times(n, rate))
    return rms_normalise(x, dbfs) * raised_cosine_ramps(n, int(0.005 * rate))


def chirp(n: int, rate: int, f_start: float, f_end: float, dbfs: float) -> np.ndarray:
    x = np.sin(glide_phase(f_start, f_end, n, rate))
    return rms_normalise(x, dbfs) * raised_cosine_ramps(n, int(0.005 * rate))


def bark(rate: int, rng: np.random.Generator, peak: float = 0.35) -> np.ndarray:
    """One bark-like burst, 250 ms: 6 harmonics of f0 gliding 450 -> 320 Hz over 150 ms, 1/k
    amplitudes with 1-2 kHz emphasis, 8 ms attack, 60 ms exponential decay, 10 % noise."""
    n = int(0.250 * rate)
    t = times(n, rate)
    glide = int(0.150 * rate)
    f0 = np.full(n, 320.0)
    f0[:glide] = np.linspace(450.0, 320.0, glide, endpoint=False)
    phase = 2.0 * np.pi * np.cumsum(f0) / rate
    tone = harmonic_tone(phase, f0, 6, rate, emphasis=True)
    tone = tone / np.max(np.abs(tone))
    noise = rng.standard_normal(n)
    noise = noise / np.max(np.abs(noise))
    attack = 0.008
    env = np.where(t < attack, t / attack, np.exp(-(t - attack) / 0.060))
    fade = np.ones(n)
    k = int(0.005 * rate)
    fade[n - k :] = np.linspace(1.0, 0.0, k)
    return peak * env * fade * (0.9 * tone + 0.1 * noise)


def howl(rate: int, seconds: float = 1.5, peak: float = 0.3) -> np.ndarray:
    """Howl-like: f0 500 -> 700 Hz over the call with 5 Hz vibrato (+-12 Hz), 4 harmonics."""
    n = int(seconds * rate)
    t = times(n, rate)
    f0 = np.linspace(500.0, 700.0, n) + 12.0 * np.sin(2.0 * np.pi * 5.0 * t)
    phase = 2.0 * np.pi * np.cumsum(f0) / rate
    tone = harmonic_tone(phase, f0, 4, rate, emphasis=False)
    tone = tone / np.max(np.abs(tone))
    env = raised_cosine_ramps(n, int(0.150 * rate))
    return peak * env * tone


def whine(rate: int, seconds: float = 0.8, peak: float = 0.25) -> np.ndarray:
    """Whine-like: f0 1.2 -> 1.6 kHz over 0.8 s, 2 harmonics, 50 ms ramps."""
    n = int(seconds * rate)
    f0 = np.linspace(1200.0, 1600.0, n)
    phase = 2.0 * np.pi * np.cumsum(f0) / rate
    tone = harmonic_tone(phase, f0, 2, rate, emphasis=False)
    tone = tone / np.max(np.abs(tone))
    return peak * raised_cosine_ramps(n, int(0.050 * rate)) * tone


def marker_burst(rate: int, peak: float = 0.25) -> np.ndarray:
    """The fake camera's ToneTagger signal: 1 kHz + 2 kHz, 150 ms, 8 ms raised-cosine ramps."""
    n = int(0.150 * rate)
    t = times(n, rate)
    x = 0.5 * np.sin(2.0 * np.pi * 1000.0 * t) + 0.5 * np.sin(2.0 * np.pi * 2000.0 * t)
    return peak * raised_cosine_ramps(n, int(0.008 * rate)) * x


def with_events(
    seconds: float, rate: int, rng: np.random.Generator, events: list[tuple[float, np.ndarray]]
) -> np.ndarray:
    """A quiet background with each (start_s, burst) mixed in."""
    n = int(round(seconds * rate))
    out = white(n, rng, BACKGROUND_DBFS)
    for start, burst in events:
        place(out, burst, int(round(start * rate)))
    return out


# --- clip catalogue ----------------------------------------------------------------------

BARK_BOUT_STARTS = (0.30, 0.70, 1.10, 1.50, 1.90, 5.30, 5.70, 6.10)  # 5 barks, 3 s quiet, 3 barks
MARKER_STARTS = (0.30, 0.90, 1.50, 2.10)  # 600 ms apart, like the fake camera's bout A


def _bark_like(rate: int, rng: np.random.Generator) -> np.ndarray:
    return with_events(1.0, rate, rng, [(0.30, bark(rate, rng))])


def _bark_bout(rate: int, rng: np.random.Generator) -> np.ndarray:
    return with_events(8.0, rate, rng, [(s, bark(rate, rng)) for s in BARK_BOUT_STARTS])


def _marker_bursts(rate: int, rng: np.random.Generator) -> np.ndarray:
    return with_events(2.5, rate, rng, [(s, marker_burst(rate)) for s in MARKER_STARTS])


def _ms(starts: tuple[float, ...]) -> tuple[int, ...]:
    return tuple(int(round(s * 1000)) for s in starts)


# Durations are kept short so the committed fixtures (s16 + float32 log-mel) stay under 1.5 MB.
CLIPS: tuple[Clip, ...] = (
    Clip("silence", 1.0, "digital silence", lambda r, g: silence(r), 1),
    Clip("white", 1.0, "white noise, -30 dBFS", lambda r, g: white(r, g, -30.0), 2),
    Clip("pink", 1.0, "pink noise, -40 dBFS", lambda r, g: pink(r, g, -40.0), 3),
    Clip("sine440", 1.0, "440 Hz sine, -20 dBFS", lambda r, g: sine(r, r, 440.0, -20.0), 4),
    Clip("sine1000", 1.0, "1 kHz sine, -6 dBFS", lambda r, g: sine(r, r, 1000.0, -6.0), 5),
    Clip("chirp", 2.0, "linear chirp 100 -> 7000 Hz, -12 dBFS", lambda r, g: chirp(2 * r, r, 100.0, 7000.0, -12.0), 6),
    Clip("bark_like", 1.0, "one bark-like burst at 300 ms", _bark_like, 7, _ms((0.30,))),
    Clip("bark_bout", 8.0, "5 barks 400 ms apart, 3 s quiet, 3 barks", _bark_bout, 8, _ms(BARK_BOUT_STARTS)),
    Clip("howl_like", 2.0, "1.5 s howl-like call from 250 ms", lambda r, g: with_events(2.0, r, g, [(0.25, howl(r))]), 9),
    Clip("whine_like", 1.5, "0.8 s whine-like call from 350 ms", lambda r, g: with_events(1.5, r, g, [(0.35, whine(r))]), 10),
    Clip("marker_bursts", 2.5, "4 x 150 ms 1 kHz + 2 kHz bursts, 600 ms apart", _marker_bursts, 11, _ms(MARKER_STARTS)),
    Clip("bark_like_8k", 1.0, "bark_like, band-limited (8 kHz, upsampled x2)", _bark_like, 7, _ms((0.30,)), True),
    Clip("marker_bursts_8k", 2.5, "marker_bursts, band-limited (8 kHz, upsampled x2)", _marker_bursts, 11, _ms(MARKER_STARTS), True),
)


def upsample2(x: np.ndarray, taps: int = 63) -> np.ndarray:
    """x2 upsampling: zero-stuff, then a Blackman-windowed sinc low-pass at 4 kHz (gain 2),
    delay-compensated so sample 2i of the output lines up with sample i of the input."""
    stuffed = np.zeros(2 * len(x))
    stuffed[::2] = x
    m = np.arange(taps, dtype=np.float64) - (taps - 1) / 2.0
    h = 0.5 * np.sinc(0.5 * m) * np.blackman(taps)
    h = h * (2.0 / np.sum(h))
    y = np.convolve(stuffed, h)
    delay = (taps - 1) // 2
    return y[delay : delay + len(stuffed)]


def render(clip: Clip) -> np.ndarray:
    """The clip as int16 samples at 16 kHz."""
    rng = np.random.default_rng(clip.seed)
    if clip.band_limited:
        x = upsample2(clip.render(RATE // 2, rng))
    else:
        x = clip.render(RATE, rng)
    n = int(round(clip.seconds * RATE))
    x = np.pad(x, (0, max(0, n - len(x))))[:n]
    return np.clip(np.round(x * 32768.0), -32768, 32767).astype(np.int16)


def by_name(name: str) -> Clip:
    for clip in CLIPS:
        if clip.name == name:
            return clip
    raise KeyError(name)

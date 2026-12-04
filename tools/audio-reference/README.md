# audio-reference

Offline tool (Python 3.12, managed by uv, numpy pinned in `uv.lock`). It holds the reference that
the Rust audio front end in `crates/dd-audio/src/dsp` is tested against, and it generates the
synthetic fixtures for those tests. Nothing in the running system uses Python.

| File | What it does |
| --- | --- |
| `yamnet_mel.py` | numpy port of YAMNet's log-mel front end (`features.py` + `params.py`), maths in float64, output float32 |
| `synth.py` | deterministic synthetic clips (tones, noise, bark-, howl- and whine-like calls, marker bursts) |
| `make_fixtures.py` | writes `crates/dd-audio/tests/fixtures/` (`--check` compares instead; CI runs it) |
| `score_fixtures.py` | runs `models/yamnet.onnx` on every fixture and writes `<name>.scores.json` (extra `model`) |
| `check_tf.py` | compares the numpy front end and the ONNX export with the official TensorFlow YAMNet (runs in the `export-yamnet` environment) |

**Synthetic audio only.** The fixtures are generated from code with fixed seeds. Never add real
recordings (from the cameras or anywhere else) to this tool or to the fixtures.

## Regenerating

From the repo root:

```sh
# fixtures (numpy only, a few seconds); commit the result
uv run --project tools/audio-reference --frozen python tools/audio-reference/make_fixtures.py

# what CI runs: regenerate into a temp dir and compare (.s16 byte-exact, log-mel <= 1e-5,
# manifest equal, no extra or missing files); exits 1 on any difference
uv run --project tools/audio-reference --frozen python tools/audio-reference/make_fixtures.py --check

# reference YAMNet scores, after tools/export-yamnet has written models/yamnet.onnx
uv run --project tools/audio-reference --frozen --extra model python tools/audio-reference/score_fixtures.py

# one-off parity check against TensorFlow (needs the export-yamnet environment, Python 3.11)
uv run --project tools/export-yamnet python tools/audio-reference/check_tf.py
```

Then run the Rust side: `cargo test -p dd-audio --test parity`, and with the model,
`DD_YAMNET_MODEL=models/yamnet.onnx cargo test -p dd-audio --test scores`.

## The front end

It is the same as yamnet `features.py`:

- 16 kHz mono, s16 / 32768
- 400-sample frames (25 ms) every 160 samples (10 ms); no centre padding
- periodic Hann window, each frame zero-padded to a 512-point FFT
- magnitude (not power) of bins 0..256
- `tf.signal.linear_to_mel_weight_matrix(64, 257, 16000, 125, 7500)` (HTK mel, `1127 ln(1 + f/700)`, DC row zero)
- `ln(mel + 0.001)`
- patches of 96 frames every 48 frames

The one intentional difference is that the waveform is **not padded** (yamnet's `pad_waveform`).
The daemon streams, so patch k exists once samples `[7680 k, 7680 k + 15600)` have arrived.
`frames = 1 + (N - 400) / 160`, `patches = 1 + (frames - 96) / 48` (integer division, 0 when
too short).

## Fixtures

`crates/dd-audio/tests/fixtures/` holds, per clip:

- `<name>.s16`: 16 kHz mono int16, little-endian
- `<name>.logmel.f32`: float32 little-endian, frames x 64, row-major
- `<name>.scores.json`: optional, from `score_fixtures.py`

`manifest.json` records the front-end parameters, the tolerances and, per clip: the sha256 of
the `.s16`, frame and patch counts, the patch start times, and for the bark and marker clips the
ground-truth onset count (`onsets`, `onsetMs`; `null` elsewhere). `make_fixtures.py` checks that
a Python copy of the design's onset rule finds exactly those onsets before it writes anything.

| Clip | Length | Content |
| --- | --- | --- |
| `silence` | 1 s | digital silence |
| `white` | 1 s | white noise, -30 dBFS RMS |
| `pink` | 1 s | pink noise, -40 dBFS |
| `sine440` | 1 s | 440 Hz, -20 dBFS |
| `sine1000` | 1 s | 1 kHz, -6 dBFS |
| `chirp` | 2 s | linear chirp 100 to 7000 Hz, -12 dBFS |
| `bark_like` | 1 s | one bark-like burst at 300 ms (1 onset) |
| `bark_bout` | 8 s | 5 barks 400 ms apart, 3 s quiet, 3 barks (8 onsets) |
| `howl_like` | 2 s | 1.5 s call, f0 500 to 700 Hz with 5 Hz vibrato |
| `whine_like` | 1.5 s | 0.8 s call, f0 1.2 to 1.6 kHz |
| `marker_bursts` | 2.5 s | 4 x 150 ms 1 kHz + 2 kHz bursts, 600 ms apart (the ToneTagger signal, 4 onsets) |
| `bark_like_8k`, `marker_bursts_8k` | as above | synthesised at 8 kHz and upsampled x2 (windowed-sinc FIR), like the camera's G.711 path |

Bark-like burst: 250 ms, 6 harmonics of f0 gliding 450 to 320 Hz over 150 ms, 1/k amplitudes
boosted around 1 to 2 kHz, 8 ms attack, 60 ms exponential decay, 10 % noise. The dog-like and
marker clips sit on a -65 dBFS white-noise floor. The clips are shorter than the "3 s each"
first planned so the committed fixtures stay under 1.5 MB (1.47 MB).

These are crude harmonic models: they exercise the front end, the gate and the onset counter,
but **YAMNet does not hear them as dogs** (every dog-kind score is at most 0.013; `bark_like`'s top
class is Speech). Use the marker clips and the ToneTagger for episode tests, and real labelled
clips (kept outside the repo) for detection quality.

## Parity results

`check_tf.py` on 2026-12-04 (tensorflow 2.15.1, macOS arm64; model sha256 `22e2ca3f…cfd0`):

- mel matrix, numpy float64 vs TF float32: max abs 8.2e-6

| Fixture | Frames | Patches | log-mel max abs (numpy vs TF) | scores max abs (ONNX vs Keras) | top class (ONNX, patch 0) |
| --- | --- | --- | --- | --- | --- |
| silence | 98 | 1 | 0 | 6.0e-8 | Silence (1.00) |
| white | 98 | 1 | 1.8e-5 | 2.6e-6 | White noise (0.79) |
| pink | 98 | 1 | 1.7e-5 | 2.6e-6 | Rustle (0.42) |
| sine440 | 98 | 1 | 4.8e-4 | 1.6e-5 | Telephone (0.98) |
| sine1000 | 98 | 1 | 1.7e-3 | 6.8e-5 | Beep, bleep (0.97) |
| chirp | 198 | 3 | 1.8e-3 | 7.8e-5 | Alarm (0.35) |
| bark_like | 98 | 1 | 1.6e-5 | 1.0e-6 | Speech (0.28) |
| bark_bout | 798 | 15 | 8.0e-5 | 4.9e-6 | Speech (0.21) |
| howl_like | 198 | 3 | 1.6e-4 | 2.2e-5 | Music (0.19) |
| whine_like | 148 | 2 | 1.8e-4 | 8.8e-6 | Alarm (0.32) |
| marker_bursts | 248 | 4 | 1.4e-4 | 5.1e-6 | Telephone dialing, DTMF (0.82) |
| bark_like_8k | 98 | 1 | 3.3e-4 | 2.6e-6 | Speech (0.20) |
| marker_bursts_8k | 248 | 4 | 7.9e-4 | 1.0e-5 | Telephone dialing, DTMF (0.92) |

The "scores" column runs the exported ONNX on the numpy patches and the official
`yamnet_frames_model` (TF front end, `yamnet.h5`) on the waveform. It checks the front end and
the export together. The largest log-mel differences come from float32 rounding in TF in
near-silent mel bands next to loud pure tones, where `ln(mel + 0.001)` amplifies them. They do
not move the scores by more than 1e-4. A float32 Rust front end shows the same effect against
this float64 reference (up to about 5e-4 on the tone clips in a numpy float32 emulation), so the
Rust side keeps its FFT and mel sums in float64 or allows for this in its tolerance.

"""Write the synthetic audio fixtures for crates/dd-audio's parity tests.

Run from the repo root:

    uv run --project tools/audio-reference --frozen python tools/audio-reference/make_fixtures.py
    uv run --project tools/audio-reference --frozen python tools/audio-reference/make_fixtures.py --check

For every clip in synth.CLIPS it writes, into crates/dd-audio/tests/fixtures/:

- ``<name>.s16``: 16 kHz mono int16 little-endian
- ``<name>.logmel.f32``: float32 little-endian, frames x 64, the yamnet_mel.log_mel reference
- ``manifest.json``: front-end params, tolerances and per clip the sha256 of the .s16, frame and
  patch counts, patch start times and the ground-truth onset count (bark and marker clips)

``--check`` regenerates into a temporary directory and compares with the committed files: the
.s16 byte for byte, the log-mel within 1e-5 absolute, the manifest exactly, and no extra or
missing files. It exits non-zero on any difference (the CI ``audio-reference`` job).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import synth  # noqa: E402
import yamnet_mel as ym  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
DEFAULT_OUT = REPO / "crates" / "dd-audio" / "tests" / "fixtures"
MANIFEST = "manifest.json"
MEL_CHECK_ABS = 1e-5

TOLERANCES = {
    # Rust log_mel_batch / MelStream (f32, realfft) vs the .logmel.f32 reference.
    "logMelAbs": 2e-4,
    # This script's --check: a regenerated reference vs the committed one.
    "referenceLogMelAbs": MEL_CHECK_ABS,
    # YamnetTagger kind scores vs <name>.scores.json (score_fixtures.py).
    "scoresAbs": 2e-3,
}

# Onset rule of design-2 (dsp/onset.rs), used here only to check that the clips are counted as
# intended; the manifest records the synthesised ground truth.
ONSET_SMOOTH = 3
ONSET_LOOKBACK = 10
ONSET_RISE_DB = 9.0
ONSET_FLOOR_MARGIN_DB = 12.0
ONSET_REFRACTORY = 15
FLOOR_BLOCK_FRAMES = 10  # 100 ms blocks
FLOOR_BLOCKS = 600  # 60 s
FLOOR_PERCENTILE = 10.0


def reference_onsets(energy_db: np.ndarray) -> list[int]:
    """Frame indices of the onsets the design-2 rule finds (causal, streaming order)."""
    onsets: list[int] = []
    env_hist: list[float] = []
    block_mins: list[float] = []
    block_min = np.inf
    last_onset = -(10**9)
    for i, e in enumerate(energy_db):
        block_min = min(block_min, float(e))
        if (i + 1) % FLOOR_BLOCK_FRAMES == 0:
            block_mins.append(block_min)
            block_mins = block_mins[-FLOOR_BLOCKS:]
            block_min = np.inf
        floor = float(np.percentile(block_mins, FLOOR_PERCENTILE)) if block_mins else -120.0
        lo = max(0, i - ONSET_SMOOTH + 1)
        env = float(np.mean(energy_db[lo : i + 1]))
        prior = env_hist[-ONSET_LOOKBACK:]
        env_hist.append(env)
        if not prior:
            continue
        if (
            env >= min(prior) + ONSET_RISE_DB
            and env >= floor + ONSET_FLOOR_MARGIN_DB
            and i - last_onset >= ONSET_REFRACTORY
        ):
            onsets.append(i)
            last_onset = i
    return onsets


def build(out: Path) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    matrix = ym.mel_matrix()
    files: dict[str, dict] = {}
    for clip in synth.CLIPS:
        pcm = synth.render(clip)
        raw = pcm.astype("<i2").tobytes()
        (out / f"{clip.name}.s16").write_bytes(raw)
        x = ym.s16_to_float(pcm)
        lm = ym.log_mel(x, matrix)
        (out / f"{clip.name}.logmel.f32").write_bytes(lm.astype("<f4").tobytes())
        frames = lm.shape[0]
        n_patches = ym.num_patches(frames)
        entry = {
            "description": clip.description,
            "seconds": clip.seconds,
            "samples": int(len(pcm)),
            "bandLimited": clip.band_limited,
            "sha256": hashlib.sha256(raw).hexdigest(),
            "frames": frames,
            "patches": n_patches,
            "patchStartMs": [k * ym.PATCH_HOP * ym.HOP * 1000 // ym.SAMPLE_RATE for k in range(n_patches)],
            "onsets": None,
            "onsetMs": None,
        }
        if clip.onsets_ms:
            found = reference_onsets(ym.frame_energy_db(x))
            if len(found) != len(clip.onsets_ms):
                raise SystemExit(
                    f"{clip.name}: the reference onset rule finds {len(found)} onsets "
                    f"(frames {found}), the clip has {len(clip.onsets_ms)}"
                )
            entry["onsets"] = len(clip.onsets_ms)
            entry["onsetMs"] = list(clip.onsets_ms)
        files[clip.name] = entry
    params = ym.params() | {
        "patchSamples": ym.PATCH_SAMPLES,
        "patchHopSamples": ym.PATCH_HOP * ym.HOP,
        "centreOffsetMs": 487,
    }
    manifest = {
        "version": 1,
        "generator": "tools/audio-reference/make_fixtures.py",
        "params": params,
        "tolerances": TOLERANCES,
        "files": files,
    }
    (out / MANIFEST).write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


def format_json(paths: list[Path]) -> None:
    """Lay out written JSON the way the repo's formatter (biome, `pnpm format:check`) wants it.

    --check compares JSON by value, so this only keeps `pnpm format:check` green."""
    pnpm = shutil.which("pnpm")
    if pnpm is None:
        print("note: pnpm not found; run `pnpm exec biome format --write` on the JSON files", file=sys.stderr)
        return
    cmd = [pnpm, "exec", "biome", "format", "--write", *(str(p) for p in paths)]
    if subprocess.run(cmd, cwd=REPO, capture_output=True).returncode != 0:
        print(f"note: biome could not format {len(paths)} JSON file(s)", file=sys.stderr)


def fixture_files(d: Path) -> set[str]:
    return {
        p.name
        for p in d.iterdir()
        if p.name == MANIFEST or p.name.endswith(".s16") or p.name.endswith(".logmel.f32")
    }


def check(committed: Path) -> int:
    errors: list[str] = []
    with tempfile.TemporaryDirectory() as tmp:
        fresh = Path(tmp)
        build(fresh)
        want, have = fixture_files(fresh), fixture_files(committed) if committed.is_dir() else set()
        for name in sorted(want - have):
            errors.append(f"missing: {name}")
        for name in sorted(have - want):
            errors.append(f"unexpected: {name}")
        for name in sorted(want & have):
            a, b = (fresh / name).read_bytes(), (committed / name).read_bytes()
            if name.endswith(".logmel.f32"):
                x, y = np.frombuffer(a, "<f4"), np.frombuffer(b, "<f4")
                if x.shape != y.shape:
                    errors.append(f"{name}: {y.size} values, expected {x.size}")
                elif x.size and (err := float(np.max(np.abs(x - y)))) > MEL_CHECK_ABS:
                    errors.append(f"{name}: max abs difference {err:.3g} > {MEL_CHECK_ABS}")
            elif name == MANIFEST:
                if json.loads(a) != json.loads(b):
                    errors.append(f"{name}: differs (regenerate with make_fixtures.py)")
            elif a != b:
                errors.append(f"{name}: bytes differ")
    for e in errors:
        print(f"FAIL {e}", file=sys.stderr)
    if errors:
        print(f"{len(errors)} fixture difference(s) in {committed}", file=sys.stderr)
        return 1
    print(f"ok: {len(want)} fixture files in {committed} match the reference")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT, help="fixture directory")
    ap.add_argument("--check", action="store_true", help="compare with the committed fixtures")
    args = ap.parse_args()
    if args.check:
        return check(args.out)
    manifest = build(args.out)
    format_json([args.out / MANIFEST])
    total = sum(p.stat().st_size for p in args.out.iterdir() if p.name in fixture_files(args.out))
    for name, f in manifest["files"].items():
        onsets = "" if f["onsets"] is None else f", {f['onsets']} onsets"
        print(f"{name:18} {f['seconds']:4.1f} s  {f['frames']:4} frames  {f['patches']:2} patches{onsets}")
    print(f"wrote {len(manifest['files'])} clips to {args.out} ({total / 1e6:.2f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

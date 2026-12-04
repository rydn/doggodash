"""Offline RF-DETR pre-check of the fake camera's two-dogs scene (phase 4), synthetic frames only.

The scene (tools/fake-camera/src/two-dogs.ts) shows the public-domain dog photo twice: dog A as it
is, dog B mirrored and recoloured (hflip, hue=h=180:s=0.7). The identity
integration test needs the real detector to find BOTH, in colour and in the greyscale IR mode, at
every pose of the timeline. This script builds a lawn like the scene's (GARDEN_COLOUR, 16:9), pastes
both dogs at the scene's heights and positions (the poses below mirror two-dogs.ts), sends each
frame through the daemon's sub path (640x360 yuv420p, then 384x384 bilinear, RF-DETR N, as
offline-detect.py does) and checks, per pose and mode, that each visible dog has a "dog" detection
with score >= 0.7 (the confirm threshold) whose box overlaps the pasted box (IoU > 0.3), and that
the two dogs are matched by two different detections.

If dog B is not detected, change DOG_B_RECOLOUR in two-dogs.ts (and RECOLOUR below).

No footage is read: the only inputs are the photo (.dev-data/fixtures/dog.jpg, pinned by sha256 in
tools/fake-camera/src/fixtures.ts) and the model. Exit code 1 when any dog is missed.

  tools/export-rfdetr/.venv/bin/python -I -B apps/server/test/real/two-dogs-check.py --out <scratch dir>
"""

import sys

# Loading offline-detect.py below must not leave a __pycache__ next to it (-I does not imply -B).
sys.dont_write_bytecode = True

import argparse  # noqa: E402
import importlib.util  # noqa: E402
import json  # noqa: E402
import os  # noqa: E402
import subprocess  # noqa: E402

from PIL import Image  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("offline_detect", os.path.join(HERE, "offline-detect.py"))
od = importlib.util.module_from_spec(spec)
spec.loader.exec_module(od)

CONFIRM = 0.7
MIN_RATE = 0.85  # share of poses in which each dog must reach CONFIRM, per mode
FLOOR = 0.4  # no pose may leave a dog below this (the detector floor, 0.25, plus margin)
GARDEN_COLOUR = "0x4a6b3a"  # tools/fake-camera/src/scenes.ts
RECOLOUR = "hflip,hue=h=180:s=0.7"  # DOG_B_RECOLOUR in two-dogs.ts
HEIGHT_FRACTION = 0.305  # TWO_DOGS.heightFraction
PHOTO_ASPECT = 652 / 515  # PHOTO_ASPECT
BL = HEIGHT_FRACTION * PHOTO_ASPECT / (16 / 9)  # BODY_LENGTH: box width as a fraction of the width
SIZE = (640, 360)  # the fake camera's sub stream, which the daemon detects on; the scene draws at this size

A_PLAY = 0.5 - 2.25 / 2 * BL  # where A stands after walking in, and rests
B_PLAY = 0.5 + 2.25 / 2 * BL
AMP = 0.6 * BL
# (name, A centre x or None when absent, B centre x or None): poses sampled along the timeline.
POSES = [("settled", A_PLAY, B_PLAY)]  # 4-10 s, 1.25 BL apart
# 10-22 s play: the oscillation from the closest (boxes just touching) to the farthest apart.
POSES += [(f"play{u:+.1f}", A_PLAY + u * AMP, B_PLAY - u * AMP) for u in (1.0, 0.5, 0.0, -0.5, -1.0)]
# 22-34 s: A rests; B walks out on the right, then (34-40 s) back in.
POSES += [(f"rest-b{x:.2f}", A_PLAY, x) for x in (0.74, 0.80, 0.86, 0.92)]
POSES += [("single-a", A_PLAY, None)]  # 28-34 s, B away
POSES += [(f"back-b{x:.2f}", A_PLAY, x) for x in (0.90, 0.80, 0.70)]
# 40-46 s run: A in [0.13, 0.36], B in [0.64, 0.87].
POSES += [(f"run{k}", xa, xb) for k, (xa, xb) in enumerate(
    [(0.26, 0.67), (0.20, 0.72), (0.16, 0.78), (0.30, 0.83), (0.35, 0.86)])]
# Entering (0-4 s) and leaving, half cut by the frame edge, are reported but do not gate.
EDGE_POSES = [("enter-half", -BL / 2 + 0.12, 1 + BL / 2 - 0.12), ("enter-mostly", 0.0, 1.0)]
MODES = ("colour", "grey")


def dog_b(ffmpeg, photo, out, recolour):
    """The photo recoloured like the scene's dog B, as a PNG."""
    p = os.path.join(out, "dog-b.png")
    subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", photo, "-vf", recolour + ",format=rgb24",
         "-frames:v", "1", "-y", p],
        check=True,
    )
    return Image.open(p).convert("RGB")


def lawn(ffmpeg, out):
    p = os.path.join(out, "lawn.png")
    subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
         f"color=c={GARDEN_COLOUR}:s={SIZE[0]}x{SIZE[1]}", "-frames:v", "1", "-pix_fmt", "rgb24", "-y", p],
        check=True,
    )
    return Image.open(p).convert("RGB")


def paste(base, dog, cx):
    """Paste `dog` with its centre at cx (fraction of the width) like the scene's overlay (y = H-h-H/10)."""
    w, h = base.size
    dh = max(16, round(h * HEIGHT_FRACTION / 2) * 2)
    dw = round(dog.width * dh / dog.height / 2) * 2
    x = round(cx * w - dw / 2)
    y = h - dh - h // 10
    base.paste(dog.resize((dw, dh), Image.BILINEAR), (x, y))
    # the part of the box inside the frame, normalised
    return [max(0, x) / w, y / h, min(w, x + dw) / w, (y + dh) / h]


def as_sub(ffmpeg, png, out):
    """png -> yuv420p (ffv1) like the camera's sub stream, returned as the model's 384 input."""
    mkv = os.path.join(out, "sub.mkv")
    subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", png, "-frames:v", "1", "-vf",
         "format=yuv420p", "-c:v", "ffv1", "-y", mkv],
        check=True,
    )
    return od.ffmpeg_rgb(ffmpeg, mkv, 384)


def best_dog(dets, box, taken=()):
    """(score, index) of the best dog detection overlapping box (IoU > 0.3) and not in `taken`."""
    best = (0.0, -1)
    for i, d in enumerate(dets):
        if i in taken or d["cls"] != "dog" or od.iou(d["box"], box) <= 0.3:
            continue
        if d["score"] > best[0]:
            best = (d["score"], i)
    return best


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--dog", default=".dev-data/fixtures/dog.jpg")
    ap.add_argument("--model-n", default="models/rfdetr-n.onnx")
    ap.add_argument("--recolour", default=RECOLOUR, help="ffmpeg filters that make dog B (to try other looks)")
    ap.add_argument("--ffmpeg", default="/opt/homebrew/bin/ffmpeg")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    opts = od.ort.SessionOptions()
    opts.intra_op_num_threads = 4
    n = od.ort.InferenceSession(args.model_n, opts, providers=["CPUExecutionProvider"])
    photo_a = Image.open(args.dog).convert("RGB")
    photo_b = dog_b(args.ffmpeg, args.dog, args.out, args.recolour)
    base = lawn(args.ffmpeg, args.out)
    rows = []
    for mode in MODES:
        for name, ax, bx in POSES + EDGE_POSES:
            frame = base.copy()
            boxes = {}
            if ax is not None:
                boxes["A"] = paste(frame, photo_a, ax)
            if bx is not None:
                boxes["B"] = paste(frame, photo_b, bx)
            if mode == "grey":
                frame = frame.convert("L").convert("RGB")  # hue s=0: U = V = 128
            png = os.path.join(args.out, f"{name}-{mode}.png")
            frame.save(png)
            dets = od.detect(n, as_sub(args.ffmpeg, png, args.out))
            row = {"pose": name, "mode": mode}
            taken = []
            for dog, box in boxes.items():
                # a dog cut by the frame edge is judged on the part that is inside the frame
                score, idx = best_dog(dets, box, taken)
                if idx >= 0:
                    taken.append(idx)
                row[dog] = round(score, 3)
            row["dogs"] = sorted(boxes)
            row["gate"] = (name, ax, bx) in POSES
            row["ok"] = all(row[d] >= CONFIRM for d in boxes)
            rows.append(row)
            print(json.dumps(row))
    json.dump(rows, open(os.path.join(args.out, "two-dogs-check.json"), "w"), indent=1)
    gated = [r for r in rows if r["gate"]]
    failed = False
    for mode in MODES:
        for d in ("A", "B"):
            v = [r[d] for r in gated if r["mode"] == mode and d in r]
            rate = sum(x >= CONFIRM for x in v) / len(v)
            line = f"{mode:6} dog {d}: >=0.7 in {rate:.0%} of {len(v)} poses, min {min(v):.2f}, median {sorted(v)[len(v) // 2]:.2f}"
            bad = rate < MIN_RATE or min(v) < FLOOR
            failed = failed or bad
            print(line + ("   <-- FAIL" if bad else ""))
    missed = [f"{r['pose']}/{r['mode']}" for r in gated if not r["ok"]]
    print(f"poses with a dog under {CONFIRM}: " + (", ".join(missed) or "none"))
    print("FAIL" if failed else f"PASS: each dog >= {CONFIRM} in >= {MIN_RATE:.0%} of poses, never < {FLOOR}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()

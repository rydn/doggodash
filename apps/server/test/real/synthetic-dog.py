"""Dog-size sweep on real camera backgrounds (P16), for when no real dog shows up in a soak.

Pastes the public-domain test photo (.dev-data/fixtures/dog.jpg, see tools/fake-camera) onto
real frames of the soak (sub frames from frames/, main frames extracted by offline-detect.py)
at several heights (fraction of the frame height) and lawn positions, then scores each variant
of offline-detect.py (sub_n = the daemon's path, sub_s, main_n, main_tiles_n, main_tiles_s).
The photo is a rectangle with its own background, so the numbers show the trend with size, not
absolute real-world recall (a real dog on grass, in motion, at night will score lower).

  tools/export-rfdetr/.venv/bin/python -I apps/server/test/real/synthetic-dog.py \
      --soak <kept dir> --offline <offline-detect out dir> --out <scratch dir>
"""

import argparse
import importlib.util
import json
import os
import statistics

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("offline_detect", os.path.join(HERE, "offline-detect.py"))
od = importlib.util.module_from_spec(spec)
spec.loader.exec_module(od)

HEIGHTS = [0.08, 0.12, 0.16, 0.20, 0.25, 0.35]
# Centre positions on the lawn (normalised), the same for both cameras' default presets.
POSITIONS = [(0.35, 0.65), (0.6, 0.55), (0.8, 0.75)]


def paste(base, dog, h_frac, pos):
    w, h = base.size
    dh = max(4, int(round(h * h_frac)))
    dw = max(4, int(round(dog.width * dh / dog.height)))
    d = dog.resize((dw, dh), Image.BILINEAR)
    x = int(pos[0] * w - dw / 2)
    y = int(pos[1] * h - dh / 2)
    x = min(max(0, x), w - dw)
    y = min(max(0, y), h - dh)
    out = base.copy()
    out.paste(d, (x, y))
    return out, [x / w, y / h, (x + dw) / w, (y + dh) / h]


def best_dog(dets, box):
    """Best dog score overlapping the pasted box (IoU > 0.3), else 0."""
    return max([d["score"] for d in dets if d["cls"] == "dog" and od.iou(d["box"], box) > 0.3], default=0.0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--soak", required=True)
    ap.add_argument("--offline", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--dog", default=".dev-data/fixtures/dog.jpg")
    ap.add_argument("--model-n", default="models/rfdetr-n.onnx")
    ap.add_argument("--model-s", default="models/rfdetr-s.onnx")
    ap.add_argument("--ffmpeg", default="/opt/homebrew/bin/ffmpeg")
    ap.add_argument("--frames", type=int, default=3)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    opts = od.ort.SessionOptions()
    opts.intra_op_num_threads = 4
    n = od.ort.InferenceSession(args.model_n, opts, providers=["CPUExecutionProvider"])
    s = od.ort.InferenceSession(args.model_s, opts, providers=["CPUExecutionProvider"])
    dog = Image.open(args.dog).convert("RGB")
    rows = json.load(open(os.path.join(args.offline, "offline.json")))
    results = []
    for cam in sorted({r["cameraId"] for r in rows}):
        picks = [r for r in rows if r["cameraId"] == cam and r["why"] == "periodic" and "main_n" in r]
        step = max(1, len(picks) // args.frames)
        for r in picks[::step][: args.frames]:
            sub = Image.open(os.path.join(args.soak, "frames", r["file"])).convert("RGB")
            main = Image.open(os.path.join(args.offline, "main", r["file"])).convert("RGB")
            for hf in HEIGHTS:
                for pos in POSITIONS:
                    sub_c, box = paste(sub, dog, hf, pos)
                    main_c, _ = paste(main, dog, hf, pos)
                    sp = os.path.join(args.out, "sub.png")
                    mp = os.path.join(args.out, "main.png")
                    sub_c.save(sp)
                    main_c.save(mp)
                    res = {"cameraId": cam, "file": r["file"], "h": hf, "pos": pos}
                    res["sub_n"] = best_dog(od.detect(n, od.ffmpeg_rgb(args.ffmpeg, sp, 384)), box)
                    res["sub_s"] = best_dog(od.detect(s, od.ffmpeg_rgb(args.ffmpeg, sp, 512)), box)
                    res["main_n"] = best_dog(od.detect(n, od.ffmpeg_rgb(args.ffmpeg, mp, 384)), box)
                    res["main_tiles_n"] = best_dog(od.run_tiles(args.ffmpeg, n, 384, mp, *main_c.size), box)
                    res["main_tiles_s"] = best_dog(od.run_tiles(args.ffmpeg, s, 512, mp, *main_c.size), box)
                    results.append(res)
    json.dump(results, open(os.path.join(args.out, "synthetic.json"), "w"))
    variants = ["sub_n", "sub_s", "main_n", "main_tiles_n", "main_tiles_s"]
    summary = {}
    for hf in HEIGHTS:
        rs = [r for r in results if r["h"] == hf]
        summary[str(hf)] = {
            v: {
                "median": round(statistics.median([r[v] for r in rs]), 2),
                "min": round(min(r[v] for r in rs), 2),
                ">=0.7": f"{sum(r[v] >= 0.7 for r in rs)}/{len(rs)}",
            }
            for v in variants
        }
    json.dump(summary, open(os.path.join(args.out, "summary.json"), "w"), indent=1)
    for hf, per in summary.items():
        print(hf, " ".join(f"{v}: med {x['median']} min {x['min']} ok {x['>=0.7']}" for v, x in per.items()))


if __name__ == "__main__":
    main()

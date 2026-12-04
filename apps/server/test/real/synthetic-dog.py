"""Dog-size sweep, for when no real dog shows up in a soak (P16), and the Phase 2b offline check.

Pastes the public-domain test photo (.dev-data/fixtures/dog.jpg, see tools/fake-camera) at several
heights (fraction of the frame height) and lawn positions, then scores each variant of
offline-detect.py:

  sub_n           sub frame -> 384, RF-DETR N (the daemon's sub path)
  sub_s, main_n   (soak mode only, as in P16)
  main_tiles_n    2x2 tiles of the native main frame -> 384, N (the P16 measurement)
  main_tiles_s    (soak mode only)
  canvas_tiles_n  the Phase 2b daemon path: main -> 1280x720 canvas -> 2x2 tiles of 704x396 -> 384
                  (bicubic, like the tiling.rs Resampler), N, merged like tiling.rs merge_tiles
  crop_n          a CropPlanner square (3x the dog's larger side, 192-720 px) of the canvas -> 384
                  (bicubic), N, centred on the dog's true box (what a track that follows the dog
                  would ask for)
  crop_n_off      the same with the target box off by (+0.25 w, +0.15 h), a lagging track

Backgrounds:
  --fake-lawn     generated locally with ffmpeg lavfi at --main-size (the fake camera's plain
                  GARDEN_COLOUR lawn, plus grain and a textured garden with hedge, border and patio),
                  6 backgrounds; the sub frame is the composite scaled to 640x360. No footage read.
  --soak/--offline  real frames of a kept analytics-soak dir (sub frames from frames/, main frames
                  extracted by offline-detect.py), as in P16.
In fake-lawn mode the composites go through yuv420p (ffv1, lossless otherwise) like a camera stream.

The photo is a rectangle with its own background, so the numbers show the trend with size, not
absolute real-world recall (a real dog on grass, in motion, at night will score lower).

  tools/export-rfdetr/.venv/bin/python -I -B apps/server/test/real/synthetic-dog.py \
      --fake-lawn --out <scratch dir>
  tools/export-rfdetr/.venv/bin/python -I -B apps/server/test/real/synthetic-dog.py \
      --soak <kept dir> --offline <offline-detect out dir> --out <scratch dir>
"""

import sys

# Loading offline-detect.py below must not leave a __pycache__ next to it (-I does not imply -B).
sys.dont_write_bytecode = True

import argparse  # noqa: E402
import importlib.util  # noqa: E402
import json  # noqa: E402
import os  # noqa: E402
import statistics  # noqa: E402
import subprocess  # noqa: E402

from PIL import Image  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("offline_detect", os.path.join(HERE, "offline-detect.py"))
od = importlib.util.module_from_spec(spec)
spec.loader.exec_module(od)

SOAK_HEIGHTS = [0.08, 0.12, 0.16, 0.20, 0.25, 0.35]
FAKE_HEIGHTS = [0.08, 0.10, 0.12, 0.16, 0.20]
# Centre positions on the lawn (normalised), the same for both cameras' default presets (P16).
POSITIONS = [(0.35, 0.65), (0.6, 0.55), (0.8, 0.75)]
# Fake-lawn only: the centre of the frame, on the cross where all four tiles overlap (the
# fake camera's dog-walk resting spot); reported apart from the P16 positions.
SEAM = (0.5, 0.5)
CONFIRM = 0.7
GARDEN_COLOUR = "0x4a6b3a"  # tools/fake-camera/src/scenes.ts
CROP_OFF = (0.25, 0.15)


def fake_lawns(ffmpeg, out, size):
    """Six lavfi lawn backgrounds at size (w, h) as PNG paths: plain, plain + grain x2, garden x3."""
    w, h = size
    graphs = {
        "plain": f"color=c={GARDEN_COLOUR}:s={w}x{h}",
        "grain-1": f"color=c={GARDEN_COLOUR}:s={w}x{h},format=yuv444p,noise=alls=14:allf=u:all_seed=1",
        "grain-2": f"color=c={GARDEN_COLOUR}:s={w}x{h},format=yuv444p,noise=alls=24:allf=u:all_seed=2,gblur=sigma=1",
    }
    for k in (1, 2, 3):
        graphs[f"garden-{k}"] = (
            f"color=c={GARDEN_COLOUR}:s={w}x{h},format=yuv444p,"
            f"noise=alls=60:allf=u:all_seed={10 + k},gblur=sigma={2 + k},"
            f"noise=alls=12:allf=u:all_seed={20 + k},hue=h={(k - 2) * 8}:b={(k - 2) * 0.3},"
            # hedge, a soil border under it, a patio corner
            f"drawbox=x=0:y=0:w=iw:h=ih*0.{24 + 3 * k}:color=0x2c4224:t=fill,"
            f"drawbox=x=0:y=ih*0.{24 + 3 * k}:w=iw:h=ih*0.025:color=0x5a4a3a:t=fill,"
            f"drawbox=x=iw*0.{70 - 10 * k}:y=ih*0.88:w=iw*0.22:h=ih*0.12:color=0x8c8a82:t=fill"
        )
    paths = []
    for name, graph in graphs.items():
        p = os.path.join(out, f"bg-{name}.png")
        subprocess.run(
            [ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", graph, "-frames:v", "1",
             "-pix_fmt", "rgb24", "-y", p],
            check=True,
        )
        paths.append((name, p))
    return paths


def as_stream(ffmpeg, png, dst, size=None):
    """png -> one yuv420p ffv1 frame at dst (optionally scaled to size like a camera's encoder)."""
    vf = "format=yuv420p"
    if size:
        vf = f"scale={size[0]}:{size[1]}:flags=area," + vf
    subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", png, "-frames:v", "1", "-vf", vf,
         "-c:v", "ffv1", "-y", dst],
        check=True,
    )
    return dst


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


def offset(box, frac):
    w, h = box[2] - box[0], box[3] - box[1]
    return [box[0] + frac[0] * w, box[1] + frac[1] * h, box[2] + frac[0] * w, box[3] + frac[1] * h]


def score_canvas(args, n, main_src, box, res):
    """canvas_tiles_n, crop_n and crop_n_off for one composite main frame."""
    canvas_png = od.to_canvas(args.ffmpeg, main_src, os.path.join(args.out, "canvas.png"))
    res["canvas_tiles_n"] = best_dog(od.run_canvas_tiles(args.ffmpeg, n, 384, canvas_png), box)
    res["crop_side"] = od.crop_square(box)[0]
    res["crop_n"] = best_dog(od.run_crops(args.ffmpeg, n, 384, canvas_png, [box]), box)
    res["crop_n_off"] = best_dog(od.run_crops(args.ffmpeg, n, 384, canvas_png, [offset(box, CROP_OFF)]), box)


def run_fake(args, n, dog):
    w, h = (int(v) for v in args.main_size.split("x"))
    results = []
    for bg_name, bg_path in fake_lawns(args.ffmpeg, args.out, (w, h)):
        base = Image.open(bg_path).convert("RGB")
        for hf in args.heights:
            for pos in POSITIONS + [SEAM]:
                main_c, box = paste(base, dog, hf, pos)
                png = os.path.join(args.out, "main.png")
                main_c.save(png)
                mp = as_stream(args.ffmpeg, png, os.path.join(args.out, "main.mkv"))
                sp = as_stream(args.ffmpeg, png, os.path.join(args.out, "sub.mkv"), (640, 360))
                res = {"bg": bg_name, "h": hf, "pos": list(pos), "seam": pos == SEAM, "box": box}
                res["sub_n"] = best_dog(od.detect(n, od.ffmpeg_rgb(args.ffmpeg, sp, 384)), box)
                res["main_tiles_n"] = best_dog(od.run_tiles(args.ffmpeg, n, 384, mp, w, h), box)
                score_canvas(args, n, mp, box, res)
                results.append(res)
        print(f"background {bg_name} done", file=sys.stderr)
    return results


def run_soak(args, n, s, dog):
    rows = json.load(open(os.path.join(args.offline, "offline.json")))
    results = []
    for cam in sorted({r["cameraId"] for r in rows}):
        picks = [r for r in rows if r["cameraId"] == cam and r["why"] == "periodic" and "main_n" in r]
        step = max(1, len(picks) // args.frames)
        for r in picks[::step][: args.frames]:
            sub = Image.open(os.path.join(args.soak, "frames", r["file"])).convert("RGB")
            main = Image.open(os.path.join(args.offline, "main", r["file"])).convert("RGB")
            for hf in args.heights:
                for pos in POSITIONS:
                    sub_c, box = paste(sub, dog, hf, pos)
                    main_c, _ = paste(main, dog, hf, pos)
                    sp = os.path.join(args.out, "sub.png")
                    mp = os.path.join(args.out, "main.png")
                    sub_c.save(sp)
                    main_c.save(mp)
                    res = {"cameraId": cam, "file": r["file"], "h": hf, "pos": pos, "seam": False}
                    res["sub_n"] = best_dog(od.detect(n, od.ffmpeg_rgb(args.ffmpeg, sp, 384)), box)
                    res["sub_s"] = best_dog(od.detect(s, od.ffmpeg_rgb(args.ffmpeg, sp, 512)), box)
                    res["main_n"] = best_dog(od.detect(n, od.ffmpeg_rgb(args.ffmpeg, mp, 384)), box)
                    res["main_tiles_n"] = best_dog(od.run_tiles(args.ffmpeg, n, 384, mp, *main_c.size), box)
                    res["main_tiles_s"] = best_dog(od.run_tiles(args.ffmpeg, s, 512, mp, *main_c.size), box)
                    score_canvas(args, n, mp, box, res)
                    results.append(res)
    return results


def stats(rs, v):
    vals = [r[v] for r in rs]
    ok = sum(x >= CONFIRM for x in vals)
    return {
        "median": round(statistics.median(vals), 2),
        "min": round(min(vals), 2),
        ">=0.7": f"{ok}/{len(vals)}",
        "rate": ok / len(vals),
    }


def expectations(summary):
    """T8: canvas_tiles_n within 1/18 of main_tiles_n at 12-16 %; crop_n >= tiles at 8-12 %."""
    checks = []
    for hf in ("0.12", "0.16"):
        if hf in summary:
            a, b = summary[hf]["p16"]["canvas_tiles_n"], summary[hf]["p16"]["main_tiles_n"]
            checks.append({
                "check": f"canvas_tiles_n within 1/18 of main_tiles_n at {hf}",
                "canvas_tiles_n": a[">=0.7"], "main_tiles_n": b[">=0.7"],
                "ok": abs(a["rate"] - b["rate"]) <= 1 / 18 + 1e-9,
            })
    for hf in ("0.08", "0.1", "0.12"):
        if hf in summary:
            per = summary[hf]["all"]
            for tiles in ("canvas_tiles_n", "main_tiles_n"):
                checks.append({
                    "check": f"crop_n >= {tiles} at {hf}",
                    "crop_n": per["crop_n"][">=0.7"], tiles: per[tiles][">=0.7"],
                    "ok": per["crop_n"]["rate"] >= per[tiles]["rate"],
                })
    return checks


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fake-lawn", action="store_true")
    ap.add_argument("--main-size", default="2560x1440", help="fake-lawn main stream size")
    ap.add_argument("--soak")
    ap.add_argument("--offline")
    ap.add_argument("--out", required=True)
    ap.add_argument("--dog", default=".dev-data/fixtures/dog.jpg")
    ap.add_argument("--model-n", default="models/rfdetr-n.onnx")
    ap.add_argument("--model-s", default="models/rfdetr-s.onnx")
    ap.add_argument("--ffmpeg", default="/opt/homebrew/bin/ffmpeg")
    ap.add_argument("--frames", type=int, default=3)
    ap.add_argument("--heights", type=lambda v: [float(x) for x in v.split(",")])
    args = ap.parse_args()
    if not args.fake_lawn and not (args.soak and args.offline):
        ap.error("pass --fake-lawn, or --soak and --offline")
    args.heights = args.heights or (FAKE_HEIGHTS if args.fake_lawn else SOAK_HEIGHTS)
    os.makedirs(args.out, exist_ok=True)
    opts = od.ort.SessionOptions()
    opts.intra_op_num_threads = 4
    n = od.ort.InferenceSession(args.model_n, opts, providers=["CPUExecutionProvider"])
    dog = Image.open(args.dog).convert("RGB")
    if args.fake_lawn:
        results = run_fake(args, n, dog)
        variants = ["sub_n", "main_tiles_n", "canvas_tiles_n", "crop_n", "crop_n_off"]
    else:
        s = od.ort.InferenceSession(args.model_s, opts, providers=["CPUExecutionProvider"])
        results = run_soak(args, n, s, dog)
        variants = ["sub_n", "sub_s", "main_n", "main_tiles_n", "main_tiles_s", "canvas_tiles_n", "crop_n",
                    "crop_n_off"]
    json.dump(results, open(os.path.join(args.out, "synthetic.json"), "w"))
    summary = {}
    for hf in args.heights:
        rs = [r for r in results if r["h"] == hf]
        groups = {"all": rs, "p16": [r for r in rs if not r["seam"]], "seam": [r for r in rs if r["seam"]]}
        summary[str(hf)] = {g: {v: stats(x, v) for v in variants} for g, x in groups.items() if x}
        summary[str(hf)]["crop_side"] = sorted({r["crop_side"] for r in rs})
    checks = expectations(summary)
    json.dump({"summary": summary, "expectations": checks}, open(os.path.join(args.out, "summary.json"), "w"),
              indent=1)
    for hf, per in summary.items():
        for g in ("p16", "seam"):
            if g in per:
                print(hf, g, " | ".join(f"{v}: med {x['median']} min {x['min']} ok {x['>=0.7']}"
                                        for v, x in per[g].items()))
    for c in checks:
        print(("PASS " if c["ok"] else "FAIL ") + json.dumps(c))


if __name__ == "__main__":
    main()

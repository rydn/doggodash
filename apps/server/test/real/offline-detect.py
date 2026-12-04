"""Offline detection review for a real-camera analytics soak (P16).

Reads the kept temp dir of analytics-soak.ts (soak.json, frames/, recordings/) and runs RF-DETR
on every sub-stream frame the soak grabbed, in several variants, to compare what the daemon sees
(640x360 sub stretched to 384x384, RF-DETR N) with alternatives:

  sub_n        sub frame -> 384x384, RF-DETR N  (exactly the daemon's input path)
  sub_s        sub frame -> 512x512, RF-DETR S
  main_n       main frame (same moment, from the recorded segment) -> 384x384, RF-DETR N
  main_tiles_n main frame cut into 2x2 overlapping tiles, each -> 384x384, RF-DETR N
  main_tiles_s the same tiles -> 512x512, RF-DETR S
  canvas_tiles_n  the Phase 2b daemon path: main frame -> 1280x720 rgb24 canvas (dd-ingest's main
               reader), then 2x2 tiles of 704x396 -> 384x384, RF-DETR N, merged like
               crates/dd-vision/src/tiling.rs merge_tiles (seam join, NMS, fragment rule, h<=0.45)
  crop_n       square crops of the same canvas (3x the target's larger side, 192-720 px, shifted
               inside the frame, like tiling.rs CropPlanner) -> 384x384, RF-DETR N, boxes cut by
               an interior crop edge dropped. Here the targets are the canvas_tiles_n detections
               (what a track would follow); synthetic-dog.py uses the pasted dog's true box.

All resizes go through ffmpeg with the daemon's filter (scale=WxH:flags=bilinear,format=rgb24),
so the tensors match what dd-ingest feeds the model. The canvas -> 384 step of canvas_tiles_n and
crop_n is ffmpeg crop + scale with flags=bicubic: tiling.rs Resampler is an ffmpeg-like bicubic
(libswscale's B=0, C=0.6). Writes offline.json (every detection of
dog/cat/person/bird >= 0.25 per frame and variant, boxes normalised to the full frame) and
annotated JPEGs for frames with any detection >= --mark into <out>/marked/, plus contact sheets
of all periodic frames into <out>/sheets/ for a by-eye check of missed animals.

Frames and footage never leave the machine. Run with the export-rfdetr venv (onnxruntime, numpy,
Pillow):
  tools/export-rfdetr/.venv/bin/python -I -B apps/server/test/real/offline-detect.py \
      --soak <kept dir> --out <scratch dir>
"""

import argparse
import json
import math
import os
import subprocess
import sys

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageDraw

CLASSES = {1: "person", 16: "bird", 17: "cat", 18: "dog"}
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(3, 1, 1)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(3, 1, 1)
FLOOR = 0.25
VARIANTS = ("sub_n", "sub_s", "main_n", "main_tiles_n", "main_tiles_s", "canvas_tiles_n", "crop_n")


def ffmpeg_rgb(ffmpeg, src, size, crop=None, seek=None, flags="bilinear"):
    """Decode one frame of src (an image, or a video at `seek` seconds) to size x size rgb24."""
    vf = f"scale={size}:{size}:flags={flags},format=rgb24"
    if crop:
        w, h, x, y = crop
        vf = f"crop={w}:{h}:{x}:{y}," + vf
    args = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    if seek is not None:
        args += ["-ss", f"{seek:.3f}"]
    args += ["-i", src, "-frames:v", "1", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]
    out = subprocess.run(args, capture_output=True, check=True).stdout
    return np.frombuffer(out, dtype=np.uint8).reshape(size, size, 3)


def detect(session, rgb):
    x = (rgb.astype(np.float32).transpose(2, 0, 1) / 255.0 - MEAN) / STD
    dets, logits = session.run(["dets", "labels"], {"input": x[None]})
    dets, logits = dets[0], logits[0]
    wanted = list(CLASSES)
    sub = logits[:, wanted]
    best = sub.argmax(axis=1)
    scores = 1.0 / (1.0 + np.exp(-sub[np.arange(len(sub)), best]))
    out = []
    for q in np.argsort(-scores):
        s = float(scores[q])
        if s < FLOOR:
            break
        cx, cy, w, h = (float(v) for v in dets[q])
        x0, y0 = max(0.0, cx - w / 2), max(0.0, cy - h / 2)
        x1, y1 = min(1.0, cx + w / 2), min(1.0, cy + h / 2)
        if x1 <= x0 or y1 <= y0:
            continue
        out.append({"cls": CLASSES[wanted[best[q]]], "score": round(s, 3), "box": [x0, y0, x1, y1]})
    return dedupe(out)


def iou(a, b):
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def dedupe(dets, max_iou=0.8):
    kept = []
    for d in sorted(dets, key=lambda d: -d["score"]):
        if all(iou(k["box"], d["box"]) <= max_iou for k in kept):
            kept.append(d)
    return kept


def tiles(width, height, grid=2, overlap=0.1):
    tw = int(round(width / grid * (1 + overlap))) // 2 * 2
    th = int(round(height / grid * (1 + overlap))) // 2 * 2
    xs = [round(i * (width - tw) / (grid - 1)) // 2 * 2 for i in range(grid)]
    ys = [round(j * (height - th) / (grid - 1)) // 2 * 2 for j in range(grid)]
    return [(tw, th, x, y) for y in ys for x in xs]


def run_tiles(ffmpeg, session, size, src, width, height):
    out = []
    for tw, th, x, y in tiles(width, height):
        for d in detect(session, ffmpeg_rgb(ffmpeg, src, size, crop=(tw, th, x, y))):
            b = d["box"]
            d["box"] = [
                (x + b[0] * tw) / width,
                (y + b[1] * th) / height,
                (x + b[2] * tw) / width,
                (y + b[3] * th) / height,
            ]
            out.append(d)
    return dedupe(out, 0.5)


# --- Phase 2b daemon path (crates/dd-vision/src/tiling.rs), ported for the offline check ---

MAIN_CANVAS = (1280, 720)
# The tiling.rs Resampler's kernel for the canvas -> detector input step (tiles and crops).
CANVAS_FLAGS = "bicubic"
LEFT, TOP, RIGHT, BOTTOM = 1, 2, 4, 8
# MergeConfig::default()
CUT_MARGIN, NMS_IOU, FRAGMENT_OVERLAP, SEAM_OVERLAP, MAX_H = 0.01, 0.5, 0.6, 0.5, 0.45
# CropConfig::default()
CROP_SCALE, CROP_MIN, CROP_MAX, CROP_MAX_N, CROP_MERGE, CROP_EDGE = 3.0, 192, 720, 2, 1.5, 0.02


def to_canvas(ffmpeg, src, dst, canvas=MAIN_CANVAS):
    """The main reader's frame: src -> canvas rgb24 (fps=N,scale=1280:720:flags=bilinear), as a
    lossless PNG at dst."""
    w, h = canvas
    subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", src, "-frames:v", "1",
         "-vf", f"scale={w}:{h}:flags=bilinear,format=rgb24", "-y", dst],
        check=True,
    )
    return dst


def interior_edges(rect, canvas):
    """Edges of rect (w, h, x, y) that lie inside the canvas (Rect::interior_edges)."""
    w, h, x, y = rect
    e = 0
    if x > 0:
        e |= LEFT
    if y > 0:
        e |= TOP
    if x + w < canvas[0]:
        e |= RIGHT
    if y + h < canvas[1]:
        e |= BOTTOM
    return e


def edges_near(b, edges, margin):
    """Edges in `edges` that box b ([x0, y0, x1, y1], region-normalised) is within margin of."""
    near = 0
    if edges & LEFT and b[0] <= margin:
        near |= LEFT
    if edges & TOP and b[1] <= margin:
        near |= TOP
    if edges & RIGHT and b[2] >= 1.0 - margin:
        near |= RIGHT
    if edges & BOTTOM and b[3] >= 1.0 - margin:
        near |= BOTTOM
    return near


def map_box(b, rect, canvas):
    w, h, x, y = rect
    cw, ch = canvas
    return [(x + b[0] * w) / cw, (y + b[1] * h) / ch, (x + b[2] * w) / cw, (y + b[3] * h) / ch]


def _overlap(a0, a1, b0, b1):
    return max(0.0, min(a1, b1) - max(a0, b0))


def _area(b):
    return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])


def _join(a, b):
    """tiling.rs join(): a and b (pieces) joined across a seam, or None."""
    if a["cls"] != b["cls"]:
        return None
    ab, bb = a["box"], b["box"]
    across_x = (a["cut"] & RIGHT and b["cut"] & LEFT and ab[0] < bb[0] <= ab[2]
                and _overlap(ab[1], ab[3], bb[1], bb[3]) >= SEAM_OVERLAP * min(ab[3] - ab[1], bb[3] - bb[1]))
    across_y = (a["cut"] & BOTTOM and b["cut"] & TOP and ab[1] < bb[1] <= ab[3]
                and _overlap(ab[0], ab[2], bb[0], bb[2]) >= SEAM_OVERLAP * min(ab[2] - ab[0], bb[2] - bb[0]))
    if across_x:
        cut = (a["cut"] & ~RIGHT) | (b["cut"] & ~LEFT)
    elif across_y:
        cut = (a["cut"] & ~BOTTOM) | (b["cut"] & ~TOP)
    else:
        return None
    box = [min(ab[0], bb[0]), min(ab[1], bb[1]), max(ab[2], bb[2]), max(ab[3], bb[3])]
    return {"cls": a["cls"], "score": max(a["score"], b["score"]), "box": box, "cut": cut}


def merge_tiles(rects, per_tile, canvas):
    """tiling.rs merge_tiles(): per_tile[i] (tile-normalised) for rects[i] -> full-frame boxes."""
    pieces = []
    for rect, dets in zip(rects, per_tile):
        edges = interior_edges(rect, canvas)
        for d in dets:
            pieces.append({"cls": d["cls"], "score": d["score"], "box": map_box(d["box"], rect, canvas),
                           "cut": edges_near(d["box"], edges, CUT_MARGIN)})
    joined = True
    while joined:
        joined = False
        for i in range(len(pieces)):
            for j in range(len(pieces)):
                if i == j:
                    continue
                p = _join(pieces[i], pieces[j])
                if p:
                    pieces[i] = p
                    # swap_remove(j)
                    pieces[j] = pieces[-1]
                    pieces.pop()
                    joined = True
                    break
            if joined:
                break
    pieces.sort(key=lambda p: (p["cut"] != 0, -p["score"]))
    kept = []
    for p in pieces:
        b = p["box"]
        suppressed = any(
            iou(k["box"], b) > NMS_IOU
            or (p["cut"] and k["cls"] == p["cls"] and _area(b) > 0
                and _overlap(k["box"][0], k["box"][2], b[0], b[2]) * _overlap(k["box"][1], k["box"][3], b[1], b[3])
                >= FRAGMENT_OVERLAP * _area(b))
            for k in kept
        )
        if not suppressed:
            kept.append(p)
    out = [{"cls": p["cls"], "score": p["score"], "box": p["box"]} for p in kept if p["box"][3] - p["box"][1] <= MAX_H]
    return sorted(out, key=lambda d: -d["score"])


def run_canvas_tiles(ffmpeg, session, size, canvas_png, canvas=MAIN_CANVAS):
    """canvas_tiles_n: 2x2 tiles of the canvas (TileGrid::main(): 704x396) -> size, merged."""
    rects = tiles(*canvas)
    per_tile = [detect(session, ffmpeg_rgb(ffmpeg, canvas_png, size, crop=r, flags=CANVAS_FLAGS))
                for r in rects]
    return merge_tiles(rects, per_tile, canvas)


def _px(v, hi):
    """tiling.rs px(): f32::round (half away from zero) clamped to 0..=hi."""
    return int(min(max(math.floor(v + 0.5), 0), hi))


def _square_at(cx, cy, side, canvas):
    return (side, side, _px(cx - side / 2, canvas[0] - side), _px(cy - side / 2, canvas[1] - side))


def crop_square(target, canvas=MAIN_CANVAS):
    """CropPlanner::square(): the square crop (w, h, x, y) around a full-frame [x0, y0, x1, y1]."""
    cw, ch = canvas
    limit = min(CROP_MAX, cw, ch)
    larger = max((target[2] - target[0]) * cw, (target[3] - target[1]) * ch)
    side = max(_px(CROP_SCALE * larger, limit), min(CROP_MIN, limit))
    return _square_at((target[0] + target[2]) / 2 * cw, (target[1] + target[3]) / 2 * ch, side, canvas)


def plan_crops(targets, canvas=MAIN_CANVAS):
    """CropPlanner::plan(): squares for targets (highest priority first), merged, at most 2."""
    limit = min(CROP_MAX, canvas[0], canvas[1])
    crops = [crop_square(t, canvas) for t in targets if all(math.isfinite(v) for v in t)]
    merged = True
    while merged:
        merged = False
        for i in range(len(crops)):
            for j in range(i + 1, len(crops)):
                a, b = crops[i], crops[j]
                x0, y0 = min(a[2], b[2]), min(a[3], b[3])
                x1, y1 = max(a[2] + a[0], b[2] + b[0]), max(a[3] + a[1], b[3] + b[1])
                side = max(x1 - x0, y1 - y0)
                if side <= limit and side <= CROP_MERGE * max(a[0], b[0]):
                    crops[i] = _square_at((x0 + x1) / 2, (y0 + y1) / 2, side, canvas)
                    crops.pop(j)
                    merged = True
                    break
            if merged:
                break
    return crops[:CROP_MAX_N]


def run_crops(ffmpeg, session, size, canvas_png, targets, canvas=MAIN_CANVAS):
    """crop_n: each planned crop of the canvas -> size; boxes cut by an interior crop edge are
    dropped (CropPlanner::map_detections), the rest mapped to the full frame."""
    out = []
    for rect in plan_crops(targets, canvas):
        edges = interior_edges(rect, canvas)
        for d in detect(session, ffmpeg_rgb(ffmpeg, canvas_png, size, crop=rect, flags=CANVAS_FLAGS)):
            if edges_near(d["box"], edges, CROP_EDGE) == 0:
                out.append({**d, "box": map_box(d["box"], rect, canvas)})
    return dedupe(out, 0.5)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--soak", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--model-n", default="models/rfdetr-n.onnx")
    ap.add_argument("--model-s", default="models/rfdetr-s.onnx")
    ap.add_argument("--ffmpeg", default="/opt/homebrew/bin/ffmpeg")
    ap.add_argument("--mark", type=float, default=0.3)
    args = ap.parse_args()

    soak = json.load(open(os.path.join(args.soak, "soak.json")))
    os.makedirs(os.path.join(args.out, "marked"), exist_ok=True)
    os.makedirs(os.path.join(args.out, "sheets"), exist_ok=True)
    os.makedirs(os.path.join(args.out, "main"), exist_ok=True)
    os.makedirs(os.path.join(args.out, "canvas"), exist_ok=True)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 4
    n = ort.InferenceSession(args.model_n, opts, providers=["CPUExecutionProvider"])
    s = ort.InferenceSession(args.model_s, opts, providers=["CPUExecutionProvider"])

    segments = soak["segments"]
    results = []
    grabs = [g for g in soak["grabs"] if g["ok"]]
    for i, g in enumerate(grabs):
        sub_png = os.path.join(args.soak, "frames", g["file"])
        if not os.path.exists(sub_png):
            continue
        row = {"cameraId": g["cameraId"], "tsMs": g["tsMs"], "file": g["file"], "why": g["why"]}
        row["sub_n"] = detect(n, ffmpeg_rgb(args.ffmpeg, sub_png, 384))
        row["sub_s"] = detect(s, ffmpeg_rgb(args.ffmpeg, sub_png, 512))
        seg = next(
            (
                x
                for x in segments
                if x["cameraId"] == g["cameraId"] and x["startMs"] <= g["tsMs"] < x["endMs"] - 200
            ),
            None,
        )
        if seg:
            path = os.path.join(args.soak, "recordings", seg["path"])
            seek = (g["tsMs"] - seg["startMs"]) / 1000
            main_png = os.path.join(args.out, "main", g["file"])
            subprocess.run(
                [args.ffmpeg, "-hide_banner", "-loglevel", "error", "-ss", f"{seek:.3f}", "-i", path,
                 "-frames:v", "1", "-y", main_png],
                check=True,
            )
            with Image.open(main_png) as im:
                mw, mh = im.size
            row["main_n"] = detect(n, ffmpeg_rgb(args.ffmpeg, main_png, 384))
            row["main_tiles_n"] = run_tiles(args.ffmpeg, n, 384, main_png, mw, mh)
            row["main_tiles_s"] = run_tiles(args.ffmpeg, s, 512, main_png, mw, mh)
            canvas_png = to_canvas(args.ffmpeg, main_png, os.path.join(args.out, "canvas", g["file"]))
            row["canvas_tiles_n"] = run_canvas_tiles(args.ffmpeg, n, 384, canvas_png)
            # A crop follows a small dog track (h < 0.22); the tile pass's dogs stand in for tracks.
            targets = [d["box"] for d in row["canvas_tiles_n"] if d["cls"] == "dog" and d["box"][3] - d["box"][1] < 0.22]
            row["crop_n"] = run_crops(args.ffmpeg, n, 384, canvas_png, targets)
        results.append(row)
        if i % 20 == 0:
            print(f"{i + 1}/{len(grabs)}", file=sys.stderr)

        variants = [k for k in VARIANTS if k in row]
        marks = [(k, d) for k in variants for d in row[k] if d["score"] >= args.mark]
        if marks:
            src = os.path.join(args.out, "main", g["file"]) if seg else sub_png
            with Image.open(src) as im:
                im = im.convert("RGB")
                im.thumbnail((1440, 810))
                draw = ImageDraw.Draw(im)
                colours = {"sub_n": "red", "sub_s": "orange", "main_n": "yellow",
                           "main_tiles_n": "cyan", "main_tiles_s": "magenta",
                           "canvas_tiles_n": "lime", "crop_n": "white"}
                for k, d in marks:
                    b = d["box"]
                    xy = [b[0] * im.width, b[1] * im.height, b[2] * im.width, b[3] * im.height]
                    draw.rectangle(xy, outline=colours[k], width=2)
                    draw.text((xy[0] + 2, xy[1] + 2), f"{k} {d['cls']} {d['score']:.2f}", fill=colours[k])
                im.save(os.path.join(args.out, "marked", g["file"].replace(".png", ".jpg")), quality=80)

    json.dump(results, open(os.path.join(args.out, "offline.json"), "w"))

    # Contact sheets of the periodic sub frames, 4x3 per sheet, per camera.
    for cam in sorted({r["cameraId"] for r in results}):
        rows = [r for r in results if r["cameraId"] == cam and r["why"] == "periodic"]
        for sheet in range(0, len(rows), 12):
            chunk = rows[sheet:sheet + 12]
            canvas = Image.new("RGB", (4 * 640, 3 * 360))
            for j, r in enumerate(chunk):
                with Image.open(os.path.join(args.soak, "frames", r["file"])) as im:
                    canvas.paste(im.convert("RGB").resize((640, 360)), ((j % 4) * 640, (j // 4) * 360))
                ImageDraw.Draw(canvas).text(((j % 4) * 640 + 4, (j // 4) * 360 + 4), str(r["tsMs"]), fill="white")
            canvas.save(os.path.join(args.out, "sheets", f"{cam}-{sheet // 12:02d}.jpg"), quality=70)

    # Summary.
    summary = {}
    for cam in sorted({r["cameraId"] for r in results}):
        rows = [r for r in results if r["cameraId"] == cam]
        per = {"frames": len(rows)}
        for k in VARIANTS:
            have = [r for r in rows if k in r]
            per[k] = {}
            for cls in ("dog", "cat", "person", "bird"):
                best = [max([d["score"] for d in r[k] if d["cls"] == cls], default=0.0) for r in have]
                per[k][cls] = {
                    ">=0.25": sum(b >= 0.25 for b in best),
                    ">=0.5": sum(b >= 0.5 for b in best),
                    ">=0.7": sum(b >= 0.7 for b in best),
                    "max": round(max(best, default=0.0), 3),
                }
        summary[cam] = per
    json.dump(summary, open(os.path.join(args.out, "summary.json"), "w"), indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main()

---
name: vision/tiling-merge-and-resize
kind: decision
status: superseded
tags: [phase2b, tiling, small-dog]
related: [file:crates/dd-vision/src/tiling.rs, file:crates/dd-vision/src/fake.rs, file:crates/dd-vision/tests/tiling.rs]
created: 2026-12-04T04:39:38.674Z
updated: 2026-12-04T05:15:30.661Z
---

Phase 2b tiling module crates/dd-vision/src/tiling.rs (swarm run 20261204-f70dd2 task #86, 2026-12-04). It is pure and works on the 1280x720 main canvas (MAIN_CANVAS).

Tiles:
- TileGrid uses the same formula as tiles() in apps/server/test/real/offline-detect.py: Python round with ties to even, then rounded down to an even number.
- The main grid is 704x396 tiles at x {0, 576}, y {0, 324}, row-major.

merge_tiles order. This deliberately departs from the p2b-design order (flag, NMS, join, drop):
1. Map every box to the full frame. Flag a box edge as cut when it is within 1% of an interior tile edge (tile-normalised).
2. SEAM JOIN BEFORE NMS. Two same-class boxes cut on the facing edges of neighbouring tiles, with >=50% overlap along the seam, become one union box with the max score. Repeat, which also handles the 4-way join at the centre. Reason: an object cut on both sides of the seam has halves with IoU up to about 0.6, so running NMS first would drop one half.
3. Class-agnostic NMS at IoU 0.5, uncut boxes first, then by score. Added fragment rule: a cut box with >=60% of its area inside a kept box of the same class is dropped. This catches a piece of an object the neighbouring tile saw whole, where the IoU is below 0.5. It also drops the pieces of large objects before step 4.
4. Drop boxes with h > 0.45.

CropPlanner:
- Builds a square of clamp(3*max side px, 192, 720) around each target, shifted inside the frame.
- Merges two crops when the square around both is <=1.5x the larger one; keeps at most 2.
- map_detections drops boxes within 2% (crop-normalised) of a crop edge that is not the frame edge.

Resampler (crop + resize to 384):
- Behaves like ffmpeg flags=bilinear: pixel-centre aligned triangle filter, widened by the scale when shrinking (anti-aliased).
- Taps past the edge are folded onto the edge pixel, as swscale does.
- Separable f32, with weights cached per size.
- Release timing on the dev M4 Pro: about 3.4 ms per 4-tile pass, 0.5 ms per 192 px crop, 1.6 ms per 720 px crop.

FakeDetector::color_blob(rgb, class, score, min_px_h):
- Returns one box per 4-connected blob of that colour (per-channel tolerance 48 by default; change it with with_color_tolerance), only if the blob is >= min_px_h rows tall in the detector input.
- This emulates the RF-DETR N size cliff, for model-free end-to-end tile and crop tests.

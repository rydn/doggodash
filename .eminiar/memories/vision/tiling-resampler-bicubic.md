---
name: vision/tiling-resampler-bicubic
kind: decision
supersedes: vision/tiling-merge-and-resize
tags: []
related: [file:crates/dd-vision/src/tiling.rs, file:crates/dd-vision/tests/tiling.rs, file:apps/server/test/real/offline-detect.py, file:apps/server/test/real/results-phase2b.md]
created: 2026-12-04T05:15:30.657Z
updated: 2026-12-04T05:15:30.657Z
---

The tiling.rs Resampler (canvas -> 384 for tiles and crops, crates/dd-vision/src/tiling.rs) is bicubic since swarm run 20261204-f70dd2 task #96 (2026-12-04). It uses ffmpeg/libswscale's default bicubic: the Mitchell-Netravali cubic with B=0, C=0.6 (Keys a=-0.6), pixel centres aligned, widened by the scale when shrinking, edge taps folded onto the edge pixel. A Python port of the weights matches `ffmpeg crop,scale=384:384:flags=bicubic` within +-1. The Python mirror (offline-detect.py CANVAS_FLAGS="bicubic") uses flags=bicubic only for the canvas_tiles_n/crop_n canvas -> 384 step; main -> canvas (dd-ingest) and the other variants stay bilinear. Why: the two-step bilinear path (main -> 1280x720 -> 704x396 -> 384) lost about 0.09-0.11 score at the 12% cliff vs P16's one-step native tiles; bicubic recovers it (fake-lawn sweep at 12%: 13/18 vs native 13/18 at 2560x1440, 15/18 vs 17/18 at 2304x1296; it was 9 and 11). Release timing on the M4 Pro: 4.0 ms per 4-tile pass (was 3.4 ms bilinear), 0.4 ms per 192 px crop, 1.6 ms per 720 px crop; the vertical pass accumulates whole rows, with no per-frame allocation once warm. Tests: tests/tiling.rs bicubic_resize_matches_a_reference_within_one, bicubic_keeps_a_sharp_edge_sharper_than_bilinear. Merge/grid/crop details of vision/tiling-merge-and-resize still hold.

# Phase 2b results: small-dog detection

Phase 2b adds a main-stream pass to dd-daemon: 2x2 tiles of a 1280x720 canvas at about 1 fps, then
a square crop that follows a small dog track at about 5 fps. The design is in the
`vision/phase2b-small-dog-design` memory, and the P16 sweep that motivated it is in
[results-phase2.md](results-phase2.md).

## Offline check of canvas tiles and crops (T8, 2026-12-04)

Fake-lawn frames only. No recordings were read, no camera was contacted, and nothing left the
machine. The detector was RF-DETR N (`models/rfdetr-n.onnx`), onnxruntime CPU EP, run from the
export-rfdetr venv with `python -I -B`.

### Method

`synthetic-dog.py --fake-lawn` builds the test frames:
1. It generates 6 lawn backgrounds with ffmpeg lavfi at the main size: the fake camera's plain
   `GARDEN_COLOUR` lawn, the same with two strengths of grain, and 3 "gardens" with grain, a hedge,
   a soil border and a patio corner.
2. It pastes the public-domain dog photo (`.dev-data/fixtures/dog.jpg`, sha256 checked) on each
   background at 8, 10, 12, 16 and 20 % of frame height. It uses the 3 P16 lawn positions plus the
   frame centre, which is the cross where all 4 tiles overlap and where the fake camera's dog-walk
   scene rests.
3. It writes the composite as one lossless yuv420p frame, like a camera stream. The sub frame is
   the same composite scaled to 640x360.

Each placement is scored with the best dog score that overlaps the pasted box (IoU > 0.3). A
placement counts as detected at >= 0.7, the confirm threshold.

| Variant | Path |
|---|---|
| sub_n | sub 640x360 -> 384, N: the daemon's phase 2 path |
| main_tiles_n | 2x2 tiles of the **native** main frame -> 384, merged by IoU dedupe: the P16 measurement |
| canvas_tiles_n | the Phase 2b daemon path. Main -> 1280x720 rgb24 canvas (`scale=1280:720:flags=bilinear`, as in dd-ingest's main reader), then 2x2 tiles of 704x396 -> 384 (bilinear in the T8 tables, `flags=bicubic` after task #96, like the tiling.rs Resampler), merged by a Python port of tiling.rs `merge_tiles` (seam join, NMS, fragment rule, h <= 0.45) |
| crop_n | a port of tiling.rs `CropPlanner`: a square of 3x the dog's larger side (192-720 px) of the canvas -> 384, with boxes cut by an interior crop edge dropped. Centred on the dog's **true** box: what a track that follows the dog would ask for |
| crop_n_off | as crop_n, with the target box off by (+0.25 w, +0.15 h): a lagging track |

The ports were checked against the T2 Rust tests:
- the tile rects equal `TileGrid::main()`: (0,0), (576,0), (0,324), (576,324), each 704x396;
- an overlap duplicate gives 1 box;
- a vertical-seam cut gives the union;
- a 4-way cut at the centre gives 1 box;
- a box with h > 0.45 is dropped;
- the crop squares clamp to 192-720 and shift inside the frame.

### Results, main 2560x1440 (the "2K" main stream), bilinear tile step (T8, as first built)

Each cell shows the placements >= 0.7 out of 18 at the P16 positions, the median best score, and
the placements >= 0.7 out of 6 at the centre seam.

| Dog height | sub_n | main_tiles_n | canvas_tiles_n | crop_n | crop_n_off | crop side (canvas px) |
|---|---|---|---|---|---|---|
| 8 % | 1/18 (med 0.00) · seam 2/6 | 0/18 (0.00) · seam 0/6 | 0/18 (0.00) · seam 0/6 | 3/18 (0.67) · seam 2/6 | **18/18 (0.83)** · seam 6/6 | 219 |
| 10 % | 0/18 (0.00) · seam 4/6 | 2/18 (0.00) · seam 0/6 | 1/18 (0.00) · seam 0/6 | **15/18 (0.80)** · seam 6/6 | 18/18 (0.94) · seam 6/6 | 273 |
| 12 % | 0/18 (0.00) · seam 0/6 | 13/18 (0.84) · seam 6/6 | **9/18 (0.74)** · seam 6/6 | 18/18 (0.84) · seam 6/6 | 18/18 (0.93) · seam 6/6 | 329 |
| 16 % | 0/18 (0.00) · seam 0/6 | 18/18 (0.93) · seam 6/6 | 18/18 (0.93) · seam 6/6 | 18/18 (0.86) · seam 6/6 | 18/18 (0.94) · seam 6/6 | 437 |
| 20 % | 9/18 (0.69) · seam 0/6 | 18/18 (0.91) · seam 6/6 | 18/18 (0.91) · seam 6/6 | 18/18 (0.86) · seam 6/6 | 18/18 (0.94) · seam 6/6 | 548 |

Repeat at main 2304x1296 (a 3 MP main stream):

| Dog height | sub_n | main_tiles_n | canvas_tiles_n | crop_n | crop_n_off |
|---|---|---|---|---|---|
| 8 % | 2/18 (0.18) · seam 2/6 | 0/18 (0.00) · seam 0/6 | 0/18 (0.00) · seam 0/6 | 11/18 (0.71) · seam 6/6 | 18/18 (0.90) · seam 6/6 |
| 10 % | 0/18 (0.00) · seam 4/6 | 3/18 (0.00) · seam 0/6 | 1/18 (0.00) · seam 0/6 | 13/18 (0.77) · seam 4/6 | 18/18 (0.92) · seam 6/6 |
| 12 % | 0/18 (0.00) · seam 0/6 | 17/18 (0.86) · seam 6/6 | **11/18 (0.74)** · seam 6/6 | 15/18 (0.80) · seam 6/6 | 18/18 (0.92) · seam 6/6 |
| 16 % | 0/18 (0.00) · seam 0/6 | 18/18 (0.92) · seam 6/6 | 18/18 (0.93) · seam 6/6 | 18/18 (0.89) · seam 6/6 | 18/18 (0.93) · seam 6/6 |
| 20 % | 9/18 (0.71) · seam 0/6 | 18/18 (0.91) · seam 6/6 | 18/18 (0.91) · seam 6/6 | 18/18 (0.87) · seam 6/6 | 18/18 (0.92) · seam 6/6 |

### Expectations (bilinear tile step, T8)

| Expectation (p2b-design-tasks T8) | 2560x1440 | 2304x1296 |
|---|---|---|
| canvas_tiles_n within 1/18 of main_tiles_n at 12 % | **FAIL**: 9/18 vs 13/18 | **FAIL**: 11/18 vs 17/18 |
| canvas_tiles_n within 1/18 of main_tiles_n at 16 % | pass: 18/18 vs 18/18 | pass: 18/18 vs 18/18 |
| crop_n >= tiles at 8 % (all 24) | pass: 5 vs 0 (canvas and native) | pass: 17 vs 0 |
| crop_n >= tiles at 10 % (all 24) | pass: 21 vs 1 (canvas), 2 (native) | pass: 17 vs 1, 3 |
| crop_n >= tiles at 12 % (all 24) | pass: 24 vs 15 (canvas), 19 (native) | pass vs canvas (21 vs 17); **fail** vs native tiles (21 vs 23) |

The crop expectation holds against the daemon's own tiles (canvas_tiles_n) at every height and
both sizes. The canvas-tiles expectation fails at 12 %.

### Why canvas tiles lose at 12 %: the double bilinear resize

canvas_tiles_n and main_tiles_n use exactly the same tile geometry. The canvas tiles are the native
tiles at half scale. So the gap comes from either the merge or the resize. A paired diagnostic run
on the same frames separated the two (it used scratch scripts, not committed).

- **The merge is not the cause.** The tiling.rs merge port and the simple IoU dedupe gave identical
  numbers for both native and canvas tiles at 10, 12 and 16 %. The centre-seam placements, where
  the dog is cut into 2 or 4 pieces, are 6/6 for canvas tiles from 12 % up. The seam join works
  with real model output.
- **The resize is the cause.** The native path does one anti-aliased bilinear shrink (1408 -> 384).
  The daemon path does two: 2560 -> 1280, then 704 -> 384. The combined kernel is wider, so the
  input is softer. On a denser paired grid it cost a mean score of 0.09-0.11 at the cliff:
  - 3 backgrounds x 18 lawn positions = 54 placements per height;
  - 2x2 tiles, tiling.rs merge;
  - columns are placements >= 0.7 out of 54, the mean best score, and the paired mean difference
    from native.

  | Path (canvas step, tile step) | 10 % | 12 % |
  |---|---|---|
  | native tiles, bilinear (P16 method) | 19/54, 0.393 | 30/54, 0.543 |
  | canvas bilinear, tile bilinear (**daemon as built**) | 15/54, 0.286 (-0.108) | 22/54, 0.456 (-0.087) |
  | canvas `flags=area`, tile bilinear | 18/54, 0.356 (-0.037) | 26/54, 0.551 (+0.008) |
  | canvas bilinear, tile **bicubic** | **21/54, 0.420 (+0.026)** | **31/54, 0.573 (+0.030)** |

  A sharper tile step (bicubic in the canvas -> 384 Resampler) recovers all of the loss and a
  little more. Area scaling in the main reader recovers most of it.

### After the bicubic Resampler (task #96, 2026-12-04)

The tiling.rs Resampler now uses ffmpeg's bicubic: the Mitchell-Netravali cubic with libswscale's
defaults `B = 0`, `C = 0.6` (the Keys cubic with `a = -0.6`), pixel centres aligned, widened by
the scale when shrinking, edge taps folded onto the edge pixel. A Python port of its weights
matches `ffmpeg -vf crop=...,scale=384:384:flags=bicubic` within +-1 per channel (rounding;
mean |d| 0.03-0.04) for a 704x396 tile, a 192 px crop and a 720 px crop of a synthetic frame. So
the Python mirror (`offline-detect.py` `CANVAS_FLAGS = "bicubic"`) runs the canvas -> 384 step of
canvas_tiles_n and crop_n through ffmpeg with `flags=bicubic`. The other variants, and the main ->
canvas step, stay bilinear like dd-ingest.

Release timing on the dev M4 Pro (1280x720 canvas -> 384): 4.0 ms per 4-tile pass (bilinear was
3.4 ms), 0.4 ms per 192 px crop, 1.6 ms per 720 px crop. The vertical pass now accumulates whole
rows, which pays for the wider kernel. It still allocates nothing per frame once warm.

Same sweep, same frames, `synthetic-dog.py --fake-lawn`, bicubic tile and crop step:

| Dog height | main | sub_n | main_tiles_n | canvas_tiles_n | crop_n | crop_n_off |
|---|---|---|---|---|---|---|
| 8 % | 2560x1440 | 1/18 (0.00) · seam 2/6 | 0/18 (0.00) · seam 0/6 | 0/18 (0.00) · seam 0/6 | 15/18 (0.75) · seam 5/6 | 18/18 (0.87) · seam 6/6 |
| 10 % | 2560x1440 | 0/18 (0.00) · seam 4/6 | 2/18 (0.00) · seam 0/6 | 2/18 (0.00) · seam 1/6 | 18/18 (0.85) · seam 6/6 | 18/18 (0.94) · seam 6/6 |
| 12 % | 2560x1440 | 0/18 (0.00) · seam 0/6 | 13/18 (0.84) · seam 6/6 | **13/18 (0.78)** · seam 6/6 | 18/18 (0.87) · seam 6/6 | 18/18 (0.93) · seam 6/6 |
| 16 % | 2560x1440 | 0/18 (0.00) · seam 0/6 | 18/18 (0.93) · seam 6/6 | 18/18 (0.93) · seam 6/6 | 18/18 (0.88) · seam 6/6 | 18/18 (0.94) · seam 6/6 |
| 20 % | 2560x1440 | 9/18 (0.69) · seam 0/6 | 18/18 (0.91) · seam 6/6 | 18/18 (0.91) · seam 6/6 | 18/18 (0.88) · seam 6/6 | 18/18 (0.94) · seam 6/6 |
| 8 % | 2304x1296 | 2/18 (0.18) · seam 2/6 | 0/18 (0.00) · seam 0/6 | 0/18 (0.00) · seam 0/6 | 16/18 (0.77) · seam 6/6 | 18/18 (0.92) · seam 6/6 |
| 10 % | 2304x1296 | 0/18 (0.00) · seam 4/6 | 3/18 (0.00) · seam 0/6 | 3/18 (0.00) · seam 1/6 | 18/18 (0.82) · seam 6/6 | 18/18 (0.93) · seam 6/6 |
| 12 % | 2304x1296 | 0/18 (0.00) · seam 0/6 | 17/18 (0.86) · seam 6/6 | **15/18 (0.81)** · seam 6/6 | 18/18 (0.83) · seam 6/6 | 18/18 (0.93) · seam 6/6 |
| 16 % | 2304x1296 | 0/18 (0.00) · seam 0/6 | 18/18 (0.92) · seam 6/6 | 18/18 (0.93) · seam 6/6 | 18/18 (0.90) · seam 6/6 | 18/18 (0.93) · seam 6/6 |
| 20 % | 2304x1296 | 9/18 (0.71) · seam 0/6 | 18/18 (0.91) · seam 6/6 | 18/18 (0.92) · seam 6/6 | 18/18 (0.89) · seam 6/6 | 18/18 (0.92) · seam 6/6 |

| Expectation (p2b-design-tasks T8) | 2560x1440 | 2304x1296 |
|---|---|---|
| canvas_tiles_n within 1/18 of main_tiles_n at 12 % | pass: 13/18 vs 13/18 (was 9/18) | **FAIL**: 15/18 vs 17/18 (was 11/18) |
| canvas_tiles_n within 1/18 of main_tiles_n at 16 % | pass: 18/18 vs 18/18 | pass: 18/18 vs 18/18 |
| crop_n >= tiles at 8 % (all 24) | pass: 20 vs 0 (canvas and native) | pass: 22 vs 0 |
| crop_n >= tiles at 10 % (all 24) | pass: 24 vs 3 (canvas), 2 (native) | pass: 24 vs 4, 3 |
| crop_n >= tiles at 12 % (all 24) | pass: 24 vs 19 (canvas), 19 (native) | pass: 24 vs 21 (canvas), 23 (native) |

- Canvas tiles now equal native tiles at 2560x1440 and are 2 placements short at 2304x1296 (one
  past the 1/18 bar), up from 4 and 6 short. The 12 % row is on the cliff, where 3 positions x 6
  lawns move by a few placements on sub-patch noise (see Crops below). The 54-placement paired
  grid in the T8 diagnostic gave a bicubic tile step 31/54 against 30/54 native at 12 %. That is the firmer number: the bicubic step recovers the loss.
- Crops also gain from the sharper step: centred crops at 8 % went from 3/18 to 15/18 (2560) and
  11/18 to 16/18 (2304), and every crop expectation passes at both sizes, including against
  native tiles at 12 % at 2304x1296, which failed before.

### Crops

- A crop centred on the dog lifts the detection limit from about 12 % (tiles) to about 8-10 %.
  At these heights the tiles see nothing: at 10 %, 21/24 for crops against 1/24 for canvas tiles.
  The 3x square puts the dog at about 100 px tall in the 384 input at every height. The 192 px
  minimum only applies to dogs under about 5 %.
- The score depends strongly on where the dog sits inside the 384 input, and not smoothly:
  - crop_n_off (target off by a quarter box) scored 18/18 at 8 % against 3/18 when centred;
  - a 5x5 sweep of target offsets (+-0.4 box) gave 0.00 to 0.94 at 8 % (169/225 cells >= 0.7) and
    0.56 to 0.96 at 12 % (200/225);
  - shifting one crop by 3 canvas px (about 5 input px) moved the score by up to 0.4, with no
    clear period.

  The centred placement (dy 0) was the weakest row at both heights. So the crop_n vs crop_n_off gap
  is position noise, not a better target. A per-frame score near the cliff is a lottery. Crops at
  5 fps around a moving or jittering Kalman box see many alignments, which helps a track confirm.
- The same noise is why counts over only 3 positions (18 placements, mostly similar lawns) move by
  several placements between the two main sizes. Read the 1/18 comparisons with that in mind. The
  54-placement paired table above is the firmer number for tiles.

### Conclusions and proposals

1. **Done in task #96: the Resampler is bicubic now** (see "After the bicubic Resampler" above;
   12 %: 13/18 vs native 13/18 at 2560x1440, 15/18 vs 17/18 at 2304x1296). The T8 finding was:
   **tiles as first built lost about a quarter of the 12 % detections that P16's tiles got** (22 vs 30
   of 54 on the dense grid; 9 vs 13 and 11 vs 17 of 18 in the sweep). The loss comes from the
   two-step bilinear resize, not the merge. Proposal: make the tiling.rs Resampler sharper for the
   canvas -> 384 step (a bicubic or Catmull-Rom kernel, still anti-aliased when shrinking). This
   fully recovered the loss offline, and it is one local change that does not touch dd-ingest's
   argv tests. The alternative is `scale=1280:720:flags=area` in the main reader, which recovers
   most of it. After either change, re-check this sweep and the T2 resize test (bilinear gradient
   within +-1).
2. **Crops work.** A track-guided crop confirms 8-12 % dogs that no tile pass sees, so the tile
   pass mainly has to start the track (>= about 12 %). After that, the crop can follow the dog to
   about 8 %. Because the score jumps with sub-patch position, the tracker should not drop a crop
   track on one or two missed crop frames.
3. Expect real backgrounds and real dogs to score lower. These lawns are plain and the photo
   carries its own background. P16 on real garden frames gave native tiles 17/18 at 12 %; this
   sweep gave 13/18 and 17/18.

### Reproduce

```
tools/export-rfdetr/.venv/bin/python -I -B apps/server/test/real/synthetic-dog.py \
    --fake-lawn --out <empty scratch dir>                         # main 2560x1440, about 3 min
tools/export-rfdetr/.venv/bin/python -I -B apps/server/test/real/synthetic-dog.py \
    --fake-lawn --main-size 2304x1296 --out <empty scratch dir>
```

Both print one PASS/FAIL line per expectation and write `synthetic.json` and `summary.json` into
the out dir. `offline-detect.py` gained `canvas_tiles_n` and `crop_n` for a kept soak dir too, with
crops around the canvas tiles' small dogs. It was not run on real recordings in this task.

## Performance on fake cameras (T9, 2026-12-04)

Fake cameras only: no camera was contacted, no recording of the real cameras was read, and nothing
left the machine. Host: the dev Apple M4 Pro (12 cores, 24 GB, macOS 26), ffmpeg 8.0.1, go2rtc
1.10.0. Not the Mac mini.

### Setup

- `apps/server/test/real/fake-perf.ts` (header says how to run it). It starts two fake-camera
  instances in their own processes, so the Node figure below is the server alone:
  - fake-1 shows the `dog-walk-small` scene (a 12 % dog that rests at the frame centre);
  - fake-2 shows the `dog-walk` scene (a 35 % dog);
  - both are full size like the C530WS: 2880x1620 main at 1.5 Mbit/s and 640x360 sub, 20 fps,
    with at most 2 RTSP sessions per camera.
- Then it boots the whole server with production timings (the main gate holds 30 s):
  - the release `dd-daemon` built from the tree with #96, #97 and #98 (sha256 `e77a78951232...`),
    RF-DETR N;
  - `execution_provider: auto`, cold-compiled into the temp data dir;
  - `tile_fps: 1`, `crop_fps: 5`, `main_hwaccel: videotoolbox`, `main_on_cpu: false`;
  - idle 5 / active 10 fps, 60 s segments.
- After CoreML, both recorders on main and both main passes `analysing`, it waits 60 s, then
  measures 10 min with tiles on ("tiles"). Then come 3 min with `tileFps 0` on both cameras
  ("tiles off", the phase 2 load), then the decode bench.
- CPU is cputime deltas every 5 s, as in the phase 2 soak. The VideoToolbox decode runs in a
  `VTDecoderXPCService` process per decoding client, so those processes are counted with the
  stack.
- The fake cameras themselves cost 71-94 % of a core on the same machine (two 2880x1620 x264
  encoders and the RTSP proxy). They are not counted below.

Runs:
- **B** (the headline numbers): a clean 10 min window.
- **A** (in brackets): the same run, but fake-2's recorder had a watchdog restart 8.5 min into
  the window, which closed fake-2's main gate for 40 s (see Findings). Excluding the last
  1.7 min changes no figure by more than 1 point.
- **C**: a scratch build with two extra log lines, for the latency of design risk 8
  (4 min tiles on, 2 min off). It is not used for the CPU figures.

Start-up (B): every camera was `analysing` 3.8 s after boot. The CoreML cold compile took
40.3 s. Meanwhile both main passes sat in `gated`, then `cpu_ep`. They started at once on the
CoreML swap and were `analysing` at 50.4 s.

### Per process

Shown: % of one core p50 (p95), and RSS MB p50. B, with A in brackets. The tiles window has 120
samples, tiles off has 36.

| Process group | tiles on, CPU | tiles on, RSS | tiles off, CPU | tiles off, RSS | phase 2 real soak |
|---|---|---|---|---|---|
| dd-daemon | 30.2 (34.0) [27.6] | 595 [573] | 21.0 (25.8) [18.6] | 595 | 18.6 (20.0), 518-537 |
| daemon sub ffmpeg (2) | 2.4 [2.2] | 98 | 3.0 [2.6] | 98 | 5.4 (6.0), 119 |
| daemon main ffmpeg (2, VideoToolbox) | 9.4 (10.2) [9.6] | 547 [534] | - | - | - |
| VTDecoderXPCService (2) | 2.0 [2.0] | 40 [53] | - | - | - |
| go2rtc | 1.0 | 28 | 1.2 | 28 | 2.8 (3.2), 32 |
| recorder ffmpeg (2) | 2.0 | 66 | 2.4 | 67 | 2.2 (2.4), 86 |
| Node server | 0.4 (1.0) | 151 | 0.4 | 153 | 0.5 (1.0), 191 |
| **Whole stack** | **47.4 (51.8) [44.4 (49.8)]** | **1525 [1508]** | **28.0 (32.2) [24.4]** | **941 [927]** | **29.4 (32.0), 961** |

- With tiles off, the stack is back at the phase 2 level: 28.0 % and 941 MB here against 29.4 %
  and 961 MB on the real cameras. The fake's flat lawn decodes cheaper (sub ffmpeg 2.4-3.0 %
  against 5.4 % real), but the daemon here infers 16 frames/s against 9.8 (fake-2's big dog keeps
  its sub at 10 fps).
- The main pass adds about 19 points of one core: daemon +9.2, main ffmpegs +9.4, VT services
  +2.0. It adds about 585 MB RSS, almost all in the two main ffmpegs (about 270 MB each).

### Daemon health (B, per camera, 60 reports at 10 s)

| | fake-1 (12 % dog) | fake-2 (35 % dog) |
|---|---|---|
| sub frames inferred/s | 5.00 (a small track does not raise the sub rate while main runs) | 9.61 (active rate) |
| tile passes/s | 0.99 | 1.00 |
| crops/s | 3.33 mean, 5.2 max (5.1-5.2 while the dog is in view) | 0.01 |
| main inferences/s | 7.28 | 4.01 |
| all inferences/s | 12.28 (max 14.7) | 13.62 (max 14.7) |
| sub inference ms, p50 / p95 (median of reports) | 18.6 / 21.7 | 19.1 / 33.2 |
| tile passes skipped by the governor | 0 | 0 |
| sub frames dropped in the mailbox | 0 | 0 [A: 799, 1.33/s; C: 0.62/s] |
| staleFrames / staticMasked | 0 / 0 | 0 / 0 |
| dog tracks in 10 min (hits sub / tile / crop) | 14 (1978 / 401 / 1906) | 14 (3334 / 365 / 0) |

- Together that is **25.9 inferences/s** [A 24.4]; with tiles off, 16.0. Both cameras had a dog in
  view for 34 of every 44 s, so this is busier than the design's "idle" case.
- CoreML ran faster than in the phase 2 soak (p50 about 19 ms against a bimodal 20/35 ms). The
  continuous load seems to keep the GPU clocked up.
- Each camera made one dog track per 44 s cycle (600/44 = 13.6).
- With tiles off, fake-1's 12 % dog became 4 "cat" tracks from the sub alone (#98's finding: this
  fake photo on a flat lawn is not invisible to the sub; it is misclassed).
- The governor never skipped a tile pass. On these numbers the pipeline thread is busy about
  0.5 s per second (25.9 inferences x about 19 ms, plus about 4 ms of resize per tile pass).

### Main stream decode, with and without VideoToolbox

In the stack, each camera's main reader costs 4.7 % (ffmpeg) + 1.0 % (VT service) = **5.7 % of a
core**, with 274 MB + 20-27 MB RSS.

Standalone bench (A; B's bench overlapped a daemon main-reader restart): the daemon's main command
on fake-1's main stream through the server go2rtc's loopback (a go2rtc consumer, no camera
session), 60 s per variant, about 5.0 frames/s out of each:

| Variant | ffmpeg CPU % | VT service CPU % | ffmpeg RSS MB | VT RSS MB |
|---|---|---|---|---|
| software decode (`hwaccel: none`) | 5.8 | - | 239 | - |
| `-hwaccel videotoolbox` (as built) | 3.8 | 0.8 | 264 | 30 |
| + `-hwaccel_output_format videotoolbox_vld`, `fps=5,scale_vt=w=1280:h=720,hwdownload,format=nv12,format=rgb24` | 2.3 | 0.8 | 158 | 28 |

The fake lawn is flat and cheap to decode, so the same bench was repeated on a busy synthetic
file: `testsrc2` plus temporal noise, 2880x1620, 20 fps, H.264 Main with CABAC, keyframe every
2.5 s, 1.47 Mbit/s (the cameras' bitrate). It was played at real time (`-re`), 60 s per variant:

| Variant | ffmpeg CPU % | VT service CPU % | ffmpeg RSS MB | VT RSS MB |
|---|---|---|---|---|
| software decode | 20.1 | - | 238 | - |
| `-hwaccel videotoolbox` (as built) | 10.5 | 2.3 | 261 | 19 |
| VT + `scale_vt` + `hwdownload` (5 fps, 1280x720) | 7.9 | 2.3 | 154 | 19 |

- VideoToolbox about halves the decode cost on busy content: 12.8 % against 20.1 %. On the flat
  fake it saves only 1-2 points.
- Most of what is left is the per-frame download and the CPU scale of every decoded 2880x1620
  frame. `scale_vt` scales on the GPU and downloads 5 small frames/s. It saves another 2.6 points
  and about 105 MB RSS per camera.
- Every main reader start logs `vt decoder cb: output image buffer is null`, `hardware
  accelerator failed to decode picture` and `Error submitting packet to decoder` (5-20 lines,
  rate limited by the daemon). The reader joins in the middle of a GOP, and VT cannot decode P
  frames before the first keyframe. This is harmless log noise.

### Design risk 8: sub frame latency while a tile pass runs (C)

Build C logged two lines (target `perf`, info) in `crates/dd-daemon/src/pipeline.rs`. The patch
was applied to a scratch copy only, never to the tree:
- in `infer_sub`, after the frame is taken: the camera, `frame.ts_ms` and `now_ms()`;
- around `main_passes` in `infer_main`: the camera, the frame ts, and the start and end times.

`fake-perf.ts` parses them when they are present.

Main pass length on CoreML:
- fake-2, a pure tile pass (4 inferences + merge): p50 **73 ms**, p95 81, max 86 (240 passes);
- fake-1, a tile pass plus its crops on the same frame: p50 89, p95 96, max 101;
- crop-only frames: p50 17 ms, p95 20.

Sub frame wait, from the frame's timestamp to the moment the pipeline took it, in ms:

| Sub frames | n | p50 | p95 | max |
|---|---|---|---|---|
| fake-2, no main pass meanwhile | 1503 | 61 | 100 | 106 |
| fake-2, a tile pass ran meanwhile | 288 (14 %) | 87 | 106 | 166 |
| fake-1, no main pass meanwhile | 928 | 70 | 100 | 113 |
| fake-1, a tile pass ran meanwhile | 237 (20 %) | 87 | 106 | 192 |
| tiles off, fake-1 / fake-2 | 1145 / 1124 | 44 / 39 | 98 / 98 | 110 / 106 |

- The frame timestamp is the FrameClock's earliest-arrival anchor, so the wait includes pipe
  jitter and any wait for the thread. Compare rows within one run.
- A frame that waited behind a tile pass was taken **about 17-26 ms later at the median and up to
  60-80 ms later at worst**. The design estimated 100-150 ms.
- The wait cannot grow much past one frame interval, because a newer frame replaces the waiting
  one in the mailbox. The rest of the cost shows up as dropped sub frames on the 10 fps camera:
  0/s in B, 0.62/s in C and 1.33/s in A (13 % of fake-2's frames), against 0-0.34/s with tiles
  off. It depends on how the sub and main frame arrivals happen to line up in a run.
- fake-1's 5 fps sub has 200 ms between frames and dropped nothing.

### Sessions, aspect, shutdown

- **Camera sessions**: at most 2 per fake camera in every phase (recorder main + daemon sub).
  `<cam>_main` on the server go2rtc had 2 consumers (the recorder and the daemon's main reader),
  and 3 during the bench. The main reader added no camera session, at full size, with 2 cameras,
  over 10 min.
- **Main/sub aspect** (risk 2), from the fake streams:
  - the recorded fake main segment is h264 2880x1620, SAR 1:1, DAR 16:9;
  - the sub through the go2rtc loopback is h264 640x360, SAR 1:1, DAR 16:9;
  - the daemon's canvas is 1280x720, also 16:9.

  The real cameras' committed phase 0 probe (results.md, docs/implementation_plan.md) has the
  same 2880x1620 and 640x360, so the same aspect holds as far as stream metadata goes. Whether
  the two streams have the same field of view needs a frame from each, which this task did not
  take.
- **Shutdown**: no `pipeline did not stop in time` in any of the 4 runs (a smoke run, A, B, C).
  `pipeline stopped` was logged once per run, and the whole stack stopped in 0.09-0.16 s.

### Against the design budget (p2b-design-2 section 5)

| Budget item | Design | Measured (fake, B) |
|---|---|---|
| inferences/s, 2 cameras, tile_fps 1 | 18 idle, 23 with one small dog | 25.9 (both cameras had a dog 77 % of the time; tiles off 16.0) |
| dd-daemon CPU | about 32 % of a core | 30.2 % p50, 34.0 % p95 |
| cost per 10 inferences/s | 17.7 % (phase 2 soak) | 11.7 % on average; 9.3 % at the margin (tiles on minus off) |
| main VT decode per camera | 3-6 % | 5.7 % (fake); 12.8 % on busy synthetic content at the cameras' bitrate |
| tile resize | about 2 ms per pass | 4.0 ms (T8 timing, bicubic) |
| added RSS | about 150 MB | **about 585 MB** (2 main ffmpegs at about 270 MB, 2 VT services, canvas frames) |
| whole stack | 45-55 % of a core, about 1.1 GB | 47.4 % p50 (51.8 % p95), **1.53 GB** |
| pipeline thread busy | about 0.9 s per s (26/s x 35 ms) | about 0.5 s per s (25.9/s x 19 ms); 0 governor skips |
| risk 8, latency added to the other camera | 100-150 ms | a tile pass is 73 ms (max 86): +17-26 ms median, up to +80 ms; 0-1.33 sub frames/s dropped |

CPU fits the budget. RSS is about 0.4 GB over it, all in the main readers' ffmpegs.

### Findings

1. **Recorder watchdog stall (coder task #108).** Twice in about 35 min of 2-camera runs, a
   recorder's file stopped growing for 12 s and the watchdog restarted ffmpeg:
   - A, fake-2 at 612 s, with no other event;
   - B, fake-1 during the bench, about 4 s after a third consumer joined its main stream.

   Each time:
   - the daemon's main reader of the same camera kept receiving 5 frames/s, so go2rtc was
     delivering;
   - the stalled segment holds continuous video and audio up to the restart, so ffmpeg had the
     media and did not write it out.

   The restart closed that camera's main gate for about 40 s (the 30 s hysteresis, as designed),
   so A's tiles window lost 40 s of tiles on fake-2.

   **Resolved by #108: not the main reader. The cause was ffmpeg output buffering.** The segment
   muxer's file is written through a 256 KiB AVIO buffer, so the file grew in exact 256 KiB steps
   (sizes 28 + n x 262144), not once per fMP4 fragment. Once a quiet scene dropped to about
   20 KB/s (fake-2 after the dog left; fake-1's flat lawn), a step took more than 12 s. The
   media stayed in ffmpeg's buffer and was flushed when the process was killed, which is why the
   stalled files were complete. Fix: `flush_packets=1` in `-segment_format_options`
   (`SEGMENT_FORMAT_OPTIONS` in `apps/server/src/recorder/args.ts`). A top-level
   `-flush_packets 1` does not reach the segment's inner mp4 muxer. Now each fragment is written
   when its keyframe arrives, so the file grows about every 2.5 s.

   Checks (fake cameras only). A harness ran the fakes, go2rtc and two recorders per camera with
   the recorder's exact arguments on the same go2rtc stream: the old args and the fixed ones. A
   watcher sampled file growth every 250 ms:

   | Run | Main reader | Old args: gaps over 12 s, max gap | Fixed args: max gap |
   |---|---|---|---|
   | 32 min | fake-1 on, fake-2 off | fake-1 6 (12.6 s); fake-2 0 (10.3 s) | 2.6 s (both) |
   | 13 min | off on both | fake-1 2 (12.4 s); fake-2 0 (10.1 s) | 2.6 s (both) |

   Both versions wrote byte-identical segments. A 30 min `fake-perf.ts` repeat with the fix
   (35.7 min stack uptime: 30 min tiles, 2 min off, then the bench with a third consumer) had 0
   `recording stalled` and 0 recorder restarts. Regression test:
   `apps/server/test/recorder/flush.test.ts`. It uses real ffmpeg and fails without the option.
2. **RSS over budget.** Each main reader's ffmpeg holds about 270 MB, decoding 2880x1620 with
   VT output downloaded per frame. Proposal: `-hwaccel_output_format videotoolbox_vld` with
   `scale_vt` + `hwdownload` (the third bench row). It cuts about 105 MB and 1.5-2.6 points per
   camera, and it is the variant the design asked T9 to measure. It changes dd-ingest's main argv
   and its test, so it is left to the coordinator.
3. **Risk 8 is smaller than designed** (+17-26 ms median, max about +80 ms). The visible cost is
   dropped sub frames on a camera at the 10 fps active rate: 0-13 % depending on the run. The
   governor never had to act at tile_fps 1 with CoreML.
4. **Fake content caveat.** The fake lawn is flat. Real garden texture costs the sub decoders
   more (phase 2: 5.4 % against 2.4 % here) and, by the busy synthetic bench, the main readers
   about 12.8 % per camera instead of 5.7 %. On real content, expect the whole stack at about
   65 % of a core with VideoToolbox as built, or about 60 % with `scale_vt`. That is an estimate
   (47.4 + 3 for the sub decoders + 2 x 7.1 for the main readers), not a measurement. Re-measure on
   the Mac mini.
5. At every server start, the tracks open in the first seconds (both cameras) ended with reason
   `ptz_move` about 6 s after `analysing`, with no PTZ command. This looks like the PTZ area's
   startup pose reaching the daemon as a new pose epoch. It was seen in every run, is harmless for
   performance, and was not investigated further.

### Reproduce

```
FAKE_PERF_MINUTES=10 pnpm --filter @doggodash/server exec tsx test/real/fake-perf.ts
```

It prints a summary and keeps `perf.json` and `server.log` in a temp dir (the path is printed;
delete it afterwards). `FAKE_PERF_OFF_S`, `FAKE_PERF_BENCH_S` and `FAKE_PERF_WARMUP_S` shorten
the other phases. For the risk 8 table, point `DD_DAEMON_BIN` at a build with the two `perf` log
lines described above. The busy-content decode bench was a scratch shell script: encode the
clip with
`ffmpeg -f lavfi -i "testsrc2=size=2880x1620:rate=20,noise=alls=12:allf=t+u" -t 90 -c:v libx264
-preset veryfast -profile:v main -g 50 -bf 0 -b:v 1500k -maxrate 1500k -bufsize 3000k busy.mp4`,
then run each variant's command with `-re -i busy.mp4` for 60 s and read the cputime of ffmpeg
and of its new `VTDecoderXPCService`.

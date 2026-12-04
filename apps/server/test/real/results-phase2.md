# Real-camera results, phase 2 (P16: analytics soak)

Run on 2026-12-04 against garden-1 and garden-2 (Tapo C530WS), with the user's standing go-ahead,
alone (no other go2rtc/ffmpeg/ffprobe/dd-daemon process, no RTSP session on either camera before
the start). This file is scrubbed: no addresses, MACs, usernames or firmware builds.

Setup: the full server stack (`bootServer`, every real area) with go2rtc 1.10.0 on loopback
1984/8554 (WebRTC on loopback only), one ffmpeg recorder per camera (60 s segments), the release
`dd-daemon` (`cargo build --release -p dd-daemon`, ONNX Runtime static) with RF-DETR N
(`models/rfdetr-n.onnx`, sha256 checked by the daemon), `execution_provider: auto`, idle 5 fps /
active 10 fps, default detection settings (minScore 0.5, confirm threshold 0.7), a temp data dir
(so the first CoreML compile was cold) and a temp recordings dir, `config/cameras.local.yaml`
used in place. Host: Apple M4 Pro (12 cores), 24 GB, macOS 26, ffmpeg 8.0.1. This is the
development machine, not the Mac mini.

Scripts (all in this directory; see each header for how to run it):
- `analytics-soak.ts`: the soak. It polls the analytics status every second, samples CPU/RSS
  every 5 s and camera sessions every 15 s, grabs a sub-stream frame per camera every 20 s
  through go2rtc's loopback RTSP (no extra camera session), does one PTZ round trip and one
  dd-daemon restart, and writes `soak.json`.
- `offline-detect.py`: runs RF-DETR on every grabbed frame in five variants, writes
  contact sheets for checking by eye.
- `synthetic-dog.py`: a dog-size sweep on the real backgrounds (see "Key question").

Before the soak, the phase 1 suites (`RUN_INT=1`: stack.int, live.int, recorder.int: 3 files,
15 tests) and `test/integration/analytics.int.test.ts` (5 tests, real dd-daemon + model against
the fake dog-walk scene) all passed.

Soak: 40 min (05:07 to 05:47 local, dawn into daylight), both cameras analysed for the whole
run.

## Headline

- No dog, cat, person or bird came into view of either camera during the 40 minutes. I checked
  all 239 grabbed frames by eye in contact sheets: empty garden, so no real dog track could be
  scored. The daemon produced **0 tracks** and the offline review found **0 detections >= 0.25**
  on the daemon's input path (sub -> 384, N) in all 239 frames. That is **no false positives**,
  with nothing to detect.
- Dog size matters most (synthetic sweep below). On the daemon's path, a dog **under ~16-20 % of
  frame height scores nothing** (not even 0.25); from 20 % it scores 0.86-0.95. Cutting the
  **main stream into 2x2 tiles moves that limit down to ~12 %**. On these garden views a
  medium dog mid-lawn or by the far deck is roughly 8-15 % of frame height (the deck chairs are
  about 9-12 %, the garden statue 7 %), so as configured the daemon will **miss dogs in most of
  the garden** and only see them close to the camera.
- Bug filed (#76): after a cold CoreML compile with both cameras analysing, the daemon really
  switched to CoreML at 31.2 s, but its health (and the Health page) said
  `cpu / compiling` for the rest of that boot.
- Bug filed (#77): `rssBytes` in daemon health is the peak RSS, so the Health page showed 2.1 GB
  for a daemon whose steady RSS was 0.52 GB.

## Start-up and CoreML

| | cold (empty CoreML cache) | warm (SIGTERM half way, supervisor restart) |
|---|---|---|
| dd-daemon running (WS ready) | 0.53 s after boot | 2.27 s after the kill (1.7 s of that is supervisor backoff) |
| Both cameras `analysing` | 2.04 s | 3.78 s |
| CoreML session built (daemon log) | 31.1 s (`cache: cold`), warm-up 114 ms | 5.77 s (`cache: hit`), warm-up 119 ms |
| Switched to CoreML (daemon log) | 31.2 s | 5.9 s |
| Node / Health page shows CoreML | **never** (bug #76) | 12.1 s after the kill (the next 10 s health) |
| dd-daemon RSS peak (ps) | 2.04 GB during the compile, 0.72 GB right after, then 0.52 GB | 0.90 GB, then 0.68 GB, then 0.54 GB |
| dd-daemon CPU during the compile | ~225 % (CPU inference for 2 cameras + the compile) | ~127 % for one 5 s sample |

CoreML runs 800 of 844 nodes in 9 partitions (the same as the phase 0.7 bench). On both starts
the daemon logs harmless ONNX Runtime warnings (zero-dim shape, nodes assigned to CPU).

## Steady state (2 cameras x 5 fps, CoreML; 476 samples at 5 s)

| Process group | CPU % of one core, p50 (p95) | RSS MB, p50 |
|---|---|---|
| dd-daemon | 18.6 (20.0) | 518 (first boot) / 537 (second) |
| dd-daemon's ffmpeg sub decoders (2) | 5.4 (6.0) | 119 |
| go2rtc | 2.8 (3.2) | 32 |
| recorder ffmpeg (2, main stream, copy) | 2.2 (2.4) | 86 |
| Node server | 0.5 (1.0) | 191 |
| **Whole stack** | **29.4 (32.0)** | **961** |

Daemon health per camera (160 health messages): frames in 9.8/s (constant 10 fps decode),
frames inferred 4.9/s (idle rate 5), inference p50 20-39 ms and p95 38-50 ms. The p50 is
bimodal (about 20 ms or about 35 ms, flipping between cameras over time), which matches the
bench's paced CoreML latency: the GPU clocks down between frames. Frames dropped: 2 and 1 for the
whole run. Decoder restarts: 0. Spool at the end: 0 bytes, 0 dropped updates (every message
was acked).

Inference on the CPU EP, before the CoreML swap: p50 38 ms, p95 42-47 ms per camera.

## Camera sessions, coverage, recording

- RTSP sessions per camera (lsof, 160 samples each): at most 2 (go2rtc main + sub), never from
  another process. Neither the daemon (reading `<camera>_sub` from go2rtc) nor the 239 frame
  grabs added a camera session.
- Analytics coverage: garden-1 2343.4 s `analysing` + 3.8 s `ptz_moving`, garden-2 2347.0 s
  `analysing`. The only uncovered time was the deliberate daemon restart (1.17 s on garden-1,
  1.30 s on garden-2, with no row for the down time). No unexplained gaps.
- Recording: 40 segments per camera, none flagged with a gap. The daemon restart did not touch
  the recorders.
- Thumbnails / event retention: not exercised (no tracks).

## PTZ round trip (garden-1, ~5 min in)

- Started on preset "Viewpoint 1". A 0.3 s pan at 0.5, then Stop: stopped 1.87 s after the
  command. `goto` back to the preset: back on it 3.92 s after the first move, error 0.0000 pan
  and tilt.
- The daemon went `ptz_moving` -> `analysing` -> `ptz_moving` -> `analysing` (move, then goto),
  and was analysing again at 3.92 s. Coverage holds two `ptz_moving` rows (1.8 s + 2.0 s).
  No track was open, so "a preset move ends tracks" was not seen on a real track (the unit and
  fake-camera tests cover it).
- Both cameras ended on their original presets. garden-2 was never moved.

## Key question: detection quality on the 640x360 sub stream

### What the soak saw (offline-detect.py, 239 frames, 120 garden-1 + 119 garden-2)

Counts are frames with a best detection of that class >= 0.25 / >= 0.5 / >= 0.7. Classes not
listed had no detection.

| Variant | garden-1 | garden-2 |
|---|---|---|
| sub_n: sub -> 384, RF-DETR N (**the daemon's path**) | nothing | nothing |
| sub_s: sub -> 512, RF-DETR S | nothing | person 1/0/0 (0.31, the garden statue) |
| main_n: main -> 384, N | nothing | nothing |
| main_tiles_n: main 2x2 tiles -> 384, N | bird 31/0/0 (max 0.36) | cat 13/0/0 (0.39), bird 26/0/0 (0.49), person 2/0/0 (0.28) |
| main_tiles_s: main 2x2 tiles -> 512, S | bird 5/0/0 (0.45), person 1/0/0 (0.34) | **cat 49/10/0 (max 0.66)**, bird 47/0/0 (0.45), person 2/0/0 (0.32) |

All of these are static false positives that come back at the same spot frame after frame.
On garden-2 it is a garden statue on the far side (7 % of frame height), read as "cat" by S on
tiles at up to 0.66 and as "person" at about 0.3. The "birds" are leaves, a hose fitting and
lawn debris. On the daemon's path none of them reaches the 0.25 floor. Tiling adds this kind of
static false positive (all below the 0.7 confirm threshold here). The OSD timestamp, the "tapo"
watermark and the dawn-to-day colour switch caused no detections.

### How the score depends on dog size (synthetic-dog.py)

The public-domain test dog photo pasted onto 3 real frames per camera, at 3 lawn positions,
per height (18 placements per row). Shown: median best dog score (minimum), and how many of the
18 placements reached the 0.7 confirm threshold. The photo is a rectangle with its own
background, so read this as the trend with size, not as real-world recall. A real dog on grass,
moving, or at night will score lower.

| Dog height (of frame) | sub_n (daemon) | sub_s | main_n | main_tiles_n | main_tiles_s |
|---|---|---|---|---|---|
| 8 % | 0.00 (0.00), 0/18 | 0.00, 0/18 | 0.00, 0/18 | 0.00, 0/18 | 0.13 (0.00), 1/18 |
| 12 % | 0.00 (0.00), 0/18 | 0.00, 0/18 | 0.00, 0/18 | **0.90 (0.65), 17/18** | 0.91 (0.53), 12/18 |
| 16 % | 0.00 (0.00), 0/18 | 0.69 (0.00), 8/18 | 0.00, 0/18 | **0.93 (0.67), 17/18** | 0.93 (0.59), 17/18 |
| 20 % | 0.89 (0.00), 15/18 | 0.91 (0.84), 18/18 | 0.93 (0.00), 15/18 | 0.81 (0.61), 15/18 | 0.91 (0.82), 18/18 |
| 25 % | 0.91 (0.86), 18/18 | 0.92 (0.68), 17/18 | 0.91 (0.62), 15/18 | 0.95 (0.91), 18/18 | 0.95 (0.92), 18/18 |
| 35 % | 0.95 (0.93), 18/18 | 0.95 (0.94), 18/18 | 0.95 (0.93), 18/18 | 0.96 (0.96), 18/18 | 0.96 (0.95), 18/18 |

Findings:
- Recall drops off a cliff, it does not fade. On the daemon's path a dog either scores about 0.9
  or nothing at all, and the edge is between 16 % and 20 % of frame height (about 58-72 px of the
  sub's 360 rows, 61-77 px of the model's 384). Lowering minScore or the 0.7 threshold would not
  bring the small dogs back: their scores are below the 0.25 floor, not just under 0.7.
- On real garden backgrounds a 25 % dog scored 0.86-0.95, higher than the 0.48-0.79 the fake
  camera's testsrc2 background gave. That background was what pulled those scores down.
- Main frame -> 384 (main_n) is no better than sub -> 384: what limits detection is the 384 px
  input, not the sub stream's bitrate.
- RF-DETR S on the sub (512 px input) helps only near the edge (16 %: 8/18).
- 2x2 tiles of the main stream with N move the limit from ~18 % to ~12 % (17/18 at 12 % and 16 %).
  Tiles with S are no better than tiles with N at 12-16 %, and they add the strongest static
  false positive (the statue as a 0.66 "cat").

## Tuning proposals

1. **Main-stream tiles for small dogs** (largest gain). Read `<camera>_main` from go2rtc (no
   extra camera session: the recorder already holds the main producer) with
   `hwaccel: videotoolbox`, and run N on 2x2 overlapping tiles (10 % overlap, boxes mapped back,
   class-agnostic dedupe at IoU 0.5). Cost: 4 inferences per analysed frame. Suggested schedule:
   full-frame sub at 5 fps as now, plus a main-tile pass at 1-2 fps per camera while idle,
   switching to the tile that holds the track (or a crop around it) at the active rate. On
   CoreML that is about 16-26 extra inferences per second for 2 cameras, roughly another
   15-25 % of one core by the bench's 17.7 % per 10 Hz. Measure the main decode cost with
   VideoToolbox before deciding.
2. **Track-guided crop** (cheaper than tiles, follows on from 1): when the tile pass finds a dog,
   cut a square main-stream crop around its box (about 3x the box) at the active rate, so a
   distant dog is seen at 384 px instead of the whole frame.
3. **Keep minScore 0.5 / threshold 0.7.** Lowering them gains nothing (the small-dog scores are 0,
   not 0.5-0.7). Real-background scores for detectable dogs are 0.86-0.95, with no false positive
   above 0.25 on the daemon's path. Raising the threshold to 0.75-0.8 would cost nothing here,
   but leave it until a real dog has been seen.
4. **Static false positives under tiling**: show zone `exclude` masks prominently, and/or drop
   tracks that are stationary from their first frame and never moved (the garden statue). Keep
   S out of the tile pass (it gave the 0.66 statue "cat" without a recall gain over N tiles).
5. **RF-DETR S on the full sub frame** is not worth it as a replacement (it helps only at about
   16 %, at about 1.5x the CoreML cost).
6. **Re-run this soak when the dog is outside** (daytime, and once at night in IR mode), with the
   dog walking the far side of the lawn, to replace the synthetic sweep with real scores.
   `analytics-soak.ts` grabs frames at every track start, so real tracks can be checked against
   the footage.

## Other

- Talk-back: not tested (no cloud password hash is configured).
- Logs: no camera address, username or password in the server log (checked by the script). The
  only server warning was the deliberate dd-daemon SIGTERM ("child exited", once). The daemon
  logs JSON lines. Its ffmpeg reports "deprecated pixel format" (yuvj420p) once per start
  (harmless).
- The first connection replayed 2 spooled messages from a fresh spool (start-up camera states).
- Everything started by the soak was stopped. The temp data and recordings were deleted after
  the offline review. Both cameras were left on their original presets.

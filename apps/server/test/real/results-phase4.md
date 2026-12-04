# Phase 4 results: dog identity and activity on the fake cameras

Measured by `apps/server/test/integration/identity.int.test.ts` (T15, swarm run 20261204-fc4d4d,
2026-12-04) on the dev Mac (M4 Pro). Synthetic footage only: the fake camera's `two-dogs` scene
(`tools/fake-camera/src/two-dogs.ts`), where dog A is the public-domain dog photo and dog B the
same photo mirrored and recoloured. No real camera, recording or dog was involved, and nothing
left the machine. Real-dog numbers need the user's labels and a held-out week
(`docs/identity.md`).

Setup in both suites: one fake camera (`--light`, 1280x720 main, 640x360 sub), the real
`dd-daemon` release build, RF-DETR N on the CPU EP, vision at 5 fps (10 fps while a dog is
tracked), no main stream pass (`tile_fps: 0`; the dogs are 30 % of the frame high, so the sub
stream finds them and the crops come from the 640x360 sub frames, about 110 px high). Embedding
settings are the defaults (burst of 5 at 2 s, then 10 s moving / 30 s resting, at most 24 per
track and 2 per second).

Run it with `RUN_INT=1 pnpm exec vitest run --silent=false
apps/server/test/integration/identity.int.test.ts` after `cargo build --release -p dd-daemon`;
the DINOv2 suite runs only when `models/dinov2-s.onnx` exists.

## Embedding cost

| | Fake embedder (colour statistics) | DINOv2-S (CPU EP, 1 intra thread) |
|---|---|---|
| Inference per crop, p50 / p95 | 0.06 / 0.07 ms | 26.5 / 28.0–34.9 ms |
| Crops embedded | 42–62 per ~3 min (about 0.3/s) | 41–58 per ~3 min |
| Dropped (queue full) | 0 | 0 |
| dd-daemon CPU over a scene cycle | 141 % of one core | 145 % with, 144–145 % without the embedder |
| Embedder's share of the daemon CPU | not measurable | −0.4 %, +0.6 % and +0.5 % (three runs): within the noise of the vision load |
| dd-daemon RSS | 238–240 MiB | 351–353 MiB (the model adds about 110 MiB) |

- The daemon's 141–145 % is RF-DETR N on the CPU EP at 10 fps while the dogs are tracked (the
  test uses the CPU EP to avoid a cold CoreML compile); it is the same with and without the
  embedder. On CoreML, phase 2 measured about 14 % for two cameras.
- DINOv2's cost follows the crop rate: about 0.3 crops/s × 27 ms ≈ 1 % of one core in this
  scene, below the noise of a one-minute sample. The worst case under the default global cap
  (2 crops/s) is 2 × 27 ms ≈ 5–6 % of one core. CoreML (`embed_ep: auto`) was not measured.
- Embedding uses no camera session or go2rtc consumer of its own: the camera kept its 2
  sessions (go2rtc: 1 main consumer, the recorder; 1 sub consumer, the daemon), the same as
  without an embedder.

## Does the embedder separate the two synthetic dogs?

| | Fake embedder | DINOv2-S |
|---|---|---|
| Day: cosine to the own dog's centroid / the other's | 1.00 / 0.85 | same-dog pairs 0.925–0.969, other-dog pairs 0.767–0.786 (mean) |
| Day: leave-one-out nearest centroid, one cycle of crops | – | 1.000 in three runs (29, 29 and 20 crops) |
| Day: next cycle's tracks with ≥ 2 crops of one dog, identified correctly | all, in every run | 5/5, 6/6 and 4/4 |
| IR (greyscale): margin s1 − s2 of every crop | 0.006–0.008 (three runs) | not measured |

- The fake embedder is mostly colour, so it separates the recoloured dog easily by day. In
  greyscale the colour is gone: every IR crop's nearest IR centroid is still the right dog, but
  by a margin far below `minMargin` (0.05), so every IR track stays **unknown**. Only with
  `minMargin` below the gap (the suite sets half the smallest margin) does the IR gallery name
  every IR track correctly. This is the coloured-collar fallback's weakness too: a collar's
  colour does not survive IR.
- DINOv2 separates mirror + recolour with a clear margin by day. Whether it tells two real dogs
  apart, and whether it does in IR, is unmeasured: the synthetic dogs are one photo, and the
  DINOv2 suite has no IR phase.

## The scene's tracks and what they mean for the exit criterion

Per 60 s cycle the tracker makes 6–20 dog tracks of two dogs:

- the long tracks (entering/standing, resting, the walk back and the run) get 4–7 crops each
  and are identified correctly every time by day;
- during the 12 s play phase (±0.6 BL at 1.25 Hz, up to 4.7 BL/s) the dogs break into short
  fragments, some of them **two simultaneous tracks of the same dog** (same start and end within
  a frame), and once a track **jumped from dog A to dog B, two body lengths away**, when play
  began (an ID switch). Fragments rarely get a crop (they move, are short, or are unconfirmed).
- A held-out "week" over one cycle, labelled with the scene's truth, therefore scored
  **accuracy 0.31–0.50** (unknown counts as wrong) with **accuracy on identified tracks 1.0**:
  every miss was a fragment with 0–1 crops. On real footage the same will happen wherever the
  dogs play; which tracks count (all, or only those with enough crops) is the user's decision 2
  in design-8.

## Activity

- Segments: standing and resting come out `stationary`, walking in and out and the run
  `walking` (mean 0.5–0.8 BL/s); `running` was never reached: the run is a ping-pong of 0.4 s
  legs, and the daemon's speed (an EWMA with a 1 s time constant of the velocity) averages the
  legs out.
- Playing: **not detected** in the play phase. The same EWMA turns the 1.25 Hz back-and-forth
  into about 0.37 BL/s, and the track samples arrive about every 0.8 s, one oscillation period,
  so their positions barely move either. With the dogs 2.25 BL apart on average (`closeBl` is 2)
  neither "moving relative to each other" nor "both moving briskly" is ever true. The suite
  keeps this as an expected failure (`it.fails`).
- Zone visits: with the default `visitGapMs` (30 s) a dog that leaves for 13 s merges into one
  visit across cycles; with 2 s the scene shows the left edge → centre-left transition.
- A correction moves the track's segments to the other dog and back; the matcher's answer is
  kept.

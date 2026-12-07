# behaviour-head

Offline trainer for the behaviour head: a 1-layer GRU (hidden 64) over 3 s windows of a dog track
(6 steps at 2 Hz) that scores `eating`, `digging`, `toileting` and `other`. Each step is the
DINOv2-S crop vector, the 17 RTMPose AP-10K keypoints (box-normalised) and 8 kinematics values.
`crates/dd-vision` (`src/embed/behaviour.rs`) loads the result in plain Rust (no ort session); Node
assembles windows from `behaviour_samples` and asks the daemon to score them.

`head.py` is the specification: step features, head JSON format and a numpy forward pass that the
Rust code must match.

## Train

1. Label behaviour windows on `/behaviour/review`. Held-out spans stay blind and are never exported.
2. Export the dataset (`POST /api/behaviour/export`): `<data_dir>/exports/behaviour-<date>/windows.jsonl`.
   It stays on the machine.
3. Train against the same models the daemon runs (the head records their sha256 and the daemon
   refuses it with any other model):

   ```sh
   uv run --project tools/behaviour-head python tools/behaviour-head/train.py \
     <data_dir>/exports/behaviour-<date> --model models/dinov2-s.onnx \
     --pose-model models/rtmpose-m-ap10k.onnx --out models/behaviour-head.json
   ```

   `--embedding-sha256` / `--pose-sha256` can stand in for the files. Fake models need neither (the
   head records `"fake"`); a dataset without poses records `"pose": null`. It prints the window
   counts, the validation macro F1, per-class precision/recall and confusion matrix, and the
   `behaviour_head_sha256`.

Labels: `user` labels weigh 1, `vlm` weak labels 0.3 and only for eating/digging/toileting;
`not_visible` windows are skipped. Every class needs `--min-per-class` (5) windows. The loss is
class-balanced; 20 % of the `(trackId, day)` groups of each class (seeded) are held back for
validation, and training (AdamW, up to `--max-epochs` 200) stops early on the validation macro F1
(user labels only, `--patience` 20) and keeps the best epoch. The reported metrics are recomputed
from the exported, rounded weights with the numpy forward pass.

Held-out data is never read: a dataset with any row marked `"heldOut": true` is refused before
training. Evaluate the head in the app on the held-out spans.

Do not commit `behaviour-head.json` or the dataset: both come from the user's recordings
(`models/behaviour-head*.json` is gitignored).

## Dataset row (`windows.jsonl`)

```json
{"windowId":"…","trackId":12,"cameraId":"…","day":"2026-12-07","startMs":0,"endMs":3000,
 "model":"dinov2-s","poseModel":"rtmpose-m-ap10k","windowSteps":6,"stepHz":2,
 "label":"eating","labelSource":"user","heldOut":false,
 "steps":[{"tMs":0,"vector":"<base64 384 LE f16>","pose":[[x,y,score] x 17] | null,
           "kinematics":[speed, aspect, dyCentre, dHeight, pLying, pSitting, pStanding, pOther]}]}
```

A window has `windowSteps - 1` or `windowSteps` steps with increasing `tMs`. Pose keypoints are
normalised to the box (`(kx - x) / w`, `(ky - y) / h`). Kinematics: speed in body lengths/s, box
`w / h`, centre-y change and `h / prev h - 1` against the previous present step (0 on the first),
then the posture probabilities (all 0 without posture). See `head.py`.

## Head format

```json
{"version":1,"embedding":"dinov2-s","embeddingSha256":"…","pose":"rtmpose-m-ap10k","poseSha256":"…",
 "classes":["eating","digging","toileting","other"],"windowSteps":6,"stepHz":2,
 "featureDim":443,"hiddenSize":64,
 "gru":{"wIh":[[443] x 192],"wHh":[[64] x 192],"bIh":[192],"bHh":[192]},
 "out":{"w":[[128] x 4],"b":[4]},"norm":{"mean":[443],"std":[443]},
 "trainedOn":{"windows":N,"userLabels":n,"weakLabels":n,"date":"YYYY-MM-DD",…}}
```

Features are standardised with `norm`, the GRU (PyTorch gate order r, z, n, h0 = 0) runs over the
present steps, `[mean of h_t, last h]` goes through `out`, and the probabilities are the softmax.

## Parity fixture

```sh
uv run --project tools/behaviour-head python tools/behaviour-head/reference.py
```

writes `crates/dd-vision/tests/fixtures/behaviour_reference.json`: a SYNTHETIC head (seeded random
weights, `"fake"` shas) with four synthetic windows (full, one step missing, missing poses, a zero
vector) and their expected logits and probabilities. No user data.

## Test

```sh
uv run --project tools/behaviour-head pytest tools/behaviour-head
```

The tests use random synthetic windows and check the committed fixture against the generator and
torch. CI runs them too (job "Behaviour head trainer"); Linux takes the CPU-only torch build.

# bark-head

Offline trainer for the optional bark head: a per-kind logistic regression over the 1024-d
YAMNet embedding. `crates/dd-audio` (`src/model/head.rs`) loads the result when the server
config sets `analytics.audio_head` and `audio_head_sha256`; its scores then replace the
class-derived bark/howl/whine/growl scores (the generic Dog score stays from YAMNet). The settings
thresholds always apply; the trainer's `suggestedThresholds` are only shown in the UI.

## Train

1. Label hours on the `/audio/label` page and mark them complete. Keep the held-out day out of the
   export.
2. Export the dataset (labelling page, "Export"): `<data_dir>/exports/audio-dataset-<ts>/` with
   `labels.csv` and `clips/*.wav`. It stays on the machine.
3. Train against the same `models/yamnet.onnx` the server runs (the head records its sha256 and
   is refused with any other model):

   ```sh
   uv run --project tools/bark-head python tools/bark-head/train.py \
     <data_dir>/exports/audio-dataset-<ts> --model models/yamnet.onnx --out models/bark-head.json
   ```

   It prints the validation recall per kind, the suggested thresholds and the
   `audio_head_sha256` to put in the server config.
4. Evaluate on the held-out day (`GET /api/audio/evaluation?heldOut=true`) before keeping it.

Labels: `bark`, `howl`, `whine`, `growl` are positives of their kind and negatives of the others;
`not_dog` and the export's negative windows are negatives of every kind; `other_dog` and `unsure`
are left out. Kinds with fewer than `--min-positives` (5) clips are not in the head and keep
their YAMNet scores. 20 % of the clips of each label are held back to pick the thresholds
(lowest threshold with precision ≥ `--precision`, 0.9).

Do not commit `bark-head.json` or the dataset: both come from the user's recordings.

## Test

```sh
uv run --project tools/bark-head pytest tools/bark-head
```

The tests build a synthetic dataset with `tools/audio-reference/synth.py` (no real recordings)
and use a stand-in embedder, plus one test with the real YAMNet when `models/yamnet.onnx` exists.
They run locally, not in CI.

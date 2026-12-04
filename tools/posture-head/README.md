# posture-head

Offline trainer for the optional posture head: a softmax regression (lying, sitting, standing,
other) over the 384-d DINOv2-S crop embedding. `crates/dd-vision` (`src/embed/posture.rs`) loads
the result when the server config sets `analytics.posture_head` and `posture_head_sha256`; the
daemon then attaches posture probabilities to each crop embedding, and the activity segments use
them.

## Train

1. Label crop postures on the identity labelling page. Keep held-out spans out of it.
2. Export the dataset (`POST /api/identity/export`, or "Export" on the page):
   `<data_dir>/exports/identity-dataset-<ts>/` with `embeddings.jsonl` and `crops/*.jpg`. It stays
   on the machine. The server refuses to export anything inside a held-out span.
3. Train against the same model the server runs (the head records its sha256 and the daemon
   refuses it with any other model):

   ```sh
   uv run --project tools/posture-head python tools/posture-head/train.py \
     <data_dir>/exports/identity-dataset-<ts> --model models/dinov2-s.onnx --out models/posture-head.json
   ```

   `--embedding-sha256 <hex>` can stand in for `--model`. Embeddings from the fake embedder need
   neither (the head records `"fake"`). It prints the crop counts, the validation accuracy and
   confusion matrix, and the `posture_head_sha256` to put in the server config.

Only `embeddings.jsonl` is read: the vectors are the daemon's own, so no model runs here and the
crop images are never opened. Rows with a posture label are used, except crops labelled
`bad_crop`; every class needs at least `--min-per-class` (5) crops. 20 % of the tracks of each
class (seeded; by `trackId` when the export has it, else by crop) are held back for the validation
accuracy, and the head is fitted on the rest with class-balanced weights and L2 regularisation
(`--l2`, 1e-3) by Newton's method.

Held-out data is never read: a dataset with any row marked `"heldOut": true` is refused before
training. Evaluate the head in the app on the held-out spans.

Do not commit `posture-head.json` or the dataset: both come from the user's recordings
(`models/posture-head*.json` is gitignored).

## Head format

```json
{"version":1,"embedding":"dinov2-s","embeddingSha256":"<sha256 of the ONNX model>",
 "classes":["lying","sitting","standing","other"],
 "weights":[[384 floats] x 4],"bias":[4 floats],
 "trainedOn":{"crops":N,"date":"YYYY-MM-DD","perClass":{…},"trainCrops":n,"valCrops":n,
              "l2":0.001,"valAccuracy":0.93,"valConfusion":[[…]]}}
```

Probabilities are `softmax(weights · e + bias)` of the L2-normalised embedding `e`.

## Test

```sh
uv run --project tools/posture-head pytest tools/posture-head
```

The tests use random synthetic class clusters (no crops, no user data). CI runs them too (job
"Posture head trainer").

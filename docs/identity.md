# Dog identity: labelling, the held-out week and evaluation

DoggoDash tells your dogs apart by comparing crops of each dog track with crops you have
labelled. This guide covers setting it up, labelling, the blind review of a held-out week and
the evaluation that decides whether identity is good enough (phase 4 exit criterion: at least
90 % of tracks correct on a held-out week). How it works inside is in the Phase 4 section of
`docs/implementation_plan.md`; the model is described in `models/MODELS.md`.

Everything here stays on the Mac: crops, labels, the gallery and dog names are only in the
data dir and the database, never in the repository.

## How it works, in short

- While a dog track is on screen, `dd-daemon` cuts a crop of it now and then (a burst of 5 at
  2 s intervals, then every 10 s while it moves or every 30 s while it rests; at most 24 per
  track and 2 per second overall), embeds it with DINOv2-S and saves the crop as a JPEG under
  `<data dir>/analytics/crops/<camera>/<day>/` (directories 0700, files 0600). Crops touching
  the frame edge, smaller than 64 px, or overlapping another dog are skipped. The embedding
  comes from the frames the daemon already decodes, so it costs no extra camera session.
- Each crop is classed as **day** or **IR** (night vision: the frame has no colour). Day and IR have separate
  galleries: a dog's day crops say little about its IR look.
- The **gallery** is the set of labelled crops per dog and lighting. A crop is matched to the
  nearest dog's mean (centroid). It counts as a vote only when the best score is at least
  `minScore` (0.5) and beats the second best by `minMargin` (0.05); otherwise it votes
  "unknown". A track becomes that dog when at least `minVotes` (2) crops voted and the winner
  holds at least `minShare` (60 %) of the votes. Otherwise the track is **unknown**: DoggoDash
  prefers "unknown" to a guess.
- A lighting is only used once **every** active dog has at least `minGallery` (3) labelled
  crops in it. Until then every track in that lighting is unknown, with the reason
  "gallery incomplete" (otherwise everything would be "Dog A" while only Dog A is labelled).
- The gallery rebuilds a couple of seconds after every label, correction, span or dog change,
  and past tracks are re-identified in the background. Activity (resting, walking, running),
  playing and zone visits follow the track's identity.

## 1. Install the model and add your dogs

1. Export `models/dinov2-s.onnx` (`uv run --project tools/export-dinov2 python
   tools/export-dinov2/export.py`) or copy it from another machine, then run
   `deploy/install.sh`. It installs the model as `<data dir>/models/dinov2-s.onnx` after
   checking its sha256 (see `deploy/README.md`). The health page's Analytics card shows the
   embedder as `ready`; `no_model` means the file is missing.
2. On **Dogs** (`/dogs`) add each dog with a name and a colour. The order there is the order of
   the number keys (1 = first dog, up to 9). Archive a dog instead of deleting it; its labels
   and history stay.

## 2. Label crops

Let the cameras run for a few days first, so there are crops by day and by night.

Open **Identity → Label** (`/identity/label`). It shows crops spread over many tracks (or the
least certain first, or newest first), filtered by camera, time range and lighting. Keys:

| Key | Action |
|---|---|
| `1` … `9` | this crop is that dog |
| `0` | not our dog (a visitor) |
| `u` / `b` | unsure / bad crop (kept out of the gallery) |
| Shift + `0`…`9` | the same label for every crop of this crop's track |
| `y` `s` `t` `o` | posture: lying, sitting, standing, other (optional, for the posture head) |
| arrows or `h` `j` `k` `l` | move |
| Backspace | clear the label |
| `z` | undo |
| Enter | next page of unlabelled crops |
| `?` | help |

Aim for **at least 20 day and 20 IR crops per dog**, from different days, places and poses,
plus some "not our dog" crops if other dogs visit. More variety helps more than more crops of
the same moment. When in doubt use `u`: a wrong label hurts more than a missing one.

The gallery also learns from **corrections**: when you correct a track to a dog in the event
drawer, that track's crops join the gallery (unless a crop has its own label;
`galleryFromCorrections` in Settings turns this off).

The crop labelling page never shows crops from a **held-out** span (next section), and
refuses labels inside one.

## 3. Optional: tune the thresholds

Settings → Identity holds the thresholds. `GET /api/identity/tuning` tries a grid of `minScore`
and `minMargin` values with leave-one-out matching (each track's own crops are taken out of
the gallery first) over tracks you corrected outside held-out spans, and reports accuracy and
coverage per pair. It never reads a held-out span. Keep the defaults unless the sweep shows a
clear gain; tuning on the evaluation week would make the evaluation meaningless.

## 4. The held-out week, reviewed blind

The exit criterion is measured on a week the gallery has never seen.

1. On **Identity → Review** (`/identity/review`) create a span of up to 7 days, for all cameras
   or one, with **Held out** ticked. Pick a week:
   - with both dogs outside on most days, by day and by night;
   - that you did **not** use for labelling crops. The page warns when crop labels already
     exist inside it; from the moment the span exists those labels are ignored by the gallery
     anyway, but you may still remember what you labelled there.
   - Better still, create the span **before** that week starts, so nothing in it is ever
     labelled as a crop.
2. After the week, review every dog track in it. The review is **blind**: held-out tracks show
   their crops and thumbnail but not DoggoDash's guess. Keys: `1`…`9` the dog, `0` not our
   dog, `m` mixed (the track switched dogs, e.g. while they played), `x` not a dog, `u` skip,
   Backspace clear, `j` / `k` move. Your answer is stored as the track's correction; the
   matcher's own answer is kept next to it, never overwritten.
3. Tick **Complete** when every track is labelled. Only complete spans count. A complete
   held-out span cannot be deleted without `force`.

Try not to look at the events list's dog names during the held-out week: the review is blind,
but the events list is not.

## 5. Evaluation

The evaluation panel on the review page (or `GET /api/identity/evaluation?heldOut=true`)
re-identifies every labelled track of the complete held-out spans with the **current** gallery
(which never contains held-out crops) and compares with your answers:

- **Accuracy** = correct tracks / all tracks with a dog or "not our dog" answer. A track
  DoggoDash called **unknown counts as wrong**. **Pass** is accuracy ≥ 90 %
  (`evalTarget` in Settings).
- **Coverage**: the share of tracks that got a name at all, and **accuracy on identified**
  tracks: how often a name, when given, was right. High accuracy on identified with low
  coverage means the thresholds are strict or the gallery is thin (label more crops, especially
  IR); low accuracy on identified means the dogs look too alike to the model.
- Per dog precision and recall, the confusion matrix, accuracy by lighting (day / IR) and by
  the number of crops a track had (0, 1, 2–4, 5+). Tracks with 0–1 crops are always unknown:
  they are short or far away.
- Tracks marked mixed or not a dog, and unlabelled ones, are left out and counted separately.

**Exporting** the labelled dataset (`POST /api/identity/export`, for training a posture head
with `tools/posture-head`) refuses any selection that touches a held-out span.

## If it stays below 90 %

In this order:

1. Label more crops where it fails (see "by lighting" and the confusion matrix), especially IR
   and the places the dogs spend most time.
2. Check the crop size: distant dogs give small, blurry crops. Tracks with few crops are
   unknown, not wrong guesses, but they still count against accuracy.
3. Tune the thresholds (section 3), outside the held-out week.
4. A **coloured collar** on one dog: the model then sees a clear colour cue in day light.
5. Decide whether "unknown" should count as wrong (it does by default; coverage is shown next
   to it).

Changing the embedding model invalidates the gallery: crops of another model are ignored
(warning "model changed"). Labelled crop JPEGs are kept forever, so they can be re-embedded
later.

## Storage and retention

A crop JPEG is about 10 KB. Unlabelled crops and their embeddings are deleted with the track
samples (Settings → Analytics, sample retention). Kept: labelled crops, crops of corrected
tracks, and everything inside an identity span (the evaluation needs them). Tracks with any of
those are not pruned either.

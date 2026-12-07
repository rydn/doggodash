# Phase 6 design: smarter retention, pose + behaviour model, VLM captions

Status: proposed (swarm run 20261207-ec5d04, task #204, 2026-12-07).
Scope, as decided by the user on 2026-12-07: (1) smarter retention, (2) pose keypoints plus a
behaviour model, (3) VLM captions. Out of scope: the Home Assistant bridge, RF-DETR fine-tuning,
model exploration and phase 7.

Ground rules that apply to every section:

- The repository is public. Nothing trained on or derived from the user's footage is committed
  (models, datasets, captions, crops, metrics files that name dogs). Tests use "Dog A"/"Dog B" and
  synthetic inputs only. No IPs, MACs, camera users, passwords, serials or firmware strings.
- Python runs only offline under `tools/` with uv. Runtime inference is Rust (dd-daemon /
  dd-vision) or a supervised native binary (llama.cpp for the VLM). Node never runs a model.
- SQLite via Drizzle; the migration is `0005_phase6.sql`, made STRICT by
  `packages/db/scripts/strictify.mjs`, with CHECK constraints like 0001-0004.
- Everything is loopback. The web app makes no external requests and keeps the strict CSP; it
  never talks to the VLM, only to the Node API.
- Barks are never hidden from any list. Nothing in this phase filters a bark episode out of the
  feed, the events list, the barks hub or the review queues; captions and behaviour chips are
  additive annotations.
- Every new component degrades on its own: a missing model, a crashed VLM or a missing behaviour
  head never stops recording, detection, tracking, identity, barks or stats.

---

## 1. Smarter retention

### 1.1 Today

`apps/server/src/retention/pass.ts` runs every 5 min: age deletion (segments with
`end_ms < now - retentionDays`) unless `anyPolicy(retainUntilPolicy, eventAwarePolicy,
labelSpanPolicy, barkPolicy)` protects them, then the free-space guard, which ignores protection
and deletes oldest first across cameras down to a 24 h floor (memory
`server/retention-guard-rules`). Dog footage is kept `eventRetentionDays` (90) by a query over
`tracks`, so changing classes or days applies retroactively.

What is missing: there is no notion of "nothing happened in this segment", every camera shares one
policy, and when the disk fills the guard deletes a dog event from last week before an empty night
from yesterday.

### 1.2 Model: Frigate-style mode per camera, plus fixed tiers

Per camera (global default plus per-camera override):

| Field | Meaning | Default (no behaviour change) |
| --- | --- | --- |
| `continuousDays` | every segment is kept at least this long | `retentionDays` (14) |
| `mode` | which segments are kept beyond that: `all`, `motion`, `active_objects` | `all` |
| `modeDays` | how long segments matching `mode` are kept (>= `continuousDays`) | `retentionDays` |
| (existing) `eventRetentionDays` | dog tracks of `protectedClasses`, and bark episodes when `protectBarkFootage` | 90 |
| (existing) forever | `retain_until_ms`, labelled audio spans, new: behaviour label spans | - |

Constraints (zod refine): `1 <= continuousDays <= modeDays <= eventRetentionDays`.
`mode: all` with `modeDays = continuousDays` is exactly today's behaviour, so the migration changes
nothing until the user opts in.

Tier rank of a segment (higher is kept longer and deleted later by the guard):

| Rank | Name | A segment is in it when |
| --- | --- | --- |
| 0 | quiet | analysed and nothing below matched |
| 1 | motion | motion overlapped it, OR it was not analysed (unknown counts as motion: safe) |
| 2 | active | a moving track of an `activeClasses` class (default person, dog, cat) overlapped it, or a bark episode |
| 3 | dog | the existing `eventAwarePolicy` / `barkPolicy` conditions |
| 4 | pinned | `retain_until_ms > now`, a labelled audio span, a behaviour label span |

Age deletion keeps a segment while `age < daysFor(rank, camera)`, where
`daysFor = continuousDays` for rank 0, `modeDays` when rank >= the mode's rank
(`all` = 0, `motion` = 1, `active_objects` = 2), `eventRetentionDays` for rank 3, infinity for 4.

### 1.3 Facts, not flags: `segment_activity`

`track_samples` are pruned after `sampleRetentionDays` (30), so "was a track moving in this
segment" cannot be a query forever. A summariser stores raw facts per closed segment once, and the
policy combines them with the current settings at pass time (so changing mode, days or
`activeClasses` still applies retroactively):

`segment_activity` (STRICT; PK `segment_id` FK `recording_segments` ON DELETE CASCADE):
`camera_id`, `start_ms`, `end_ms`, `analysed_ms` (overlap with `analytics_coverage` state
`running`), `motion_ms`, `motion_peak` (0..1), `classes` JSON `{class: {seenMs, movingMs}}`,
`bark_ms`, `computed_ms`, `version` (summariser version; a bump recomputes rows lazily).
Index `(camera_id, start_ms)`.

Summariser job (`apps/server/src/retention/summarise.ts`, scheduler task every 60 s): closed
segments without a row (or with an old `version`) whose end is older than 2 min AND that no open
track overlaps (tracks are split at 6 h, so at most 6 h late). "Moving" = a `track_samples` row
in the segment window with `stationary = 0`, or a track without the daemon's static hold. A
segment with `analysed_ms < 0.8 * duration` is "unknown" and ranks as motion. A segment without a
row is never deleted by mode rules (only by `continuousDays` of rank 1, as unknown).

### 1.4 Motion from the daemon

There is no motion signal today. dd-vision gains `motion.rs`: on each sampled sub-stream frame
(already 384x384 rgb24, 5-10 fps) downscale to 96x96 grey, EWMA background (alpha 0.05), changed
pixel if `|diff| > 15`, 3x3 erosion, motion when the changed fraction > 0.5 %. It resets the
background (no motion) on a global brightness jump > 25 % (IR switch) and skips frames while PTZ
moves (existing skip). Per camera it aggregates 10 s buckets and emits a spooled `motion`
message only for buckets with activity: `{cameraId, startMs, endMs, activeMs, peak}`. Node stores
`motion_spans` (merging adjacent buckets; pruned with `trackRetentionDays`). Cost: well under 1 %
of a core.

### 1.5 Free-space guard

The guard keeps its safety rules (progress accounting, open files, mount checks, 24 h floor,
hysteresis) but orders deletion by `(rank ASC, end_ms ASC, id ASC)` instead of `(end_ms, id)`:
quiet footage first, then motion, then active, then dog, pinned last. The rank comes from one SQL
CASE over `segment_activity` LEFT JOIN plus the existing policy queries as EXISTS subqueries,
parameterised by the snapshotted settings (`passSettings`). Keyset pagination moves to
`(rank, end_ms, id)`. `disk_low` now also says which tier the guard reached; reaching rank >= 3
is always notified.

### 1.6 Interactions

- Stats: rollups are kept forever and never read recordings; nothing changes. Retention deletes
  only `recording_segments` rows and files (`segment_activity` cascades). Bark episode rows,
  tracks and rollups are pruned only by their own existing prunes.
- Exports: the clip queue exposes `inUse(): Set<segmentId>`; the pass and the guard skip those
  segments like open recorder files. Finished clips live in the clips dir with their own lifetime.
- VLM and behaviour labelling read footage within hours, long before any tier expires;
  a missing segment marks the job `skipped` with reason `footage_gone`.
- Behaviour label spans pin their footage (new `behaviourLabelPolicy`, like `labelSpanPolicy`).

### 1.7 Settings contract and API

- `packages/shared/src/api/storage.ts`: `retentionProfileSchema {continuousDays, mode, modeDays}`,
  `retentionSettingsSchema {default: profile, cameras: Record<cameraId, profile>, activeClasses}`,
  patch schema, `defaultRetentionSettings(retentionDays)`.
- `Settings.retention` (settings row `retention`, yaml layer from `recordings.retention_days`).
  `Settings.retentionDays` stays and is the default `continuousDays`.
- Routes: `GET/PATCH /api/storage/retention` (admin for PATCH, audit row `retention.update`),
  `GET /api/storage/tiers?cameraId` -> bytes and segment counts per rank and age bucket, plus a
  projected "days of footage" per camera from the last 7 days' bytes per rank.

### 1.8 UI

Storage page (`apps/web/src/pages/storage`): per camera a stacked bar of bytes by tier, the
projection, and a "Retention" card: mode (segmented control: Everything / Motion / Active
objects), the two day fields, and the read-only dog/bark days with a link to analytics settings.
Mobile-first like the admin pages (memory `web/admin-pages-mobile`).

---

## 2. Pose keypoints (RTMPose-m AP-10K)

### 2.1 Model and export

- Model: RTMPose-m trained on AP-10K (17 animal keypoints: left eye, right eye, nose, neck, tail
  root, L/R shoulder, elbow, front paw, L/R hip, knee, back paw), SimCC head, input
  `1x3x256x256`, outputs `simcc_x [1,17,512]`, `simcc_y [1,17,512]` (split ratio 2.0).
- Licence: mmpose code is Apache-2.0; the AP-10K dataset terms must be read and recorded in
  `models/MODELS.md`. If AP-10K is non-commercial it is still acceptable under the personal-use
  policy (memory `architecture/rust-daemon-and-models`) but MODELS.md must say so plainly.
- `tools/export-rtmpose` (uv, py3.12): preferred path downloads OpenMMLab's pinned ONNX SDK zip for
  `rtmpose-m_simcc-ap10k` (URL + sha256 pinned), extracts the ONNX, asserts input/output names
  and shapes, re-saves it deterministically to `models/rtmpose-m-ap10k.onnx`. Fallback, only if the
  zip is unavailable or not reproducible: export the pinned `.pth` with mmpose + torch (same pins
  as export-dinov2), opset 17, static batch 1. Writes a synthetic parity fixture
  `crates/dd-vision/tests/fixtures/rtmpose_reference.json` from integer-recipe images (like the
  DINOv2 fixture) with onnxruntime outputs. sha256 goes into MODELS.md, `deploy/lib/common.sh`
  (`rtmpose_sha256`) and the example config.

### 2.2 Rust inference

- `crates/dd-vision/src/embed/pose.rs`: own ort session (CPU EP default, `ep auto` allows CoreML
  like DINOv2), top-down affine of the detection box (aspect 1:1, x1.25 padding) to 256x256,
  ImageNet mean/std on 0-255, SimCC argmax decode, keypoints mapped back to normalised frame
  coordinates `[0,1]`, score per keypoint. `FakePose` (deterministic from box geometry) for tests.
- It runs on the existing `dd-embed` thread right after DINOv2 on the same source crop (main-canvas
  frame preferred), so it shares the crop scheduling and rate limits; expected about 15-25 ms on
  CPU (to be measured, task T12).
- Missing file -> embed health `pose: no_model`; sha mismatch -> `pose: wrong_model` and pose
  disabled; inference error -> pose `null` for that crop and an error counter. Embeddings continue
  in every case.

### 2.3 Sampling for behaviour

Identity crops stay as they are (global 2/s). A second, separate token bucket adds behaviour
samples: for a dog track whose smoothed speed is < 0.5 body lengths/s (eating, digging and
toileting are slow), 2 Hz per track, global cap 4/s, only crops that pass the existing quality
rules (min 64 px, not at the edge, no overlap with another dog). Every crop (identity or
behaviour) gets a pose. Settings: `analytics.behaviour.sampleHz` (0 disables), `maxPerSecond`.

### 2.4 Protocol v5 (ts-rs)

`PROTOCOL_VERSION` 4 -> 5 in `crates/dd-daemon/src/protocol.rs` and
`packages/shared/src/daemon/index.ts`, bindings regenerated into
`packages/shared/src/daemon/generated/` and committed (bindings:check).

- `track.embedding`: `+ purpose: "identity" | "behaviour"`, `+ pose: Pose | null` where
  `Pose = {model: string, keypoints: [[x, y, score]; 17]}` (x, y normalised to the frame). A
  behaviour sample carries no `cropPath` (no JPEG is written; labelling uses the recording).
- New spooled `motion` (section 1.4).
- `hello`: `+ pose: ModelInfo | null`, `+ behaviourHead: {sha256, classes, windowSteps} | null`.
- `health.embed`: `+ pose: {state, inferMs[], errors} | null`, `+ behaviourQueued/Dropped`.
- Node -> daemon `behaviour.score {requestId, windows}` and daemon -> Node `behaviour.result
  {requestId, results}` (neither spooled; section 3.3).

### 2.5 Storage and activity features

- `track_embeddings.pose` BLOB (17 x 3 f32 LE, 204 bytes, CHECK length) + `pose_model`, both
  nullable; identity rows only.
- `behaviour_samples` (behaviour rows, not in the identity gallery so matching is unaffected):
  `id, uuid UNIQUE, track_id FK cascade, camera_id, ts_ms, x, y, w, h, speed, stationary,
  posture JSON, vector BLOB (384 x f16 = 768 bytes), pose BLOB, pose_model, model`. Index
  `(track_id, ts_ms)`, `(ts_ms)`. Pruned after `behaviour.sampleRetentionDays` (default 7) except
  rows inside a behaviour label span (training data). Worst case about 45 MB/day; measured in T12.
- Activity features: `activity/derive.ts` adds `head_down_ratio` (share of samples of the segment
  whose nose is below the withers line, from poses with score > 0.3) and `pose_coverage` to
  `activity_segments` (nullable REALs). The API and the event drawer show them; stats are
  unchanged in this phase.

---

## 3. Behaviour model (eating, digging, toileting)

### 3.1 Model

- Window: 3 s, 6 steps at 2 Hz (configurable 2-4 s; the head records `windowSteps`), sliding by
  1 s per track.
- Step features (`D = 384 + 51 + 8`): the L2-normalised DINOv2 vector, the 17 keypoints
  normalised to the box (x, y, score), and 8 kinematic/geometry values (speed, box aspect,
  delta-y of the box centre, box height change, posture probabilities lying/sitting/standing/other).
  A missing pose is zeros with score 0 (the model learns to rely on the embedding).
- Head: 1-layer GRU (hidden 64) -> mean+last pooling -> linear to classes
  `["eating", "digging", "toileting", "other"]` (softmax). About 100 k parameters, so it is stored
  as JSON weights like the posture head and evaluated in plain Rust, no second ort session.
- File: `models/behaviour-head.json` (gitignored, `models/behaviour-head*.json`):
  `{version:1, embedding:"dinov2-s", embeddingSha256, pose:"rtmpose-m-ap10k"|null, poseSha256,
  classes, windowSteps, stepHz, featureDim, gru:{wIh,wHh,bIh,bHh}, out:{w,b}, norm:{mean,std},
  trainedOn:{windows, userLabels, weakLabels, date}}`. The daemon refuses a head whose
  embedding/pose sha does not match the loaded models.

### 3.2 Where inference runs, and why Node assembles windows

Inference is Rust (`crates/dd-vision/src/embed/behaviour.rs`). Windows are assembled by Node from
stored `behaviour_samples`, and scored through `behaviour.score` requests to the daemon. One code
path then serves live scoring, backfill after a new head, and the held-out evaluation; the daemon
stays stateless about behaviour. The daemon handles requests on a worker thread (never the frame
thread), at most 64 windows per request, one request in flight, and answers `no_head` when no
head is loaded.

### 3.3 Node side (`apps/server/src/behaviour/`)

- `ingest.ts`: routes `track.embedding` with `purpose: behaviour` into `behaviour_samples`
  (idempotent on uuid), pose into `track_embeddings` for identity rows.
- `windows.ts`: pure window assembly (gap tolerance 0.75 s, min 5 of 6 steps).
- `scorer.ts`: every 10 s scores new windows of tracks; a backfill job re-scores the last
  `sampleRetentionDays` (and every labelled span) when the head sha changes; bounded to 4 requests
  per 10 s.
- `behaviour_windows` (`track_id, start_ms, end_ms, head_sha, scores JSON`, PK
  `(track_id, start_ms)`, replaced on re-score).
- `segments.ts`: hysteresis (enter >= 0.7 for 2 windows, leave < 0.5) -> `behaviour_segments`
  (`id, track_id, dog_id (effective), camera_id, kind, start_ms, end_ms, confidence, head_sha`),
  re-derived per track like activity segments and updated on identity change (same EventBus hooks
  as `activity.updated`).
- `labels.ts`: `behaviour_labels` (`id, camera_id, track_id NULL, start_ms, end_ms, label` in
  `eating|digging|toileting|other|not_visible`, `source` `user`, `created_ms, updated_ms`), the
  user's truth.
- `export.ts`: `POST /api/behaviour/export` writes a dataset directory outside the repo (default
  `<data dir>/exports/behaviour-<date>/`): `windows.jsonl`, one window per line with steps (vector
  base64 f16, pose, kinematics), `label`, `labelSource` `user|vlm`, `trackId`, `day`, `heldOut`.
  It refuses windows inside a held-out identity span (`identity_spans.held_out = 1`), exactly as
  the identity export does.
- `evaluation.ts`: precision/recall/F1 per class over held-out spans, comparing
  `behaviour_segments` (after a re-score with the current head) with user labels; shown on the
  behaviour page. Held-out spans are blind in the review queue, like barks
  (memory `web/blind-barks-links-shortcuts`).
- `prune.ts`: chained into `analytics/prune.ts`.

### 3.4 Training (`tools/behaviour-head`, uv, offline)

- Pins as in export-dinov2 (torch, numpy) plus pytest. Reads only `windows.jsonl`; refuses a dataset
  with any `heldOut: true` row (stops, does not skip).
- User labels are strong labels (weight 1); VLM weak labels (section 4.6) weight 0.3 and only for
  the positive classes the VLM was confident about. Class-balanced loss, split grouped by
  `(trackId, day)`, early stopping on the validation F1, seeded.
- Writes `models/behaviour-head.json` (gitignored) and prints the validation metrics. Also
  generates `crates/dd-vision/tests/fixtures/behaviour_reference.json` from SEEDED RANDOM weights
  and synthetic windows (no user data), for the Rust parity test.
- CI job "Behaviour head trainer" like "Posture head trainer" (synthetic data only).

### 3.5 Labelling flow in the web app

`/behaviour/review` reuses the queue pattern of `pages/tag` and `pages/barks/review`: one card per
candidate window, a 4 s looped clip from the recording (existing HLS VOD / clip route, seeked to
the window), the dog's box overlaid, buttons Eating / Digging / Toileting / Other / Can't see,
keyboard shortcuts, undo. Candidates, mixed: VLM-claimed behaviours, windows near the decision
threshold (0.4-0.7), and a random 10 % of slow-dog windows (so negatives are not only the model's
mistakes). Held-out spans are served blind (no model score or caption shown). A label pins the
footage of its span (1.6).

---

## 4. VLM captions

### 4.1 Runtime and model

- Runtime: llama.cpp `llama-server` (MIT), pinned release, macOS arm64 build with Metal, installed by
  `deploy/install.sh --vlm-server FILE` from a downloaded, sha256-checked archive. MLX is rejected
  because its VLM stack is Python and Python is offline-only here.
- Model: Qwen3-VL-2B-Instruct (Apache-2.0, to confirm from the model card at the pinned revision),
  GGUF Q4_K_M plus its `mmproj` F16 from the official Qwen GGUF repo, revision and sha256 pinned in
  MODELS.md. Alternative benchmarked in T12: SmolVLM2-2.2B-Instruct (Apache-2.0) GGUF. Qwen3-VL-4B
  is allowed when RAM permits (16 GB host). Qwen2.5-VL-3B stays rejected (research licence).
- `tools/fetch-vlm` (uv): downloads the pinned GGUF + mmproj by exact revision, verifies sha256,
  writes to `models/vlm/` (gitignored: `models/**/*.gguf`, `models/vlm/`).

### 4.2 Process model

`apps/server/src/vlm/index.ts` supervises `llama-server` with the existing `ProcessSupervisor`
(pid file, backoff, watchdog probe `GET /health`):
`--host 127.0.0.1 --port <free loopback port> --api-key <per-start token in env> -m <gguf>
--mmproj <gguf> -c 4096 -np 1 -t <threads, default 4> -ngl <gpuLayers, default 99> --no-webui`,
plus the offline flag/env of the pinned release so it can never fetch from a hub (verified in T10;
never `-hf`). It is started lazily when a job is queued and stopped after `idleStopMinutes`
(default 10) with an empty queue, so the Mac mini only pays the ~2-3 GB RSS while working. The
client refuses any base URL whose host is not `127.0.0.1`.

### 4.3 Jobs

- Off by default (`vlm.enabled: false`). When on, triggers: a dog-class track ended with duration
  >= `minEventSeconds` (5), a bark episode ended. Enqueued once the covering recording segments are
  closed (thumbnailer pattern).
- `vlm_jobs` (`id, subject_kind track|bark, subject_id, camera_id, start_ms, end_ms, state
  queued|running|done|failed|skipped, reason, attempts, enqueued_ms, started_ms, finished_ms`),
  UNIQUE `(subject_kind, subject_id)`.
- Concurrency 1, `maxJobsPerHour` (default 20), queue cap 300 (oldest skipped with
  `backlog`), per job timeout 120 s, 2 attempts. Deferred while `os.loadavg()[0]` > 70 % of cores
  or the daemon reports CPU EP fallback. Never on the ingest or recording path.
- Frames: 4-6 JPEGs extracted by ffmpeg from the main-stream segments (helper shared with the
  thumbnailer), cropped to the union of the dog boxes + 30 % (whole frame for a bark without a
  track), 448 px long side, sent as base64 data URIs to `/v1/chat/completions`, temperature 0,
  `response_format` JSON schema `{caption (<= 30 words), behaviours {eating, digging, toileting,
  drinking, playing, sleeping: 0..1}, dogsVisible 0..3}`. The prompt is versioned
  (`PROMPT_VERSION`), says "the dog(s)", never names. Temp files go to `<data dir>/tmp/vlm` and are
  deleted after the call.
- `captions` (`id, subject_kind, subject_id, camera_id, start_ms, end_ms, text, behaviours JSON,
  dogs_visible, model, model_sha256, prompt_version, latency_ms, created_ms`), UNIQUE subject.
  Pruned with `trackRetentionDays`.

### 4.4 API and UI

- `GET /api/captions?subject=track:<id>|bark:<id>`, captions embedded as `caption` (nullable) in
  the track detail, bark episode detail and home feed items; `POST /api/captions/regenerate`
  (admin), `DELETE /api/captions/:id` (admin). `GET/PATCH /api/vlm/settings`, `GET /api/vlm/status`.
- Event drawer and bark drawer: an "Auto caption" block with model name and a note that it can be
  wrong. Home feed cards: one-line caption under the title. Captions never filter or hide any item.

### 4.5 Resource limits on the Mac mini

Lazy start + idle stop, one slot, 4 threads, ctx 4096, hourly cap, load-average deferral. T12
measures RSS, latency and the daemon's inference p95 with the VLM busy; the daemon's p95 regressing
> 20 % lowers the default `gpuLayers`/threads.

### 4.6 Weak labels

`captions.behaviours` scores >= 0.8 become weak positive labels for the behaviour export (source
`vlm`), restricted to the window(s) of the event where the dog was slow. Captions are annotations,
never the source of truth: stats and segments never read them.

---

## 5. Health and status

| Component | Where | States |
| --- | --- | --- |
| Retention | `/api/storage` + health "Storage" row | last pass, tier the guard reached, summariser backlog |
| Motion | per camera in analytics status | `ok`, `no_data` (no buckets in 1 h while analysed) |
| Pose | `analytics status.embed.pose` | `ready`, `no_model`, `wrong_model`, `error`; p50/p95 ms, errors |
| Behaviour | `/api/behaviour/status` + health row | `off`, `no_head`, `wrong_models`, `ready`; scored windows/min, backlog, head sha prefix, trainedOn date |
| VLM | `/api/vlm/status` + health row | `off`, `no_model`, `idle`, `starting`, `ready`, `backoff`, `failed`; queue depth, done/failed/skipped 24 h, p50 latency, RSS |

Failure isolation: each is a separate scheduler task or process; their errors are caught at the
task boundary and turn into a status reason. A VLM failure leaves jobs queued; the supervisor backs
off; after 3 consecutive failed starts it goes `failed` and sends one ntfy notification
(`vlm_failed`, deduplicated like `disk_low`).

---

## 6. Privacy and repository hygiene

- `.gitignore` adds `models/**/*.gguf`, `models/vlm/`, `models/behaviour-head*.json`,
  `models/**/*.pt`, `models/**/*.pth`, `models/**/*.safetensors`, `tools/**/data/`,
  `**/exports/`.
- `scripts/check-private.mjs` additionally rejects staged `.gguf/.onnx/.pt/.pth/.safetensors/.npz`,
  `windows.jsonl`, `__pycache__`, `.pyc`.
- Committed fixtures are synthetic (integer-recipe images, seeded random weights).
- Model downloads are documented in MODELS.md with URL, exact revision, licence, sha256, size and
  date; the export/fetch tools verify the sha256 before writing.
- Real-machine results (`apps/server/test/real/results-phase6.md`) contain numbers only: latencies,
  RSS, per-class P/R, counts. No captions, no names, no network details.

---

## 7. Task breakdown

REAL = needs the real models and/or the user's footage; runs last, on the user's machine.

| # | Title | Role | Deps | Files |
| --- | --- | --- | --- | --- |
| T1 | Migration 0005 + shared contracts | coder | - | `packages/db/src/schema.ts`, `packages/db/migrations/0005_phase6.sql` (+meta), `packages/shared/src/api/{storage,analytics,system,index}.ts`, new `packages/shared/src/api/{behaviour,captions,vlm}.ts`, `packages/shared/src/server-config.ts`, `.gitignore`, `scripts/check-private.mjs` |
| T2 | Protocol v5 + motion detector | coder (Rust) | - | `crates/dd-daemon/src/{protocol,pipeline,health,config}.rs`, new `crates/dd-vision/src/motion.rs`, `crates/dd-vision/src/lib.rs`, `packages/shared/src/daemon/{index.ts,generated/*}`, protocol fixtures, `apps/server/test/analytics/fake-daemon.ts` |
| T3 | Model tooling: export-rtmpose, fetch-vlm, MODELS.md | coder (Python) | - | new `tools/export-rtmpose/*`, new `tools/fetch-vlm/*`, `models/MODELS.md`, `crates/dd-vision/tests/fixtures/rtmpose_reference.json`, `deploy/lib/common.sh`. Downloads public models (allowed), no footage |
| T4 | Pose inference + behaviour sampling in the daemon | coder (Rust) | T2, T3 | new `crates/dd-vision/src/embed/pose.rs`, `crates/dd-vision/src/embed/{mod,fake}.rs`, `crates/dd-daemon/src/{embed,config,health}.rs`, `apps/server/src/analytics/daemon-config.ts` |
| T5 | Smarter retention (server) | coder | T1, T2 | new `apps/server/src/retention/{tiers,summarise}.ts`, `apps/server/src/retention/{pass,index}.ts`, new `apps/server/src/analytics/motion.ts`, `apps/server/src/analytics/{ingest,prune}.ts`, storage routes, clip queue `inUse()`, tests under `apps/server/test/retention` |
| T6 | Retention UI on the storage page | coder (web) | T1, T5 | `apps/web/src/pages/storage/*`, `apps/web/src/pages/settings/*`, web tests |
| T7 | Behaviour server: ingest, windows, scorer, segments, labels, export, evaluation | coder | T1, T2 | new `apps/server/src/behaviour/*`, `apps/server/src/activity/derive.ts`, `apps/server/src/identity/ingest.ts`, `apps/server/src/analytics/{index,client,prune}.ts`, `apps/server/src/services.ts`, tests under `apps/server/test/behaviour` |
| T8 | Behaviour head runtime (Rust) | coder (Rust) | T2, T9 | new `crates/dd-vision/src/embed/behaviour.rs`, `crates/dd-daemon/src/{server,protocol,embed}.rs` (behaviour.score worker) |
| T9 | Behaviour head trainer | coder (Python) | - | new `tools/behaviour-head/*`, `crates/dd-vision/tests/fixtures/behaviour_reference.json` (seeded synthetic), `.github/workflows/ci.yml` |
| T10 | VLM service (Node) + deploy | coder | T1, T3 | new `apps/server/src/vlm/*`, new `apps/server/test/vlm/fake-llama-server.ts`, `apps/server/src/services.ts`, `apps/server/src/health/*`, `deploy/install.sh`, `deploy/lib/common.sh`, `config/server.example.yaml` |
| T11 | Behaviour + captions UI | coder (web) | T7, T10 | new `apps/web/src/pages/behaviour/*` (review queue, evaluation), `apps/web/src/pages/events/EventDrawer.tsx`, `apps/web/src/pages/barks/*` drawer, `apps/web/src/pages/home/*` feed, `apps/web/src/pages/timeline/*` lane, `apps/web/src/pages/health/*`, `apps/web/src/pages/settings/*` |
| T12 | REAL: integration on the user's machine | tester | T4, T5, T8, T10, T11 | run export-rtmpose and fetch-vlm; measure pose and VLM cost; VLM backfill; label behaviour windows; train and evaluate the head on held-out spans; write `apps/server/test/real/results-phase6.md` (numbers only), `docs/behaviour.md`, `docs/retention.md`, phase 6 status in `docs/implementation_plan.md` |
| T13 | Adversarial review | reviewer | T1-T11 | whole diff: privacy (check-private, no footage-derived files), loopback-only, CSP, STRICT migration, retention safety (guard never below floor, unknown counts as motion), barks never hidden |

Parallelism: T1, T2, T3 and T9 start at once; then T4, T5, T7, T10 (T8 after T9); then T6 and T11;
T12 and T13 last. Only T12 needs real models plus footage; T3 downloads public model files only.

## 8. Risks

- AP-10K licence may be non-commercial: acceptable for personal use, recorded in MODELS.md.
- OpenMMLab's ONNX zip URL may move: fallback export path in T3.
- Too few user labels for toileting: weak VLM labels plus the random-negative sampling; the head is
  allowed to ship with only the classes that reach F1 >= 0.6 on held-out (others mapped to
  `other`, recorded in `trainedOn`).
- Storage of behaviour samples: capped by speed gating, f16 vectors, 7-day retention; measured in T12.
- VLM memory on an 8 GB host: lazy start/idle stop; 2B Q4 only; documented in `docs/host.md`.
- Guard re-ordering bug could delete dog footage early: unit tests on ranking, a property test that
  the guard never deletes rank r while rank < r older-than-floor bytes remain, and the 24 h floor.

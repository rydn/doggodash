# Summaries in the UI: recording activity, captions and a daily digest

Swarm run 20261207-ec5d04, task #230, 2026-12-07. The user asked to "make sure the summaries are
returned to the front end in a useful way" and chose all three parts: recording activity, event
captions and a daily digest. Phase 6 (uncommitted in the working tree) is the baseline: this
design only reads what phase 6 already writes (`segment_activity`, `motion_spans`, `captions`,
`behaviour_segments`, the retention tiers) plus the phase 5 rollups.

## 0. Rules that every part follows

| Rule | How it is met here |
| --- | --- |
| Barks are never hidden | Bark counts and lists come from `stats/sources.ts episodesIn` (the stats counting rule: not rejected, not labelled not_dog/other_dog, duplicates skipped for totals). Nothing filters a bark by caption, by held-out time or by VLM state. Caption search is its own tab and never narrows the Barks tab. |
| Held-out blindness | Dog identity: `stats/sources.ts dogKeySql()` (track start in a held-out identity span and no correction gives dog key -2 "hidden"). Captions: `vlm/queries.ts captionHeldOutSql` in the same SQL statement as every caption read, including the FTS search (no count or snippet leaks). Behaviour: `behaviour/queries.ts listBehaviourSegments` (already excludes held-out). No new held-out predicate is written. |
| Captions are annotations | Shown with model, prompt version, time and the existing "can be wrong" note; they never filter or rank tracks or barks. Existing captions are always shown (lists, drawers, search, hour sheet, digest), whatever the VLM state: turning the VLM off (`captionsOn()` false) only stops new captions being generated (coordinator decision, supersedes the earlier #228 embedding rule). Held-out captions stay hidden in every state. |
| Public repo | Fixtures use "Dog A"/"Dog B" and `fake-1`/`fake-2` cameras; no hosts or addresses in text or tests. Notification bodies hold dog and camera names only (runtime data), never URLs. |
| No extra network | Everything is local SQLite. The digest text is deterministic (3.3). Section 8 (providers addendum) adds the only exception: an opt-in Google Gemini provider for captions and optional digest prose, never a silent fallback. |
| Strict CSP, mobile-first | No inline styles beyond the existing `style.color` pattern of MiniBars; new charts are inline SVG or the timeline canvas. No chart library is pulled into the main chunk; `/digest/$day` is a lazy route. |

## 1. Recording activity

### 1.1 What exists
`segment_activity` holds one row per closed recording segment (60 s by default): `analysed_ms`,
`motion_ms`, `motion_peak`, `classes` JSON `{class: {seenMs, movingMs}}`, `bark_ms`. The tier
(quiet < motion < active < dog < pinned) is computed by `retention/tiers.ts rankSql()` from these
facts plus the dog and pinned policies, and the lifetime by `retentionDaysForTier()` in
`packages/shared/src/api/storage.ts`. None of this reaches the UI per segment yet: the storage
page only shows totals per tier and age bucket.

### 1.2 Server
New module `apps/server/src/summaries/`.

- `recording.ts recordingActivity(db, settings, now, {cameraId, from, to, step})`: segments of
  the camera ending after `from` and starting before `to` (index `recording_segments` camera/start),
  LEFT JOIN `segment_activity` (PK), with `rankSql(dogSpans)` for the tier. The dog spans come
  from a **scoped** temp table: `withDogSpans` gains an optional `scope {cameraId, fromMs, toMs}`
  that adds `camera_id = @scopeCamera AND start_ms < @scopeTo + @padMs AND end >= @scopeFrom -
  @lookbackMs - @padMs` to both halves of `DOG_SOURCES_SQL` (turned into `dogSourcesSql(scoped)`).
  Unscoped calls (the retention pass, guard, tierUsage) are byte-for-byte unchanged. A test asserts
  that the scoped rank of every segment in a window equals its rank from `guardOrder`.
- Lifetime per segment: `keptUntilMs = endMs + retentionDaysForTier(tier, profile,
  eventRetentionDays) * DAY_MS`; pinned gives `retain_until_ms` when that is what pins it, else
  null ("until the label is removed"). `keptBy` says which rule wins: `continuous`, `mode`, `dog`,
  `pinned`. This is the age rule of `retention/pass.ts`; the free-space guard can delete sooner,
  so the response carries `guardTier` from the last pass and the UI says so when it is set.
- Buckets: `step` is `segment` or 60 000 / 300 000 / 900 000 / 3 600 000 ms; default by span
  (<= 2 h segment, <= 24 h 5 min, else 15 min). A bucket sums the facts, takes the highest tier
  (for the tint) and the **earliest** `keptUntilMs` of its segments (conservative: "parts may go
  from ..."). 24 h at 5 min is 288 rows instead of 1 440.
- `window.ts windowSummary(db, ctx, {cameraId | null, from, to}, {captions})`: the "what happened"
  block used by the timeline hour sheet and by the digest per camera:
  - recording: recordedMs, analysedMs, motionMs, activeMs (segments ranked active or higher),
    quietMs, unsummarisedMs, tierMs per tier;
  - dogs: per dog key (`dogKeySql()`: > 0 dogs, -1 unknown, -2 hidden) visibleMs, firstMs, lastMs,
    from dog-group tracks clipped to the window (a `dogTrackSpansIn` reader next to
    `trackSpansIn` in `stats/sources.ts`, same lookback);
  - people and other animals: visibleMs;
  - barks: from `episodesIn` (counting rule above; duplicates skipped for totals), episodes,
    totalMs, longest three bouts `{episodeId, cameraId, startMs, durationMs, kind}`; no caption
    or VLM condition. A duplicate (another camera's louder copy, `duplicateOfId` set) is dropped
    in every window, per-camera ones too (`window.ts barksOf`): the hour sheet of camera X shows
    no bark when camera Y holds the louder copy of the same bark, which is listed and counted
    once under camera Y. Household and all-camera totals are therefore unchanged by duplicates;
    the Barks tab still lists every episode;
  - behaviours: `listBehaviourSegments` grouped by (dogId, kind): count, totalMs, firstStartMs;
  - captions: up to 5 notable visible captions (3.4) and the visible caption count, whatever
    the VLM state (held-out ones never).
- `days.ts recordingDays(db, settings, now, {days, cameraId?}, tz)`: per camera and local day
  (stats timezone, `stats/time.ts dayBounds`) recordedMs, analysedMs, motionMs, dogMs, personMs,
  barkMs, tierMs, unsummarisedMs. One statement per day (all cameras, GROUP BY camera, rank via
  the scoped dog table of that day), `setImmediate` between days. Closed days are cached in memory
  for 10 minutes keyed by (day, camera filter, settings revision); today is never cached.
- `routes.ts registerSummaryRoutes(app, services)`, registered in `http/server.ts`.

### 1.3 Contracts (`packages/shared/src/api/summaries.ts`, new)
```ts
export const RECORDING_ACTIVITY_MAX_SPAN_MS = 48 * HOUR_MS;
export const WINDOW_SUMMARY_MAX_SPAN_MS = 26 * HOUR_MS; // a DST day fits
export const RECORDING_DAYS_MAX = 31;
export const NOTABLE_CAPTIONS_MAX = 5;
export const RECORDING_STEPS = ["segment", "1m", "5m", "15m", "1h"] as const;
export const KEPT_BY = ["continuous", "mode", "dog", "pinned"] as const;

recordingActivityQuerySchema = timeRangeQuerySchema(RECORDING_ACTIVITY_MAX_SPAN_MS)
  .extend({ step: z.enum(RECORDING_STEPS).optional() })
recordingBucketSchema = z.object({
  startMs, endMs,                       // bucket (or segment) bounds
  segmentId: dbIdSchema.nullable(),     // set when step = segment
  summarised: z.boolean(),              // every segment of the bucket has facts
  tier: retentionTierSchema,            // highest tier in the bucket
  recordedMs, analysedMs, motionMs, dogMs, personMs, otherMs, movingMs, barkMs: countSchema,
  keptUntilMs: msSchema.nullable(),     // earliest; null = pinned with no end
  keptBy: z.enum(KEPT_BY),
})
recordingActivitySchema = z.object({
  cameraId, step: z.enum(RECORDING_STEPS),
  profile: retentionProfileSchema,
  guardTier: retentionTierSchema.nullable(),
  buckets: z.array(recordingBucketSchema),
})

windowSummaryQuerySchema  = timeRangeQuerySchema(WINDOW_SUMMARY_MAX_SPAN_MS)
  .extend({ cameraId: cameraIdSchema.optional() })
windowSummarySchema = z.object({
  fromMs, toMs, cameraId: cameraIdSchema.nullable(),
  recording: { recordedMs, analysedMs, motionMs, activeMs, quietMs, unsummarisedMs,
               tierMs: z.object({quiet, motion, active, dog, pinned}) },
  dogs: z.array({ dogKey: dogKeySchema, visibleMs, firstMs, lastMs }),
  people: { visibleMs, tracks }, otherAnimals: { visibleMs },
  barks: { episodes, totalMs, longest: z.array({ episodeId, cameraId, startMs, durationMs, kind }) },
  behaviours: z.array({ dogId: dbIdSchema.nullable(), kind: behaviourKindSchema, count, totalMs, firstStartMs }),
  captions: z.array(captionHitSchema),   // from captions.ts (2.2)
  captionCount: countSchema,
})

recordingDaysQuerySchema = z.object({ days: 1..31 default 7, cameraId optional })
recordingDaysSchema = z.object({ timezone, days: z.array({ day, cameraId, recordedMs, analysedMs,
  motionMs, dogMs, personMs, barkMs, unsummarisedMs, tierMs }) })

summaryRoutes = defineRoutes({
  recording: GET /api/summaries/cameras/:cameraId/recording  (query recordingActivityQuerySchema)
  window:    GET /api/summaries/window
  days:      GET /api/summaries/recording-days
  digest:    GET /api/summaries/digest                        (section 3)
})
```
Paths sit under `/api/summaries` because `/api/recordings/:cameraId/...` would let a static
segment shadow a camera id.

### 1.4 Web
- **Timeline tint.** `Scrubber` gets `recording?: RecordingActivity | null` and draws a 4 px band
  under the segment bar, coloured by tier with the colours and labels the storage page already
  uses (today a map in `pages/storage/index.tsx`; S5 moves it to `pages/storage/tier-style.ts`
  so the timeline, drawers and storage share it; hatched when not summarised). Query
  `["recordings", cameraId, "activity", from, to]` (so `segment.indexed` refreshes it),
  `staleTime` 60 s. Pure math in `timeline-recording-math.ts` (bucket to x range, tier colour).
- **"This hour" sheet.** A button beside the player controls opens a `Sheet` with the window
  summary of the playhead's hour on this camera: one line of recording facts ("52 min recorded,
  41 analysed, movement 6 min, active 3 min"), dogs (hidden key shows "A dog (blind review)"),
  barks (each opens the bark drawer), behaviours, captions (text, model, prompt version, time,
  "can be wrong"), and "Kept until 12 Jan (dog footage)". Previous/next hour arrows.
- **Marker tap.** Still seeks; it also shows an inline `MomentCard` under the player with the
  track's or bark's caption (`CaptionBlock`, which already handles blind subjects) and an "Open
  in events" link. No new fetch for rows without a caption.
- **Event views.** `EventDrawer` and `BarkDrawer` gain a `FootageLine`
  (`components/summaries/FootageLine.tsx`) from the recording endpoint with `step=segment` over
  the event: "Footage kept until 12 Jan (dog footage)", "Footage deleted" when no segment is
  left, "may go sooner: disk is low" when `guardTier` is set.
- **Storage.** A "Recording activity" card: `SegmentedControl` 7 / 30 days, per camera a row of
  day columns stacked by tier (inline SVG, a visually hidden table for screen readers), a line
  "Last 7 days: 22 h with activity, 140 h quiet", and the summariser backlog note.

## 2. Captions: search, filter, timeline, digest

### 2.1 FTS5 index (migration `packages/db/migrations/0006_captions_fts.sql`)
Hand-written like the ALTERs of 0005 (drizzle-kit does not model virtual tables); generate the
journal entry and a copied snapshot with `drizzle-kit generate --custom --name captions_fts`,
then fill the SQL. `strictify` only touches `CREATE TABLE`; the schema test lists
`pragma_table_list` rows of type `table`, and FTS5 tables are `virtual`/`shadow`, so neither
changes.
```sql
CREATE VIRTUAL TABLE `captions_fts` USING fts5(text, content='captions', content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2', prefix='2 3');
--> statement-breakpoint
CREATE TRIGGER `captions_fts_ai` AFTER INSERT ON `captions` BEGIN
  INSERT INTO captions_fts(rowid, text) VALUES (new.id, new.text); END;
--> statement-breakpoint
CREATE TRIGGER `captions_fts_ad` AFTER DELETE ON `captions` BEGIN
  INSERT INTO captions_fts(captions_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
--> statement-breakpoint
CREATE TRIGGER `captions_fts_au` AFTER UPDATE OF text ON `captions` BEGIN
  INSERT INTO captions_fts(captions_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO captions_fts(rowid, text) VALUES (new.id, new.text); END;
--> statement-breakpoint
INSERT INTO captions_fts(captions_fts) VALUES ('rebuild');
```
Captions are written by delete + insert (`vlm/index.ts`), pruned by `pruneOlderThan` and
deleted by the admin route: all go through the triggers. better-sqlite3 ships with FTS5.

### 2.2 Search contract (`packages/shared/src/api/captions.ts`)
```ts
export const CAPTION_SEARCH_MAX_LIMIT = 100; export const CAPTION_SEARCH_DEFAULT_LIMIT = 30;
captionSearchQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  cameraId, from, to (queryMs, optional),
  kind: vlmSubjectKindSchema.optional(),
  behaviour: z.enum(VLM_BEHAVIOURS).optional(),   // the VLM's score >= 0.5
  cursor: /^\d{1,16}~\d{1,16}$/ ("<startMs>~<id>") optional,
  limit,
})
captionHitSchema = captionSummarySchema.extend({ subjectKind, subjectId, cameraId, startMs, endMs,
  promptVersion, topBehaviour: z.enum(VLM_BEHAVIOURS).nullable() })
captionSearchSchema = z.object({ items: z.array(captionHitSchema), nextCursor: nullable })
captionRoutes.search: GET /api/captions/search
```
Server (`apps/server/src/vlm/search.ts`): `q` becomes a safe MATCH expression, never raw input:
NFKC, lower case, tokens `[\p{L}\p{N}]+` of 2+ characters, at most 8, each `"token"*`, joined
with AND. No tokens: no FTS clause (browse by filters). One statement:
`captions c WHERE c.id IN (SELECT rowid FROM captions_fts WHERE captions_fts MATCH @q) AND
NOT captionHeldOutSql(c.subject_kind, ...) AND filters AND (c.start_ms, c.id) < cursor ORDER BY
c.start_ms DESC, c.id DESC LIMIT n + 1`. `captionHeldOutSql` takes the kind as a JS value, so the
query runs once per kind (or a `CASE` over both predicates) and merges by (startMs, id). The route
works whatever the VLM state (it is an explicit search); held-out captions never match.

### 2.3 Freshness
New SSE event `{type: "caption.updated", subjectKind, subjectId, cameraId}` in
`packages/shared/src/api/events.ts`, emitted by `vlm/index.ts` after a caption is written or
deleted. The web invalidates `["captions"]` (covers `CaptionBlock` keys and search),
`["summaries"]` and `["stats", "digest"]`.

### 2.4 Web
- **Events, third tab "Captions"** (`?tab=captions&q=...&kind=&behaviour=&camera=&from=&to=`),
  always shown: existing captions stay searchable with the VLM off (off only stops generation;
  the empty state says captions are off when there are none). A `type=search` input (debounced 300 ms, written to the URL),
  `FilterChips` for kind (All / Dog events / Barks) and behaviour, the existing camera and day
  filters. Rows: time, camera, caption with matched tokens in `<mark>` (highlighting is a pure
  function over the same token rule, no HTML from the server), "model, prompt v3, 2 h ago".
  A row opens the existing track or bark drawer (`?track=` / `?episode=`) on this tab. Empty
  states: no captions yet; nothing matches. The Tracks and Barks tabs are untouched.
- Timeline and digest: see 1.4 and 3.5.

## 3. Daily digest

### 3.1 What it is
A server-built summary of one local day (stats timezone) for the household, each dog and each
camera, from data that already exists: `rollup_day` through `stats/queries.ts overview()` (dog
days, household, quality, baseline flags), the window summary per camera (recording facts,
barks, behaviours, notable captions), and the dogs and cameras tables for names. No new table:
computing a day is a handful of indexed queries.

### 3.2 Contract (in `summaries.ts`)
```ts
digestQuerySchema = z.object({ day: daySchema.optional() })   // default: today, stats timezone
digestSchema = z.object({
  day, timezone, partial: z.boolean(), builtMs: msSchema.nullable(),
  headline: z.string(), lines: z.array(z.string()).max(8),
  household: { barkEpisodes, barkMs, longestBout: boutSchema.nullable(), togetherMs, personMs, otherAnimalMs },
  dogs: z.array({ dogKey, line: z.string(), day: dogDaySchema, flags: { activeMs, restingMs, visibleMs, barkMs } (metricFlagsSchema),
                  behaviours: z.array({ kind, count, totalMs }) }),
  cameras: z.array({ cameraId, line: z.string(), recording: windowSummarySchema.shape.recording, quality: qualitySchema }),
  captions: z.array(captionHitSchema),        // notable, <= 5, whatever the VLM state
  quality: qualitySchema,
})
```
Structured fields let the UI link (dog days, events, timeline at a time); the text fields let
the notification and the cards share one wording.

### 3.3 Server (`apps/server/src/digest/`)
- `build.ts buildDigest(db, ctx, day, {captions})`: `overview(db, day, rc)`, then
  `windowSummary` per camera over `dayBounds(day, tz)` with a `setImmediate` between cameras,
  then the household notable captions (3.4). Dog behaviours come from the per-camera window
  summaries merged by dog id (unknown dog id stays its own "a dog" row).
- `text.ts` (pure): `digestText(facts, names, tz, nowMs)` returns headline, lines and the dog
  and camera lines. Examples:
  - headline: "So far today: 2 dogs seen, 3 h 10 min active, 4 bark episodes (longest 2 min at 14:05)." / "Yesterday: ...".
  - dog: "Dog A: active 1 h 50 min (more than usual), rested 6 h, ate twice, dug once, barked 3 times."
  - camera: "Garden: 14 h recorded, 2 h 10 min with movement, 35 min with a dog."
  - caption: "14:05 Garden: a dog digs near the fence (VLM, can be wrong)."
  - hidden: "Some sightings are hidden during a blind review." (dog key -2: never a name)
  - quality: "Coverage was partial (analysed 62 % of the day): numbers may be low."
  Flag words come from the existing `metricFlags` states (high, low); "once / twice / N times".
- `index.ts createDigest(deps)`: the route handler and the evening task. The task runs every
  minute and fires once per day when the stats-timezone hour reaches `stats.digestHour`
  (default 20) and `notify.dailyDigest` is on (default **off**):
  `notify({kind: "daily_digest", cameraId: null, title: "Today in brief", body: headline +
  lines (<= 2000 chars), dedupeKey: "digest:<day>", dedupeWindowMs: 20 h, rateLimit: {max: 1,
  windowMs: 20 h}, priority: 2})`. `notify/policy.ts toggleFor("daily_digest") = "dailyDigest"`.
- Settings: `notifyTogglesSchema.dailyDigest: z.boolean().default(false)`,
  `statsSettingsSchema.digestHour: int 0..23 default 20` (with its patch and merge entries),
  `notificationKindSchema` gains `daily_digest` (the `notifications.kind` column has no CHECK).

### 3.4 Notable captions (deterministic)
Visible captions (not held out) whose subject starts in the window. Score: bark +2; a VLM
behaviour score >= 0.6, +2; overlaps a behaviour segment of the same track, +1; plus
`min(1, durationMs / 10 min)`. Order by score desc, startMs asc, id asc; at most 2 per camera,
5 in all. Selection never removes anything else from the digest: every bark is still counted.

### 3.5 Web
- **Home**: `DigestCards` above `TodayCards`: "Today so far" (headline, up to 3 lines, one chip
  per dog) and "Yesterday" (headline, a "Read" link), each linking to `/digest/$day`. Query
  `["stats", "digest", day]` (so `stats.updated`, every 10 min for today, refreshes it), plain
  text, no chart code: safe for the eager chunk.
- **`/digest/$day`** (lazy route, `pages/digest/`): day arrows, household card, a card per dog
  (grey card "Hidden during blind review" for key -2), a card per camera (recording facts and
  "Open timeline at ..."), "Notable moments" (captions with links to the drawers), barks (longest
  bouts link to the bark drawer). `MiniBars` for the hourly strip from the existing
  `statsDaysQuery`. Nav: "Daily digest" in the More sheet (group Overview).
- **Settings**: Notifications card toggle "Evening digest" (off) and an hour select.

## 4. Performance (30+ days)

| Call | Work | Budget and test |
| --- | --- | --- |
| recording activity, 24 h, 1 camera | 1 440 segment rows by index, PK joins, scoped dog table of that camera and day | < 50 ms |
| window summary, 1 h | tens of rows | < 20 ms |
| window summary / digest, 1 day, 4 cameras | per camera: 1 440 facts, tracks, episodes, behaviour segments; overview reads 1 rollup day | < 150 ms total, each step < 60 ms between yields |
| recording days, 30 days x 4 cameras (172 800 rows) | one statement per day, yields between | each day < 50 ms; closed days cached 10 min |
| caption search | FTS MATCH plus time order; 50 000 captions | < 50 ms; the FTS term is non-index-driving (`+id IN (...)`) so SQLite walks `captions_start` newest first and runs the held-out check only until the page is full; span lookups have a lower bound from the span length CHECKs (`test/vlm/search-perf.test.ts`) |

`apps/server/test/summaries/perf.test.ts` seeds 4 cameras x 30 days of 60 s segments with
facts (the fixture of `test/retention/perf.test.ts`) and asserts that no call blocks the event
loop for more than 200 ms, and that the unscoped retention ranks are unchanged.
`test/digest/perf.test.ts` (a busy day x 4 cameras, buildDigest and GET digest) and
`test/vlm/search-perf.test.ts` (50 000 captions, a 2-letter prefix, deep pages) hold the same
200 ms limit and run in seconds. Do not add a
correlated EXISTS over tracks per segment (review R6 of retention); the dog policy stays one probe
of the temp table.

Existing indexes suffice: `recording_segments` (camera, start), `segment_activity` PK and
`(camera_id, start_ms)`, `captions_camera_start` / `captions_start`, `behaviour_segments_*_start`,
`bark_episodes` camera/start, `rollup_day` PK. Only the FTS table is new.

## 5. Tests
- db: migration applies on a 0005 database with captions; `rebuild` indexes existing rows;
  insert, regenerate (delete + insert), prune and delete keep `integrity-check` clean.
- shared: schemas parse examples; `step` defaults; digest settings defaults and patch merge.
- server recording: tiers equal `guardOrder` ranks; keptUntil per rule (continuous, mode, dog,
  pinned with and without `retain_until_ms`); buckets take the max tier and min keptUntil;
  unsummarised segments rank as motion and say so.
- server window and digest: a dog track starting in a held-out span counts as key -2 and no name
  appears in any text; a held-out caption is never notable; a bark in held-out audio time is
  still counted and listed (caption absent); rejected and not_dog episodes follow the stats
  rule; with the VLM off existing captions are still served (nothing new is generated); text snapshots for "Dog A"/"Dog B";
  digest notification off by default, fires once at the hour, dedupe and rate limit hold.
- server search: token builder (quotes, operators and `NEAR(` in input are inert), held-out
  text never matches, cursor paging stable, filters by kind/behaviour/camera/time.
- web: Scrubber tint math; hour sheet hides dog names for key -2; FootageLine states; storage
  card bars; captions tab URL round trip, highlight function, row opens the right drawer; Home
  digest cards; `/digest/$day` blind card and links; nav and settings toggles.

## 6. Risks
- `retention/tiers.ts` is perf-critical and reviewed: the scope is additive and covered by the
  rank equality test; the unscoped SQL text must stay identical.
- Window summary and stats can disagree for today (rollup every 10 min, window live): the
  digest takes dog numbers from the rollup only and per-camera facts from the window, and says
  "so far".
- `keptUntil` is the age rule; the guard may delete earlier. The UI states this when
  `guardTier` is set.
- Activity lanes (`/api/activity/cameras/:id/lanes`) return raw dog ids and rely on the web for
  blindness; the new hour sheet does not use them for identity, it uses the server's dog keys.
- Resolved: existing captions are shown whatever the VLM state; turning the VLM off only stops
  generation (coordinator decision). Held-out captions stay hidden.
- A digest narrative written by the VLM: superseded by section 8.6 (optional, text only, off by
  default; the deterministic text stays the source of truth).

## 7. Task breakdown

| # | Task | Role | Depends | Files |
| --- | --- | --- | --- | --- |
| S1 | Contracts and FTS migration | coder | - | `packages/shared/src/api/summaries.ts` (new), `packages/shared/src/api/index.ts`, `packages/shared/src/api/captions.ts`, `packages/shared/src/api/events.ts`, `packages/shared/src/api/system.ts`, `packages/shared/src/api/stats.ts`, `packages/db/migrations/0006_captions_fts.sql` (new), `packages/db/migrations/meta/_journal.json`, `packages/db/migrations/meta/0006_snapshot.json` (new), `packages/db/test/captions-fts.test.ts` (new), `packages/shared/test/summaries.test.ts` (new) |
| S2 | Server recording activity, window summary, recording days | coder | S1 | `apps/server/src/retention/tiers.ts` (scoped dog spans only), `apps/server/src/stats/sources.ts` (add `dogTrackSpansIn`), `apps/server/src/summaries/{recording,window,days,routes,index}.ts` (new), `apps/server/src/http/server.ts`, `apps/server/test/summaries/{recording,window,days,perf}.test.ts` (new) |
| S3 | Server caption search and caption.updated | coder | S1 | `apps/server/src/vlm/search.ts` (new), `apps/server/src/vlm/routes.ts`, `apps/server/src/vlm/index.ts` (emit only), `apps/server/test/vlm/search.test.ts` (new) |
| S4 | Server digest and evening notification | coder | S1, S2 | `apps/server/src/digest/{build,text,index}.ts` (new), `apps/server/src/summaries/routes.ts` (add the digest route), `apps/server/src/services.ts`, `apps/server/src/notify/policy.ts`, `apps/server/test/digest/{text,build,notify}.test.ts` (new) |
| S5 | Web recording activity (timeline, drawers, storage) | coder | S1 | `apps/web/src/pages/timeline/{index.tsx,Scrubber.tsx,queries.ts,Timeline.module.css}`, `apps/web/src/pages/timeline/{timeline-recording-math.ts,HourSheet.tsx,MomentCard.tsx}` (new), `apps/web/src/components/summaries/FootageLine.tsx` (new), `apps/web/src/pages/events/EventDrawer.tsx`, `apps/web/src/pages/events/barks/BarkDrawer.tsx`, `apps/web/src/pages/storage/{index.tsx,Storage.module.css}`, `apps/web/src/pages/storage/{RecordingActivityCard.tsx,tier-style.ts}` (new), `apps/web/test/recording-activity.test.tsx` (new) |
| S6 | Web caption search tab and SSE | coder | S1 | `apps/web/src/pages/events/{index.tsx,filters.ts,queries.ts,Events.module.css}`, `apps/web/src/pages/events/{CaptionsTab.tsx,caption-search-math.ts}` (new), `apps/web/src/api/events.ts`, `apps/web/src/api/keys.ts`, `apps/web/test/caption-search.test.tsx` (new) |
| S7 | Web digest (Home cards, /digest page, settings) | coder | S1 | `apps/web/src/pages/home/{index.tsx,Home.module.css}`, `apps/web/src/pages/home/DigestCards.tsx` (new), `apps/web/src/pages/digest/{index.tsx,DigestPage.tsx,digest-math.ts,queries.ts,Digest.module.css}` (new), `apps/web/src/router.tsx`, `apps/web/src/components/nav/nav-items.ts`, `apps/web/src/pages/settings/{index.tsx,StatsFields.tsx}`, `apps/web/test/digest.test.tsx` (new), `apps/web/test/home-page.test.tsx`, `apps/web/test/shell.test.tsx` |

Overlap: S2 and S4 both touch `summaries/routes.ts` (S4 runs after S2). Web tasks keep their
query keys in their own `queries.ts` under the literal prefixes above; only S6 edits
`api/keys.ts` and `api/events.ts`. S5 and S6 both work in `pages/events/` but on different files
(drawers vs list/tabs). S2, S3, S5, S6 and S7 can run in parallel once S1 lands; then a
reviewer pass over held-out handling, perf and CSP.

## 8. Addendum: caption and summary providers (local, Google Gemini, off)

Swarm run 20261207-ec5d04, task #240, 2026-12-07. The user asked for "something like Google
Gemini", shown in the web app: local first on the Mac, and on machines that cannot run the local
model (a Linux PC) captions come from Gemini. Gemini facts below were checked on 2026-12-07 against
the official Gemini API docs (ai.google.dev: models, image understanding, structured output,
generateContent reference, pricing, rate limits, troubleshooting).

### 8.1 Rules (coordinator memory `cloud-caption-provider`)
| Rule | How it is met |
| --- | --- |
| Provider is `local`, `gemini` or `off` | `Settings.vlm.provider`. Captions run only when `vlm.enabled && provider !== "off"` (`captionsOn()` in shared, used by every caller that reads `vlmSettings().enabled` today). |
| Local is the default on macOS arm64, off elsewhere | `vlm/platform.ts` (8.5) decides the default of `provider` when the stored settings have none. `enabled` keeps its phase 6 default `false`, so no install changes behaviour by upgrading. |
| Gemini is opt-in only | Choosing `gemini` needs a stored privacy acknowledgement (8.7) and a key file. No default, migration or error path ever sets it. |
| Key only in the secrets file | `<data_dir>/secrets/gemini-api-key` (path configurable), mode 0600 enforced like the cameras file. Never in yaml, settings, the database, a URL, argv, an env var of a child process or a log line; added to `Secrets` for redaction. The API reports `keySet: boolean` only. |
| Never a silent cloud fallback | No code path moves a job from one provider to another. A local failure leaves jobs queued and the state `failed`; a Gemini failure does the same with its own state. Switching provider is a user action (audited). |
| Held-out spans never sent | Right before each cloud call `isCaptionHeldOut(kind, camera, start, end)` is re-checked; held-out jobs are skipped with reason `held_out` and no frame is read. Digest prose input is built from the blind-safe digest text (8.6). |
| Same per-hour limits plus a daily cap | `maxJobsPerHour` applies to both providers; Gemini also has `gemini.maxCallsPerDay` (rolling 24 h, counted from `vlm_jobs.provider = 'gemini'` started rows plus prose calls). At the cap the state is `daily_cap` and jobs wait. |
| Provider shown everywhere | Settings, `/api/vlm/status`, the health row and every caption (`provider`, `model`) and the digest prose label. |
| Digest prose is text only | 8.6: the provider gets placeholder text, never frames, never names. |

### 8.2 Provider interface (`apps/server/src/vlm/providers/`)
```ts
// types.ts
export type ProviderId = "local" | "gemini";
export interface CaptionRequest { kind: VlmSubjectKind; frames: readonly Buffer[]; signal: AbortSignal }
export interface ProviderAnswer {
  answer: Answer;                    // prompt.ts parse result (text, behaviours, dogsVisible)
  model: string;                     // stored in captions.model
  modelSha256: string | null;        // local: the GGUF hash; gemini: null
  latencyMs: number;
  usage: { inputTokens: number; outputTokens: number } | null;  // gemini usageMetadata
  bytesSent: number;                 // request body bytes (0 for local: loopback)
}
export interface CaptionProvider {
  readonly id: ProviderId;
  /** For status/health: off | no_model | no_key | idle | starting | ready | backoff | failed | auth_failed | daily_cap | cloud_disabled. */
  state(): { state: VlmState; reason: string | null; sinceMs: number };
  /** ready: run now; busy: defer (attempts restored); unavailable: leave queued, no attempt used. */
  prepare(signal: AbortSignal): Promise<"ready" | "busy" | "unavailable">;
  caption(req: CaptionRequest): Promise<ProviderAnswer>;
  /** Text-only completion for digest prose (8.6); JSON {prose} answer. */
  prose(input: string, signal: AbortSignal): Promise<{ text: string; model: string; usage: ProviderAnswer["usage"]; bytesSent: number }>;
  /** Connection test with a synthetic 64x64 grey JPEG (never footage). */
  test(signal: AbortSignal): Promise<VlmTestResult>;
  onIdle(): void;                    // local: idle stop; gemini: no-op
  stop(): Promise<void>;
}
// errors.ts: ProviderBusyError (defer, attempts restored), ProviderRejectedError (job failed, no
// retry), ProviderAuthError (provider -> auth_failed, queue paused), ProviderBlockedError (job
// skipped "blocked"), ProviderAnswerError (bad JSON / truncated: counts as an attempt).
```
- `local.ts LocalProvider`: today's `server.ts` (LlamaServer supervisor), `client.ts` (loopback
  only) and `prompt.ts chatRequest` moved behind the interface with no behaviour change: lazy
  start, idle stop, 503 = busy, sha256 checks, `no_model`. Prose uses the same
  `/v1/chat/completions` with a text-only message and a `{prose}` JSON schema.
- `gemini.ts GeminiProvider` + `gemini-http.ts` (8.3, 8.4).
- `vlm/index.ts` keeps the queue (one job at a time, `vlm_jobs`, retry, footage wait, frames,
  prune) and calls `providers[settings.provider]`. The load-average and daemon-EP deferral only
  applies to `local` (Gemini does not load the Mac). Changing `provider` aborts an in-flight job
  (AbortController; the job returns to `queued`, attempts restored), stops the local server when
  leaving `local`, and resets `failed` / `auth_failed`.
- `prompt.ts`: `promptText(kind, n)` and `ANSWER_SCHEMA` stay shared; `parseAnswer` becomes
  `parseAnswerText(content: string)` used by both; `chatRequest` (local) and `geminiRequest`
  (gemini) build the bodies. `PROMPT_VERSION` stays 1 (same prompt and schema).

### 8.3 Gemini API
- **Model.** Default `gemini-3.5-flash-lite` (stable, July 2026; the docs' "low-latency,
  cost-effective multimodal model" for high-volume extraction; image input, structured outputs and
  thinking supported; Standard paid tier $0.30 per 1M input tokens, $2.50 per 1M output tokens).
  The docs name it with `gemini-4-hydrogen` as the models for new projects; Hydrogen (stable,
  $1.50 / $7.50, default thinking `high`) is the allowed upgrade. The setting accepts any id
  matching `^gemini-[a-z0-9][a-z0-9.-]{0,62}$` because Google retires ids (2.5 Flash now routes to
  3.5 Flash-Lite); never `-latest` aliases by default (they hot-swap).
- **Endpoint.** `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`,
  headers `x-goog-api-key: <key>` and `content-type: application/json`. The key is never a `?key=`
  query parameter. (The docs also show the newer Interactions API, `/v1beta/interactions` with an
  `Api-Revision` header; generateContent is the documented, stable REST surface and is enough
  here. Revisit if Google deprecates it.)
- **Body.**
  ```json
  { "contents": [{ "role": "user", "parts": [
      { "inlineData": { "mimeType": "image/jpeg", "data": "<base64>" } }, "... 4-6 frames ...",
      { "text": "<promptText(kind, n)>" } ] }],
    "generationConfig": {
      "responseMimeType": "application/json",
      "responseJsonSchema": ANSWER_SCHEMA,
      "maxOutputTokens": 1024,
      "thinkingConfig": { "thinkingLevel": "LOW" },
      "mediaResolution": "MEDIA_RESOLUTION_MEDIUM" } }
  ```
  No temperature override (Gemini 3+ models are tuned for the default), no tools, no grounding, no
  File API upload (frames are inline; the request limit is 20 MB, ours is a few hundred KB; the
  client refuses bodies over 4 MB). `mediaResolution` low (64 tokens/image) or medium (256) is a
  setting; medium is the default.
- **Frames.** The same `frames.ts` extractor and crop (dog boxes + 30 %, 448 px long side, 4-6
  JPEGs). For Gemini a bark without a track (whole frame, may show people or the street) is not
  sent unless `gemini.sendWholeFrames` is on (default off): the job is skipped `no_crop`.
- **Answer.** First candidate, text of the parts without `thought: true`, joined, then
  `parseAnswerText`. `promptFeedback.blockReason` or `finishReason` in SAFETY / PROHIBITED_CONTENT
  / SPII / BLOCKLIST / OTHER: `ProviderBlockedError` (skipped `blocked`). `MAX_TOKENS` or invalid
  JSON: `ProviderAnswerError`. `captions.model` = the configured id; `modelVersion` from the
  response goes to the audit row only.
- **Timeouts and retries.** 30 s per HTTP call (`vlm.gemini.timeout_s`), inside the 120 s job
  timeout. Transient (network error, 408, 429, 500, 502, 503, 504): up to 2 in-call retries with
  exponential backoff 2 s, 4 s plus jitter, honouring `Retry-After` / `RetryInfo` up to 30 s; then
  `ProviderBusyError` (job back to queued, attempts restored) and the provider in `backoff` for
  5 min (doubling to 60 min while it repeats). 400: `ProviderRejectedError` (job failed
  `provider_rejected`). 401 / 403 (bad, leaked or blocked key, project denied) and 402 (billing):
  `ProviderAuthError`: state `auth_failed`, queue paused, one `vlm_failed` notification (dedupe
  key `vlm_failed:gemini`, 24 h); cleared by a passing test or a provider change. Reason strings
  are fixed text (never the response body, never the key).
- **Cost.** At medium resolution a 6-frame caption is about 6 x 256 + ~250 prompt tokens in and
  ~150-400 out including thinking, roughly $0.001-0.002 on Flash-Lite paid rates. Defaults:
  `maxJobsPerHour` 20 (existing), `gemini.maxCallsPerDay` 200 (1..2000). Status shows calls and
  tokens of the last 24 h (summed from the audit rows); the UI shows the cap, not a price (prices
  change). Google's own per-project RPM/RPD limits surface as 429s and are handled above.

### 8.4 Egress safety
- One host: `gemini-http.ts` builds every URL from the constant origin
  `https://generativelanguage.googleapis.com`; the model id is validated by the regex before it
  enters the path; `redirect: "error"`; TLS verification is Node's default (never disabled);
  no proxy support. The production code has no configurable base URL: tests inject a `fetch`.
- Only the chosen frames (4-6 cropped JPEGs, 448 px) and the fixed prompt are sent: no video, no
  audio, no camera names, no dog names, no timestamps, no ids. Frames are read from the tmp dir and
  deleted after the call as today.
- Audit row per cloud call (`writeAudit`, actor `system`): action `vlm.cloud_call` (or
  `vlm.cloud_prose`, `vlm.test`), detail `{provider, model, modelVersion, jobId, subjectKind,
  subjectId, frames, bytesSent, httpStatus, outcome, inputTokens, outputTokens, latencyMs}`: ids,
  counts and bytes only, never text, frames or the key.
- Kill switches: (1) settings `provider` off/local (admin, audited, aborts in flight); (2) host
  config `vlm.gemini.allow: false` refuses `gemini` with state `cloud_disabled`, whatever the
  settings say (for a host owner who wants it impossible from the web); (3) removing the key file
  gives `no_key` at the next call (the file is re-read, cached by mtime).
- `scripts/check-private.mjs` gains the Google key shape (`AIza[0-9A-Za-z_-]{35}`) so a key can
  never be committed to this public repo; docs and tests use `test-key-not-real`.

### 8.5 Platform detection (`apps/server/src/vlm/platform.ts`)
`localVlmSupport(): { supported: boolean; reason: string | null }`: supported when
`process.platform === "darwin" && process.arch === "arm64"` (an x64 Node under Rosetta reports
`x64`, so it is excluded, as are Intel Macs and Linux). The supported flag only picks the default
and the UI hint: on another platform `local` stays selectable and works if a llama-server binary
and model pass the existing checks (`no_model` otherwise). `config.ts` fills a missing
`vlm.provider` in stored settings with `supported ? "local" : "off"`; it never writes `gemini`.

### 8.6 Digest prose (optional, text only)
- `vlm.digestProse` (default false). When on and captions are on, `digest/prose.ts` sends the
  deterministic digest text (headline, lines, dog and camera lines; built by `text.ts`, already
  blind-safe) to the active provider with names replaced by placeholders (`[DOG1]`, `[CAM1]`; the
  hidden key -2 is already "a dog"). The answer (`{prose}` JSON, <= 600 characters) is accepted
  only if every placeholder it uses is known and it has no URL; placeholders are mapped back. Any
  failure keeps the deterministic text; prose never replaces facts or numbers in the UI.
- Generated for closed days (on first request and at the evening task for today, at most once per
  day and provider), stored in `digest_prose` (8.8), counted against the Gemini daily cap. The
  notification body stays deterministic. GET digest never waits for the prose: it starts it in
  the background and answers the facts at once with `prose: null`; the web picks the prose up on
  `caption.updated` / `stats.updated` refetches, and the Home "Yesterday" card asks once more
  about 10 s later (`DigestCards.tsx prosePollMs`).

### 8.7 Web
- **Settings, "Auto captions" card** (`VlmFields.tsx`): `SegmentedControl` Off / Local /
  Google Gemini. When `localSupported` is false a warning says Local is not supported on this
  machine; Local stays selectable (a host with a working llama-server can use it) and the server
  reports its state. Choosing Gemini opens a `Sheet` privacy notice before any
  PATCH: what is sent (4-6 cropped still frames per dog event and a fixed prompt; never video,
  audio, names or places; digest prose sends placeholder text only), where (Google's Gemini API),
  that on Google's free tier content is used to improve Google's products while on the paid tier
  it is not (per Google's pricing page; recommend a paid-tier key), the daily cap, and how to
  remove it. "I understand, use Gemini" sends `{provider: "gemini", geminiAcknowledge: true}`.
- Key status line "API key: set / not set" with the file location relative to the data folder
  (no absolute host path), never a key field. "Test connection" button (POST `/api/vlm/test`,
  shows ok / reason / latency). Model input (default `gemini-3.5-flash-lite`), daily cap, image
  detail (low/medium), "Send whole frames for barks without a dog box" (off), "Digest in prose"
  (off). Calls and tokens today from status.
- **Labels.** One `captionSourceLabel({provider, model})` in `components/captions/caption-math.ts`
  (re-exported by `pages/events/caption-search-math.ts`): "Local · qwen3-vl-2b-instruct-q4_k_m"
  or "Gemini · gemini-3.5-flash-lite" ("Local", not "This Mac": it also runs on non-Mac hosts),
  used by `CaptionBlock`, the feed caption, the captions tab rows, the hour sheet, settings,
  health and the digest (prose: "Written by Gemini · gemini-3.5-flash-lite, can be wrong").
- Health page row "Auto captions" shows the provider and its state.

### 8.8 Contract, settings and schema changes (go into S1)
`packages/db` (migration 0006, still uncommitted, so it goes there, **before** the FTS statements):
- `captions`: add `provider TEXT NOT NULL DEFAULT 'local'` with CHECK `provider IN ('local',
  'gemini')`; `model_sha256` becomes nullable with CHECK `(provider = 'local' AND <isSha256>) OR
  (provider = 'gemini' AND model_sha256 IS NULL)`. SQLite cannot alter a CHECK, so this is the
  drizzle table rebuild (`__new_captions`, copy, drop, rename, recreate `captions_subject`,
  `captions_camera_start`, `captions_start`); `migrate.ts` already runs with foreign keys off.
  The FTS table, triggers and `rebuild` come after it. Existing rows get `local`.
- `vlm_jobs`: `ALTER TABLE ADD provider TEXT` nullable, CHECK `provider IS NULL OR provider IN
  ('local','gemini')`; set when a job starts. New index `vlm_jobs_provider_started (provider,
  started_ms)` for the daily cap.
- New STRICT table `digest_prose (day TEXT NOT NULL, provider TEXT NOT NULL CHECK IN
  ('local','gemini'), model TEXT NOT NULL (1..MODEL_NAME_MAX), text TEXT NOT NULL (1..600),
  created_ms INTEGER NOT NULL, PRIMARY KEY (day, provider))`, pruned with the stats rollups.
- `schema.ts` mirrors all three; snapshot `0006_snapshot.json` updated so `drizzle-kit generate`
  reports no changes; `captions-fts.test.ts` also asserts the rebuild keeps rows, defaults them
  to `local`, and the CHECK rejects a gemini row with a hash and a local row without.

`packages/shared/src/api/captions.ts`:
- `CAPTION_PROVIDERS = ["local", "gemini"] as const`, `captionProviderSchema`.
- `captionSummarySchema` gains `provider: captionProviderSchema` (so `captionHitSchema` has it).
- `captionSchema.modelSha256` becomes `sha256.nullable()`.
- `vlmJobSchema` gains `provider: captionProviderSchema.nullable()`.

`packages/shared/src/api/vlm.ts`:
- `VLM_PROVIDERS = ["local", "gemini", "off"] as const`, `vlmProviderSchema`.
- `VLM_STATES` gains `no_key`, `auth_failed`, `daily_cap`, `cloud_disabled`.
- `GEMINI_DEFAULT_MODEL = "gemini-3.5-flash-lite"`, `geminiModelSchema` (regex above),
  `GEMINI_MEDIA_RESOLUTIONS = ["low", "medium"]`.
- `vlmSettingsSchema` gains `provider: vlmProviderSchema`, `digestProse: z.boolean()`,
  `gemini: z.object({ model: geminiModelSchema, maxCallsPerDay: int 1..2000,
  mediaResolution: enum, sendWholeFrames: z.boolean(), acknowledgedMs: msSchema.nullable() })`.
- `defaultVlmSettings({ localSupported }: { localSupported: boolean })`: provider `local` or `off`,
  digestProse false, gemini `{model: default, maxCallsPerDay: 200, mediaResolution: "medium",
  sendWholeFrames: false, acknowledgedMs: null}`. `captionsOn(s) = s.enabled && s.provider !== "off"`.
- `vlmSettingsPatchSchema` gains `provider`, `digestProse`, `geminiAcknowledge: z.literal(true)`
  and `gemini: strictObject({model, maxCallsPerDay, mediaResolution, sendWholeFrames}).partial()`
  (no `acknowledgedMs`: the server stamps it). `mergeVlmSettings` merges `gemini` one level deep.
  The server answers 409 `gemini_not_acknowledged` when the result has provider `gemini` and
  `acknowledgedMs` null.
- `vlmStatusSchema`: `provider: vlmProviderSchema`, `localSupported: z.boolean()`,
  `model: {name, sha256: nullable}` (nullable as today), and `gemini: { allowed: boolean, keySet:
  boolean, calls24h: count, cap: count, inputTokens24h: count, outputTokens24h: count,
  backoffUntilMs: ms nullable }`.
- New route `test: POST /api/vlm/test` (admin, audited `vlm.test`, limited to 10 per hour), body
  `strictObject({ provider: z.enum(CAPTION_PROVIDERS).optional() })`, response `vlmTestResultSchema
  = { ok: boolean, provider, model: string, latencyMs: count.nullable(), reason: z.enum(["ok",
  "no_key", "auth_failed", "rate_limited", "unavailable", "bad_answer", "cloud_disabled",
  "no_model", "timeout"]) }`.

`packages/shared/src/api/summaries.ts` (new in S1): `digestSchema` gains `prose:
z.object({ text: z.string().max(600), provider: captionProviderSchema, model: z.string(),
createdMs: msSchema }).nullable()`.

`packages/shared/src/server-config.ts`: `vlm.gemini: strictObject({ allow: boolean default true,
api_key_file: pathValue.optional() /* default <data_dir>/secrets/gemini-api-key */, timeout_s:
int 5..120 default 30 }).prefault({})`; `ServerConfig.vlm.gemini.api_key_file` resolved;
`ServerDataPaths.secretsDir = <data_dir>/secrets`. Export `GEMINI_KEY_FILE = "secrets/gemini-api-key"`.

`packages/shared/src/api/system.ts`: no new notification kind (`vlm_failed` with dedupe key per
provider); the health row reason text names the provider.

### 8.9 Tests (no real Gemini call in CI)
- `apps/server/test/vlm/fake-gemini-server.ts`: an HTTP server on 127.0.0.1 that implements
  `POST /v1beta/models/:model:generateContent`, records requests and plays scripted answers: ok,
  ok with thought parts, 429 with `Retry-After`, 503 then ok, 400, 403, prompt blocked, finish
  SAFETY, MAX_TOKENS, malformed JSON, a slow answer past the timeout. Tests inject a `fetch` that
  rewrites the fixed origin to the fake; the injected fetch throws for any other host, so a test
  that would reach Google fails.
- Assertions: key only in `x-goog-api-key` (not URL, not logs: logger capture grep), body has
  4-6 `inlineData` JPEG parts plus the prompt and nothing else (no names, camera ids, times),
  `redirect` refused, model regex, body cap; error mapping and retries per 8.3; held-out jobs never
  reach the fake; `sendWholeFrames` off skips trackless barks; daily cap and hourly limit; audit
  rows carry only the listed fields; no fallback (Gemini failure leaves jobs queued, local never
  started, and vice versa); provider switch aborts in flight; `cloud_disabled` and `no_key`; key
  file mode 0644 refused; `captionsOn()` gates generation only (lists and search keep serving
  existing captions with the VLM off).
- `platform.test.ts` (inject platform/arch), settings defaults per platform and stored settings
  without `provider`; shared schema tests for the patch (acknowledge, nested gemini merge).
- Digest prose: placeholder mapping, rejection of unknown placeholders or URLs, fallback to the
  deterministic text, cap accounting.
- Web: provider picker never PATCHes `gemini` before the notice is accepted, key status, test
  button states, `captionSourceLabel` on every caption surface.
- A manual REAL check (tester, on the user's machine, with the user's own key, opt-in): one test
  call and one backfilled caption; results file holds numbers only.

### 8.10 Risks
- Google changes ids or prices often (2.5 models already route elsewhere): the model is a
  setting, the default is a stable id, and the test button shows a clear `provider_rejected`.
- `responseJsonSchema` may reject a keyword of `ANSWER_SCHEMA`; the fake cannot prove this, so
  the REAL check covers it, and `geminiRequest` uses only type, properties, required, minimum,
  maximum and maxLength.
- Free-tier keys allow Google to use the frames: stated in the notice; cannot be detected.
- The table rebuild in 0006 touches `captions` while S1 is mid-flight: S1 owns all of it, in one
  migration, rebuild first, FTS second.
- Two switches (`enabled`, `provider`): the web shows one picker that sets both; the server uses
  `captionsOn()` only, and only to decide whether to generate.

### 8.11 Task changes
| # | Change |
| --- | --- |
| S1 | Adds 8.8: captions rebuild + `provider`, nullable `model_sha256`, `vlm_jobs.provider` + index, `digest_prose`, schema.ts, snapshot; shared captions.ts, vlm.ts, summaries.ts (prose), server-config.ts (gemini block, secrets path). Extra files: `packages/db/src/schema.ts`, `packages/shared/src/api/vlm.ts`, `packages/shared/src/server-config.ts`, `packages/shared/test/vlm-providers.test.ts` (new). |
| S3 | Search selects `c.provider` into hits; reads do not gate on `captionsOn()` (existing captions are always searchable; VLM off only stops generation). Otherwise unchanged. |
| S4 | Adds `digest/prose.ts` (8.6), `digest_prose` read/write and prune, `prose` in the digest response; uses the provider through `services.vlm.prose()` from S8 (depends on S8). Tests `apps/server/test/digest/prose.test.ts`. |
| S7 | Digest page and Home card show the prose (labelled) under the facts when present; "Digest in prose" toggle lives in S9's card, not StatsFields. |
| **S8 (new)** | Server providers: `apps/server/src/vlm/providers/{types,errors,local,gemini,gemini-http}.ts`, `vlm/platform.ts`, `vlm/egress.ts` (audit + 24 h counts), refactor of `vlm/index.ts`, `vlm/prompt.ts`, `vlm/routes.ts` (test route, acknowledge stamping, 409s), `vlm/queries.ts` (provider column, daily count), `apps/server/src/secrets.ts` (key), `apps/server/src/config.ts` (provider default), `apps/server/src/health/*`, `config/server.example.yaml`, `deploy/install.sh` (`--gemini-key-file FILE`: copies to the secrets dir, 0600), `scripts/check-private.mjs` (+ test), tests `apps/server/test/vlm/{fake-gemini-server,gemini,providers,platform}.ts`. Depends S1, and S3 (both touch `vlm/index.ts` and `vlm/routes.ts`). |
| **S9 (new)** | Web providers: `apps/web/src/pages/settings/VlmFields.tsx` (+ `ProviderNotice.tsx` new), `apps/web/src/components/captions/{caption-math.ts,CaptionBlock.tsx}`, the feed caption, `apps/web/src/pages/events/CaptionsTab.tsx` label, health row, `apps/web/test/vlm-providers.test.tsx` (new). Depends S1, S6 (CaptionsTab), S8 (routes). |

Order: S1 (extended) -> S2, S3, S5, S6 in parallel -> S8 after S3 -> S4 after S2 and S8 -> S7,
S9 -> reviewer pass adds egress (one host, key handling, audit fields) to held-out, perf and CSP.

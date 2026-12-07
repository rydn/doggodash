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
| Captions are annotations | Shown with model, prompt version, time and the existing "can be wrong" note; they never filter or rank tracks or barks. As in the list embedding rule (#228), summaries embed captions only while `vlm.enabled`; with the VLM off no caption query runs. |
| Public repo | Fixtures use "Dog A"/"Dog B" and `fake-1`/`fake-2` cameras; no hosts or addresses in text or tests. Notification bodies hold dog and camera names only (runtime data), never URLs. |
| No extra network | Everything is local SQLite. No VLM calls are added: the digest text is deterministic (see 3.6). |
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
    or VLM condition;
  - behaviours: `listBehaviourSegments` grouped by (dogId, kind): count, totalMs, firstStartMs;
  - captions: up to 5 notable visible captions (3.4) and the visible caption count; `[]` and 0
    when `captions` is false.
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
  shown when the VLM is enabled. A `type=search` input (debounced 300 ms, written to the URL),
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
  captions: z.array(captionHitSchema),        // notable, <= 5, [] with the VLM off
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
| caption search | FTS MATCH plus time order; 50 000 captions | < 50 ms |

`apps/server/test/summaries/perf.test.ts` seeds 4 cameras x 30 days of 60 s segments with
facts (the fixture of `test/retention/perf.test.ts`) and asserts that no call blocks the event
loop for more than 200 ms, and that the unscoped retention ranks are unchanged. Do not add a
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
  rule; VLM off gives no captions and runs no caption query; text snapshots for "Dog A"/"Dog B";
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
- Captions only with the VLM on (consistent with #228). If the user wants old captions after
  turning the VLM off, flip one route flag; open question for the user.
- A digest narrative written by the VLM is out of scope: no extra VLM calls.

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

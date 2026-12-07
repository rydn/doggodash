# packages/db (`@doggodash/db`)

Drizzle schema, committed SQL migrations and backup helpers for the SQLite database
(better-sqlite3, drizzle-orm 0.45). Phase 1 tables: `cameras`, `camera_streams`,
`camera_presets`, `camera_pose_log`, `recording_segments`, `stream_health`, `users`,
`sessions`, `settings`, `audit_log`, `notifications`. Phase 2 analytics tables: `tracks`,
`track_samples`, `track_zones`, `zones`, `detection_settings`, `events_in`,
`analytics_coverage` (see [below](#analytics-tables-phase-2) and `src/schema.ts`).

## API

- `openDb(file) -> { sqlite, db, file }`: opens or creates the database. A new file gets
  `auto_vacuum=INCREMENTAL` before any table exists; every open sets `journal_mode=WAL`,
  `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, `temp_store=MEMORY`. The Node
  server is the only writer.
- `migrateWithBackup(handle, backupsDir)`: applies pending migrations from `migrations/`. Only
  when some are pending and the database already has tables, it first writes
  `backupsDir/pre-migrate-<YYYYMMDDTHHMMSSZ>.sqlite`. Foreign keys are off while migrating and
  `PRAGMA foreign_key_check` must be clean afterwards.
- `backupTo(handle, file)`: consistent online copy with `VACUUM INTO` (via `<file>.tmp` + rename).
- `pruneBackups(dir, policy?)`: keeps the newest 7 `nightly-YYYY-MM-DD.sqlite`, 4 more Sunday
  nightlies and the newest 5 `pre-migrate-*.sqlite`; other files are ignored.
  `nightlyBackupName(date)` / `preMigrateBackupName(date)` build the names.

## Conventions

- Every table is `STRICT`; column types are only INTEGER / REAL / TEXT / BLOB.
- Times are INTEGER UTC milliseconds with an `_ms` suffix; booleans are INTEGER 0/1 with a CHECK.
- `camera_id` is the camera's TEXT slug everywhere. FKs to `cameras` are RESTRICT (archived
  cameras keep their rows and footage until retention), except `camera_streams` and
  `detection_settings` (CASCADE).
- `__drizzle_migrations` is drizzle's own bookkeeping table and is not STRICT.

## Analytics tables (phase 2)

Migration `0001_analytics.sql` holds what the vision daemon (`dd-daemon`) reports. It only
creates tables and indexes, so a phase-1 database keeps its data (the pre-migration backup is
written as usual). `@doggodash/db` exports them as `tracks`, `trackSamples`, `trackZones`,
`zones`, `detectionSettings`, `eventsIn` and `analyticsCoverage`, with the value lists
`TRACK_CLASSES`, `TRACK_END_REASONS`, `THUMB_STATES`, `ZONE_KINDS` and `COVERAGE_STATES`.
Coordinates and sizes are normalised to 0..1 of the frame (CHECKed).

| Table | Holds | Rules |
|---|---|---|
| `tracks` | one tracked object: `uuid` (the daemon's track id, unique), `camera_id`, `class` (`dog`, `cat`, `person`, `bird`), `boot_id`, `preset_id` / `pose_log_id`, start, end and last-seen times, scores, the best detection's time and box, thumbnail path and state | open while `end_ms` is NULL; `end_ms` and `end_reason` are set together (CHECK); `boot_id` lets the server close out tracks a restarted daemon left open (`daemon_restart`) |
| `track_samples` | the track's box and score once a second (every 10 s while stationary) | deleted with the track |
| `track_zones` | zone visits: primary key `(track_id, zone_id, enter_ms)`, `exit_ms` NULL while inside | deleted with the track; RESTRICT on the zone |
| `zones` | include or exclude polygons per camera and preset: `polygon` is JSON `[[x, y], ...]` with 3 to 32 points, `inertia`, optional JSON class list | soft delete (`deleted_ms`), so old visits keep their zone; `preset_id` NULL (any pose) is accepted by the server only for cameras without PTZ |
| `detection_settings` | per camera: analytics on or off and a JSON object of threshold overrides | the global defaults are in `settings` |
| `events_in` | uuids of the daemon messages already stored, with `boot_id`, `seq` and `kind` | makes replays idempotent: insert with `onConflictDoNothing()` and check `changes` |
| `analytics_coverage` | contiguous time ranges per camera with the state analysis was in (`analysing`, `paused_talk`, `ptz_moving`, `stream_error`, `daemon_down`, `disabled`, `error`) | "no events" only holds where the state is `analysing` |

A track's recording segments are found by time overlap (no join table), and the footage kept
around dog tracks for `eventRetentionDays` is a query over `tracks`, not a stored flag. The
server prunes these tables hourly (`apps/server/src/analytics/prune.ts`): samples after
`sampleRetentionDays` (30), thumbnails after `eventRetentionDays` (90, the row stays), tracks
and coverage after `trackRetentionDays` (365), `events_in` after 14 days.

## Phase 6 tables (smarter retention, behaviour, VLM captions)

Migration `0005_phase6.sql` (design: `docs/phase6-design.md`) creates `segment_activity`,
`motion_spans`, `behaviour_samples`, `behaviour_windows`, `behaviour_segments`,
`behaviour_labels`, `vlm_jobs` and `captions`, and adds nullable columns to existing tables with
plain `ALTER TABLE ... ADD` (hand-written instead of drizzle-kit's table rebuild):
`track_embeddings.pose` / `pose_model` (both or neither; `POSE_BYTES` = 17 x 3 f32 LE) and
`activity_segments.head_down_ratio` / `pose_coverage` (0..1).

| Table | Holds | Rules |
|---|---|---|
| `segment_activity` | raw facts per closed recording segment (analysed, motion, per-class seen/moving ms, bark ms, summariser `version`) | cascades with the segment; the policy combines facts with current settings, so changes stay retroactive; no row = unknown = motion tier |
| `motion_spans` | the daemon's motion buckets, merged | pruned with `trackRetentionDays` |
| `behaviour_samples` | slow-dog behaviour samples: box, speed, posture, f16 vector (`dim` x 2 bytes), pose | never in the identity gallery; cascade with the track; pruned after the behaviour `sampleRetentionDays` except inside a label |
| `behaviour_windows` | the head's scores per window, PK `(track_id, start_ms)`, `head_sha` | replaced on re-score |
| `behaviour_segments` | eating / digging / toileting segments with the effective dog | re-derived per track |
| `behaviour_labels` | the user's truth (`source` = `user`) | never pruned; `track_id` SET NULL; pins footage |
| `vlm_jobs` | one caption job per subject (`track` or `bark`, no FK) | `finished_ms` set exactly in done/failed/skipped |
| `captions` | one caption per subject, behaviours JSON, model sha256, prompt version | annotation only; pruned with `trackRetentionDays` |

## Changing the schema

1. Edit `src/schema.ts`.
2. `pnpm db:generate` (root) or `pnpm --filter @doggodash/db db:generate` (for a named file,
   run `pnpm exec drizzle-kit generate --name <slug> && node scripts/strictify.mjs` in this
   directory). This runs `drizzle-kit generate` and then `scripts/strictify.mjs`, which
   appends `STRICT` to every `CREATE TABLE` (including drizzle's `__new_<t>` rebuild tables) in
   migration files not yet tracked by git. drizzle-kit cannot emit STRICT itself.
3. Commit the new `migrations/*.sql` and `migrations/meta/*`. Never edit a committed migration;
   strictify refuses to touch tracked files and fails if one lacks STRICT.

Tests (`pnpm --filter @doggodash/db test`) migrate a temp-file database and assert STRICT on
every table, the pragmas, FK cascades and the backup policy.

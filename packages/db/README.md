# packages/db (`@doggodash/db`)

Drizzle schema, committed SQL migrations and backup helpers for the SQLite database
(better-sqlite3, drizzle-orm 0.45). Phase 1 tables: `cameras`, `camera_streams`,
`camera_presets`, `camera_pose_log`, `recording_segments`, `stream_health`, `users`,
`sessions`, `settings`, `audit_log`, `notifications` (see `src/schema.ts`).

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
  cameras keep their rows and footage until retention), except `camera_streams` (CASCADE).
- `__drizzle_migrations` is drizzle's own bookkeeping table and is not STRICT.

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

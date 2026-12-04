---
name: db/strict-migrations-and-backups
kind: decision
tags: []
related: [file:packages/db/src/schema.ts, file:packages/db/src/migrate.ts, file:packages/db/src/backup.ts, file:packages/db/scripts/strictify.mjs, file:packages/db/src/strictify-sql.ts]
created: 2026-12-03T21:53:32.865Z
updated: 2026-12-03T21:53:32.865Z
---

packages/db (@doggodash/db): every SQLite table is STRICT. drizzle-kit 0.31 cannot emit STRICT, so `pnpm db:generate` runs drizzle-kit generate then packages/db/scripts/strictify.mjs (logic in src/strictify-sql.ts, imported by the .mjs through Node type stripping), which appends STRICT to every CREATE TABLE in migration files not yet tracked by git and fails if a tracked migration lacks STRICT. Committed migrations are never edited. drizzle's own __drizzle_migrations table is not STRICT and is excluded from the STRICT test. migrateWithBackup turns foreign_keys OFF while migrating (drizzle runs migrations in one transaction, where PRAGMA foreign_keys is a no-op, and table rebuilds need it off), then requires a clean PRAGMA foreign_key_check. A pre-migrate backup (backups/pre-migrate-<UTC>.sqlite via VACUUM INTO) is taken only when migrations are pending AND the DB already has tables (a fresh DB gets none). Backup pruning: 7 newest nightly-YYYY-MM-DD.sqlite + 4 more Sunday nightlies + 5 newest pre-migrate. users.username uses a customType "text COLLATE NOCASE" so uniqueness and eq() are case-insensitive.

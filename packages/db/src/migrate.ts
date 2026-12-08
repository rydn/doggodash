import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { backupTo, preMigrateBackupName, pruneBackups } from "./backup.js";
import type { DbHandle } from "./db.js";

/** The committed migrations of this package. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

const MIGRATIONS_TABLE = "__drizzle_migrations";

export interface MigrateOptions {
  migrationsFolder?: string;
  now?: () => Date;
}

export interface MigrateResult {
  /** Number of migrations applied. */
  applied: number;
  /** Pre-migrate backup path, or null when none was needed. */
  backupFile: string | null;
}

/** Migrations not yet applied, using drizzle's own rule (journal `when` > last created_at). */
export function pendingMigrations(handle: DbHandle, migrationsFolder = MIGRATIONS_DIR): number {
  const all = readMigrationFiles({ migrationsFolder });
  if (!tableExists(handle, MIGRATIONS_TABLE)) return all.length;
  const last = handle.sqlite
    .prepare(`SELECT created_at FROM ${MIGRATIONS_TABLE} ORDER BY created_at DESC LIMIT 1`)
    .get() as { created_at: number | string } | undefined;
  const lastMs = last ? Number(last.created_at) : -1;
  return all.filter((m) => m.folderMillis > lastMs).length;
}

/** An applied migration whose committed file has changed since (drizzle never re-applies it). */
export interface ChangedMigration {
  tag: string;
  appliedHash: string;
  fileHash: string;
}

/**
 * Applied migrations (matched by their journal `when`) whose recorded hash differs from the file:
 * the database ran an earlier version of the file (a dev server reloading while a migration was
 * still being written), so its schema is not the one the code expects.
 */
export function changedMigrations(
  handle: DbHandle,
  migrationsFolder = MIGRATIONS_DIR,
): ChangedMigration[] {
  if (!tableExists(handle, MIGRATIONS_TABLE)) return [];
  const applied = handle.sqlite
    .prepare(`SELECT hash, created_at FROM ${MIGRATIONS_TABLE}`)
    .all() as { hash: string; created_at: number | string }[];
  const byWhen = new Map(applied.map((r) => [Number(r.created_at), r.hash]));
  const journal = readJournalTags(migrationsFolder);
  const changed: ChangedMigration[] = [];
  readMigrationFiles({ migrationsFolder }).forEach((m, i) => {
    const appliedHash = byWhen.get(m.folderMillis);
    if (appliedHash !== undefined && appliedHash !== m.hash) {
      changed.push({ tag: journal[i] ?? String(m.folderMillis), appliedHash, fileHash: m.hash });
    }
  });
  return changed;
}

function readJournalTags(migrationsFolder: string): string[] {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"),
  ) as {
    entries: { tag: string }[];
  };
  return journal.entries.map((e) => e.tag);
}

/**
 * Refuses to open a database that applied a different version of a committed migration (see
 * changedMigrations), naming the migration and where the pre-migrate backups are.
 */
export function assertMigrationsUnchanged(
  handle: DbHandle,
  backupsDir: string,
  migrationsFolder = MIGRATIONS_DIR,
): void {
  const changed = changedMigrations(handle, migrationsFolder);
  if (changed.length === 0) return;
  const list = changed
    .map((c) => `${c.tag} (applied ${c.appliedHash.slice(0, 12)}, file ${c.fileHash.slice(0, 12)})`)
    .join(", ");
  throw new Error(
    `the database applied an earlier version of migration ${list}; its schema does not match ` +
      `this code. Repair it, or restore a pre-migrate backup from ${backupsDir}.`,
  );
}

/**
 * Applies pending migrations. When some are pending and the database already holds tables, it
 * first writes backups/pre-migrate-<utc>.sqlite (and prunes old ones). Foreign keys are off
 * while migrating (drizzle rebuilds tables for some changes) and checked before turning back on.
 */
export function migrateWithBackup(
  handle: DbHandle,
  backupsDir: string,
  options: MigrateOptions = {},
): MigrateResult {
  const migrationsFolder = options.migrationsFolder ?? MIGRATIONS_DIR;
  assertMigrationsUnchanged(handle, backupsDir, migrationsFolder);
  const pending = pendingMigrations(handle, migrationsFolder);
  if (pending === 0) return { applied: 0, backupFile: null };

  let backupFile: string | null = null;
  if (hasUserTables(handle)) {
    backupFile = join(backupsDir, preMigrateBackupName((options.now ?? (() => new Date()))()));
    backupTo(handle, backupFile);
    pruneBackups(backupsDir);
  }

  handle.sqlite.pragma("foreign_keys = OFF");
  try {
    migrate(handle.db, { migrationsFolder });
    const violations = handle.sqlite.pragma("foreign_key_check") as unknown[];
    if (violations.length > 0) {
      throw new Error(`migration left ${violations.length} foreign key violation(s)`);
    }
  } finally {
    handle.sqlite.pragma("foreign_keys = ON");
  }
  return { applied: pending, backupFile };
}

function tableExists(handle: DbHandle, name: string): boolean {
  return (
    handle.sqlite
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

function hasUserTables(handle: DbHandle): boolean {
  const row = handle.sqlite
    .prepare(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .get() as { n: number };
  return row.n > 0;
}

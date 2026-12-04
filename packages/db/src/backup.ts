import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DbHandle } from "./db.js";

// Backup file names (all in <data>/backups):
//   nightly-YYYY-MM-DD.sqlite              (local date of the nightly run)
//   pre-migrate-YYYYMMDDTHHMMSSZ.sqlite    (UTC time, taken only when migrations are pending)
const NIGHTLY = /^nightly-(\d{4})-(\d{2})-(\d{2})\.sqlite$/;
const PRE_MIGRATE = /^pre-migrate-(\d{8}T\d{6}Z)\.sqlite$/;

export interface BackupPolicy {
  /** Newest nightly backups kept. */
  daily: number;
  /** Newest Sunday nightly backups kept in addition to the daily ones. */
  weekly: number;
  /** Newest pre-migrate backups kept. */
  preMigrate: number;
}

export const DEFAULT_BACKUP_POLICY: BackupPolicy = { daily: 7, weekly: 4, preMigrate: 5 };

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** `nightly-YYYY-MM-DD.sqlite` for the local calendar date of `date`. */
export function nightlyBackupName(date: Date): string {
  return `nightly-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.sqlite`;
}

/** `pre-migrate-YYYYMMDDTHHMMSSZ.sqlite` for the UTC time of `date`. */
export function preMigrateBackupName(date: Date): string {
  const stamp =
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return `pre-migrate-${stamp}.sqlite`;
}

/**
 * Consistent online copy via VACUUM INTO. Writes `<file>.tmp` first and renames it, so `file`
 * is either absent or complete. An existing `file` is replaced.
 */
export function backupTo(handle: DbHandle, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  try {
    handle.sqlite.prepare("VACUUM INTO ?").run(tmp);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Deletes backups outside the policy and returns the deleted file names. Files that do not
 * match a backup name are left alone.
 */
export function pruneBackups(dir: string, policy: BackupPolicy = DEFAULT_BACKUP_POLICY): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  // Both name formats sort chronologically as strings; newest first.
  const nightly = names
    .filter((n) => NIGHTLY.test(n))
    .sort()
    .reverse();
  const preMigrate = names
    .filter((n) => PRE_MIGRATE.test(n))
    .sort()
    .reverse();

  const keep = new Set(nightly.slice(0, policy.daily));
  const sundays = nightly.filter((n) => isSunday(n) && !keep.has(n)).slice(0, policy.weekly);
  for (const n of sundays) keep.add(n);
  for (const n of preMigrate.slice(0, policy.preMigrate)) keep.add(n);

  const deleted: string[] = [];
  for (const name of [...nightly, ...preMigrate]) {
    if (keep.has(name)) continue;
    rmSync(join(dir, name), { force: true });
    deleted.push(name);
  }
  return deleted;
}

function isSunday(nightlyName: string): boolean {
  const m = NIGHTLY.exec(nightlyName);
  if (!m) return false;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay() === 0;
}

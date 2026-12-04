// Database backups (T9, design-2): nightly at 03:30 local, VACUUM INTO
// <data>/backups/nightly-YYYY-MM-DD.sqlite, then prune to 7 daily + 4 weekly (Sunday) + 5
// pre-migrate. A failure sends a backup_failed notification. The copy itself lives in
// packages/db (backupTo, pruneBackups); pre-migrate backups are taken at boot by migrateWithBackup.
// Backups have no HTTP routes (status shows lastBackupMs via system).
import { chmodSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { backupTo, nightlyBackupName, pruneBackups } from "@doggodash/db";
import type { NotifyService } from "../notify/index.js";
import type { DailyTime, ScheduledTask } from "../scheduler.js";
import type { Component, ComponentStatus, Core } from "../services.js";

export interface BackupDeps extends Core {
  notify: NotifyService;
}

/** start(): nightly 03:30 local VACUUM INTO + prune (core.scheduler.dailyAt). */
export interface BackupService extends Component {
  /** Back up now; returns the backup file path. */
  runNow(): Promise<string>;
  lastBackupMs(): number | null;
}

export const NIGHTLY_BACKUP_AT: DailyTime = { hour: 3, minute: 30 };

const BACKUP_FILE = /^(nightly|pre-migrate)-.+\.sqlite$/;

/** mtime of the newest backup in `dir` (so status survives a restart), or null. */
export function newestBackupMs(dir: string): number | null {
  let newest: number | null = null;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!BACKUP_FILE.test(name)) continue;
    try {
      const mtime = statSync(join(dir, name)).mtimeMs;
      if (newest === null || mtime > newest) newest = Math.floor(mtime);
    } catch {
      // Pruned meanwhile.
    }
  }
  return newest;
}

export function createBackup(deps: BackupDeps): BackupService {
  const log = deps.log.child({ area: "backup" });
  const dir = deps.paths.backupsDir;
  let last: number | null | undefined;
  let failed = false;
  let state: ComponentStatus["state"] = "stopped";
  let task: ScheduledTask | null = null;

  const lastBackupMs = (): number | null => {
    if (last === undefined) last = newestBackupMs(dir);
    return last;
  };

  const runNow = async (): Promise<string> => {
    const now = deps.clock.now();
    const file = join(dir, nightlyBackupName(new Date(now)));
    try {
      backupTo(deps.db, file);
      // Holds password hashes and session ids: owner only, like the database.
      chmodSync(file, 0o600);
    } catch (err) {
      failed = true;
      log.error({ err }, "database backup failed");
      // No paths or error text in the body (design-2): the log has the details.
      deps.notify
        .notify({
          kind: "backup_failed",
          title: "Database backup failed",
          body: "The nightly database backup failed; older backups are kept. See the server log.",
          priority: 4,
          dedupeKey: "backup_failed",
        })
        .catch((notifyErr: unknown) => log.warn({ err: notifyErr }, "notify failed"));
      throw err;
    }
    failed = false;
    last = now;
    try {
      const deleted = pruneBackups(dir);
      if (deleted.length > 0) log.info({ deleted }, "old backups pruned");
    } catch (err) {
      log.warn({ err }, "pruning backups failed");
    }
    log.info({ file: nightlyBackupName(new Date(now)) }, "database backed up");
    return file;
  };

  return {
    name: "backup",
    async start() {
      if (task) return;
      state = "running";
      // The failure is already logged and notified inside runNow.
      task = deps.scheduler.dailyAt("backup.nightly", NIGHTLY_BACKUP_AT, () =>
        runNow().catch(() => undefined),
      );
    },
    async stop() {
      task?.cancel();
      task = null;
      state = "stopped";
    },
    status: () => ({
      name: "backup",
      state: state === "running" && failed ? "degraded" : state,
      detail: failed ? "last backup failed (see log)" : null,
    }),
    runNow,
    lastBackupMs,
  };
}

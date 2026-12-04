import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { nightlyBackupName, openDb } from "@doggodash/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BackupService,
  createBackup,
  NIGHTLY_BACKUP_AT,
  newestBackupMs,
} from "../../src/backup/index.js";
import { Scheduler } from "../../src/scheduler.js";
import type { Services } from "../../src/services.js";
import { silentLogger, tempDir, testServices } from "../helpers.js";
import { fakeNotify } from "../retention/helpers.js";

describe("backup service", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let notify: ReturnType<typeof fakeNotify>;
  let backup: BackupService | null;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-backup-"));
    services = testServices(dir);
    notify = fakeNotify();
    backup = null;
  });
  afterEach(async () => {
    await backup?.stop();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
    vi.useRealTimers();
  });

  const create = (now: () => number = () => Date.now(), scheduler = services.scheduler) => {
    backup = createBackup({ ...services, clock: { now }, scheduler, notify });
    return backup;
  };

  it("runNow writes nightly-<local date>.sqlite (0600), a full copy, and records the time", async () => {
    const now = new Date(2026, 11, 4, 3, 30).getTime();
    const b = create(() => now);
    expect(b.lastBackupMs()).toBeNull();
    const file = await b.runNow();
    expect(file).toBe(join(services.paths.backupsDir, "nightly-2026-12-04.sqlite"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(b.lastBackupMs()).toBe(now);

    const copy = openDb(file);
    try {
      const tables = copy.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .pluck()
        .all();
      expect(tables).toEqual(expect.arrayContaining(["recording_segments", "users", "settings"]));
    } finally {
      copy.sqlite.close();
    }
    expect(notify.sent).toEqual([]);
    expect(b.status().state).toBe("stopped");
  });

  it("prunes to 7 daily + 4 weekly backups after a successful run", async () => {
    const dirPath = services.paths.backupsDir;
    mkdirSync(dirPath, { recursive: true });
    // 40 older nightlies, one per day.
    for (let i = 1; i <= 40; i++) {
      writeFileSync(join(dirPath, nightlyBackupName(new Date(2026, 11, 4 - i))), "old");
    }
    writeFileSync(join(dirPath, "notes.txt"), "keep me");
    await create(() => new Date(2026, 11, 4, 3, 30).getTime()).runNow();
    const left = readdirSync(dirPath).filter((n) => n.startsWith("nightly-"));
    expect(left).toHaveLength(11);
    expect(left).toContain("nightly-2026-12-04.sqlite");
    expect(existsSync(join(dirPath, "notes.txt"))).toBe(true);
  });

  it("a failed backup throws, sends backup_failed without paths and degrades the status", async () => {
    // A file where the backups dir should be: mkdir fails.
    mkdirSync(services.paths.dataDir, { recursive: true });
    writeFileSync(services.paths.backupsDir, "not a dir");
    const b = create();
    await b.start();
    await expect(b.runNow()).rejects.toThrow();
    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]).toMatchObject({ kind: "backup_failed", dedupeKey: "backup_failed" });
    expect(notify.sent[0]?.body).not.toContain(dir);
    expect(b.status()).toEqual({
      name: "backup",
      state: "degraded",
      detail: "last backup failed (see log)",
    });
    expect(b.lastBackupMs()).toBeNull();

    rmSync(services.paths.backupsDir);
    await b.runNow();
    expect(b.status()).toEqual({ name: "backup", state: "running", detail: null });
  });

  it("lastBackupMs survives a restart (newest backup file mtime)", () => {
    const dirPath = services.paths.backupsDir;
    mkdirSync(dirPath, { recursive: true });
    const a = join(dirPath, "nightly-2026-12-01.sqlite");
    const p = join(dirPath, "pre-migrate-20261203T101010Z.sqlite");
    const other = join(dirPath, "unrelated.sqlite");
    for (const f of [a, p, other]) writeFileSync(f, "x");
    utimesSync(a, new Date(1_000_000), new Date(1_000_000));
    utimesSync(p, new Date(2_000_000), new Date(2_000_000));
    utimesSync(other, new Date(9_000_000), new Date(9_000_000));
    expect(newestBackupMs(dirPath)).toBe(2_000_000);
    expect(create().lastBackupMs()).toBe(2_000_000);
    expect(newestBackupMs(join(dir, "missing"))).toBeNull();
  });

  describe("nightly schedule", () => {
    it("runs at 03:30 local time, and notifies when it fails", async () => {
      expect(NIGHTLY_BACKUP_AT).toEqual({ hour: 3, minute: 30 });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date(2026, 11, 4, 3, 0));
      const scheduler = new Scheduler({ log: silentLogger() });
      const b = create(() => Date.now(), scheduler);
      await b.start();
      const expected = join(services.paths.backupsDir, "nightly-2026-12-04.sqlite");

      await vi.advanceTimersByTimeAsync(29 * 60_000);
      expect(existsSync(expected)).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(expected)).toBe(true);
      expect(b.lastBackupMs()).toBe(new Date(2026, 11, 4, 3, 30).getTime());

      // The next night fails: the scheduled run sends backup_failed and keeps the schedule.
      rmSync(services.paths.backupsDir, { recursive: true });
      writeFileSync(services.paths.backupsDir, "not a dir");
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(notify.sent.map((n) => n.kind)).toEqual(["backup_failed"]);
      expect(scheduler.names).toContain("backup.nightly");

      await b.stop();
      expect(scheduler.names).not.toContain("backup.nightly");
      await scheduler.stop();
    });
  });
});

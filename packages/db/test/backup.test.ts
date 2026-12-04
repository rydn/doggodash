import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  backupTo,
  cameras,
  nightlyBackupName,
  openDb,
  preMigrateBackupName,
  pruneBackups,
} from "../src/index.js";
import { migratedDb, tempDir } from "./helpers.js";

describe("backupTo", () => {
  it("writes a complete, openable copy and replaces an older one", () => {
    const { handle, dir } = migratedDb();
    handle.db
      .insert(cameras)
      .values({ id: "fake-1", name: "Fake 1", createdMs: 1, updatedMs: 1 })
      .run();
    const file = join(dir, "backups", "nightly-2026-12-03.sqlite");
    backupTo(handle, file);
    handle.db
      .insert(cameras)
      .values({ id: "fake-2", name: "Fake 2", createdMs: 1, updatedMs: 1 })
      .run();
    backupTo(handle, file);
    expect(readdirSync(join(dir, "backups"))).toEqual(["nightly-2026-12-03.sqlite"]);
    const copy = openDb(file);
    try {
      expect(
        copy.db
          .select()
          .from(cameras)
          .all()
          .map((c) => c.id),
      ).toEqual(["fake-1", "fake-2"]);
    } finally {
      copy.sqlite.close();
    }
  });
});

describe("backup names", () => {
  it("uses the local date for nightly and UTC time for pre-migrate", () => {
    expect(nightlyBackupName(new Date(2026, 0, 5, 3, 30))).toBe("nightly-2026-01-05.sqlite");
    expect(preMigrateBackupName(new Date(Date.UTC(2026, 0, 5, 3, 4, 9)))).toBe(
      "pre-migrate-20260105T030409Z.sqlite",
    );
  });
});

describe("pruneBackups", () => {
  it("keeps 7 daily, 4 more Sundays and 5 pre-migrate backups; ignores other files", () => {
    const dir = tempDir();
    const names: string[] = [];
    // 60 consecutive nightly backups ending Thursday 2026-12-03.
    for (let i = 0; i < 60; i++) {
      const d = new Date(Date.UTC(2026, 11, 3 - i));
      names.push(`nightly-${d.toISOString().slice(0, 10)}.sqlite`);
    }
    for (let i = 1; i <= 8; i++)
      names.push(`pre-migrate-202612${String(i).padStart(2, "0")}T120000Z.sqlite`);
    names.push("notes.txt", "nightly-2026-12-03.sqlite.tmp");
    for (const n of names) writeFileSync(join(dir, n), "");

    const deleted = pruneBackups(dir);
    const left = readdirSync(dir).sort();
    expect(left).toEqual(
      [
        // daily: 2026-11-27 .. 2026-12-03
        "nightly-2026-11-27.sqlite",
        "nightly-2026-11-28.sqlite",
        "nightly-2026-11-29.sqlite", // a Sunday, but already kept as daily
        "nightly-2026-11-30.sqlite",
        "nightly-2026-12-01.sqlite",
        "nightly-2026-12-02.sqlite",
        "nightly-2026-12-03.sqlite",
        // weekly: the 4 Sundays before those
        "nightly-2026-11-01.sqlite",
        "nightly-2026-11-08.sqlite",
        "nightly-2026-11-15.sqlite",
        "nightly-2026-11-22.sqlite",
        "pre-migrate-20261204T120000Z.sqlite",
        "pre-migrate-20261205T120000Z.sqlite",
        "pre-migrate-20261206T120000Z.sqlite",
        "pre-migrate-20261207T120000Z.sqlite",
        "pre-migrate-20261208T120000Z.sqlite",
        "notes.txt",
        "nightly-2026-12-03.sqlite.tmp",
      ].sort(),
    );
    expect(deleted).toHaveLength(names.length - left.length);
  });

  it("returns nothing for a missing directory", () => {
    expect(pruneBackups(join(tempDir(), "absent"))).toEqual([]);
  });
});

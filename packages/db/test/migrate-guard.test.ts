import { copyFileSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { changedMigrations, MIGRATIONS_DIR, migrateWithBackup, openDb } from "../src/index.js";
import { tempDir } from "./helpers.js";

describe("changed migrations", () => {
  it("refuses a database that applied an earlier version of a migration file", () => {
    const dir = tempDir();
    const folder = join(dir, "migrations");
    cpSync(MIGRATIONS_DIR, folder, { recursive: true });
    const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8"));
    const last = journal.entries.at(-1).tag as string;
    // The database runs a draft of the last migration (a dev server reloading mid-edit).
    const final = readFileSync(join(folder, `${last}.sql`), "utf8");
    writeFileSync(join(folder, `${last}.sql`), `${final}\n-- draft`);
    const handle = openDb(join(dir, "doggodash.sqlite"));
    migrateWithBackup(handle, join(dir, "backups"), { migrationsFolder: folder });
    expect(changedMigrations(handle, folder)).toEqual([]);

    // The file is then finished: same journal entry, different content.
    copyFileSync(join(MIGRATIONS_DIR, `${last}.sql`), join(folder, `${last}.sql`));
    const changed = changedMigrations(handle, folder);
    expect(changed).toHaveLength(1);
    expect(changed[0]?.tag).toBe(last);
    expect(changed[0]?.appliedHash).not.toBe(changed[0]?.fileHash);
    expect(() =>
      migrateWithBackup(handle, join(dir, "backups"), { migrationsFolder: folder }),
    ).toThrow(new RegExp(`earlier version of migration ${last}.*pre-migrate backup`));
    handle.sqlite.close();
  });

  it("accepts a database migrated from the committed files", () => {
    const dir = tempDir();
    const handle = openDb(join(dir, "doggodash.sqlite"));
    migrateWithBackup(handle, join(dir, "backups"));
    expect(changedMigrations(handle)).toEqual([]);
    expect(migrateWithBackup(handle, join(dir, "backups")).applied).toBe(0);
    handle.sqlite.close();
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { type DbHandle, migrateWithBackup, openDb } from "../src/index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "doggodash-db-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A migrated temp-file database, closed after the test. */
export function migratedDb(): { handle: DbHandle; dir: string } {
  const dir = tempDir();
  const handle = openDb(join(dir, "doggodash.sqlite"));
  cleanups.unshift(() => handle.sqlite.close());
  migrateWithBackup(handle, join(dir, "backups"));
  return { handle, dir };
}

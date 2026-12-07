// Full-text index over captions (migration 0006_captions_fts, docs/summaries-design.md 2.1):
// the external-content FTS5 table follows every insert, regenerate (delete + insert), text update,
// prune and delete through triggers, and the migration indexes captions that already exist.
// The same migration rebuilds captions with a provider (section 8.8), adds vlm_jobs.provider and
// digest_prose. Synthetic data only.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type DbHandle, MIGRATIONS_DIR, migrateWithBackup, openDb } from "../src/index.js";
import { strictifySql } from "../src/strictify-sql.js";
import { migratedDb, tempDir } from "./helpers.js";

const NOW = 1_796_000_000_000;
const SHA = "a".repeat(64);

function addCamera(handle: DbHandle): void {
  handle.sqlite
    .prepare(
      "INSERT INTO cameras (id, name, created_ms, updated_ms) VALUES ('fake-1', 'fake-1', ?, ?)",
    )
    .run(NOW, NOW);
}

/** Raw SQL so the same helper works on a database migrated only up to 0005. */
function addCaption(handle: DbHandle, subjectId: number, text: string, startMs = NOW): number {
  const info = handle.sqlite
    .prepare(
      `INSERT INTO captions (subject_kind, subject_id, camera_id, start_ms, end_ms, text, behaviours,
         dogs_visible, model, model_sha256, prompt_version, latency_ms, created_ms)
       VALUES ('track', ?, 'fake-1', ?, ?, ?, '{}', 1, 'fake-vlm', ?, 1, 100, ?)`,
    )
    .run(subjectId, startMs, startMs + 5_000, text, SHA, NOW);
  return Number(info.lastInsertRowid);
}

function match(handle: DbHandle, query: string): number[] {
  return (
    handle.sqlite
      .prepare("SELECT rowid AS id FROM captions_fts WHERE captions_fts MATCH ? ORDER BY rowid")
      .all(query) as Array<{ id: number }>
  ).map((r) => r.id);
}

/** Throws when the index and the captions table disagree. */
function integrityCheck(handle: DbHandle): void {
  handle.sqlite
    .prepare("INSERT INTO captions_fts(captions_fts, rank) VALUES ('integrity-check', 1)")
    .run();
}

function setup(): DbHandle {
  const { handle } = migratedDb();
  addCamera(handle);
  return handle;
}

describe("captions_fts", () => {
  it("is a virtual table, so the STRICT rule does not apply and strictify leaves it alone", () => {
    const handle = setup();
    const row = handle.sqlite
      .prepare("SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = 'captions_fts'")
      .get() as { type: string };
    expect(row.type).toBe("virtual");
    const source = readFileSync(join(MIGRATIONS_DIR, "0006_captions_fts.sql"), "utf8");
    expect(strictifySql(source).changed).toBe(0);
    const triggers = handle.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'captions'")
      .all() as Array<{ name: string }>;
    expect(triggers.map((t) => t.name).sort()).toEqual([
      "captions_fts_ad",
      "captions_fts_ai",
      "captions_fts_au",
    ]);
  });

  it("indexes new captions with stemming, prefixes and folded diacritics", () => {
    const handle = setup();
    const a = addCaption(handle, 1, "The dog digs near the fence.");
    const b = addCaption(handle, 2, "Two dogs are playing with a ball on the café terrace.");
    expect(match(handle, "digging")).toEqual([a]); // porter: digging -> dig
    expect(match(handle, '"fen"*')).toEqual([a]);
    expect(match(handle, "dog")).toEqual([a, b]);
    expect(match(handle, "cafe")).toEqual([b]);
    expect(match(handle, '"play"* AND "ball"*')).toEqual([b]);
    expect(match(handle, "cat")).toEqual([]);
    integrityCheck(handle);
  });

  it("follows regenerate (delete + insert), text updates, prune and delete", () => {
    const handle = setup();
    const first = addCaption(handle, 1, "The dog sleeps on the mat.", NOW);
    const other = addCaption(handle, 2, "The dog drinks water.", NOW + 60_000);

    // Regenerate: the vlm worker deletes the subject's caption and inserts the new one.
    handle.sqlite.prepare("DELETE FROM captions WHERE id = ?").run(first);
    const again = addCaption(handle, 1, "The dog chews a toy on the mat.", NOW);
    expect(match(handle, "sleeps")).toEqual([]);
    expect(match(handle, "chews")).toEqual([again]);
    expect(match(handle, "mat")).toEqual([again]);
    integrityCheck(handle);

    handle.sqlite
      .prepare("UPDATE captions SET text = ? WHERE id = ?")
      .run("A dog rolls over.", again);
    expect(match(handle, "chews")).toEqual([]);
    expect(match(handle, "rolls")).toEqual([again]);
    // Updating another column leaves the index as it is.
    handle.sqlite.prepare("UPDATE captions SET prompt_version = 2 WHERE id = ?").run(again);
    expect(match(handle, "rolls")).toEqual([again]);
    integrityCheck(handle);

    // Prune by age.
    handle.sqlite.prepare("DELETE FROM captions WHERE start_ms < ?").run(NOW + 1);
    expect(match(handle, "rolls")).toEqual([]);
    expect(match(handle, "water")).toEqual([other]);
    integrityCheck(handle);

    // Admin delete.
    handle.sqlite.prepare("DELETE FROM captions WHERE id = ?").run(other);
    expect(match(handle, "dog")).toEqual([]);
    integrityCheck(handle);
  });
});

/** A copy of the committed migrations containing only the first `count` entries. */
function migrationsPrefix(dir: string, count: number): string {
  const out = join(dir, "migrations-prefix");
  mkdirSync(join(out, "meta"), { recursive: true });
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"));
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(join(out, "meta", "_journal.json"), JSON.stringify(journal));
  for (const entry of journal.entries as Array<{ tag: string }>) {
    copyFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), join(out, `${entry.tag}.sql`));
  }
  return out;
}

/** Raw insert of a caption with a provider and an optional hash (0006 and later). */
function addProviderCaption(
  handle: DbHandle,
  subjectId: number,
  provider: string,
  sha: string | null,
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO captions (subject_kind, subject_id, camera_id, start_ms, end_ms, text, behaviours,
         dogs_visible, model, model_sha256, prompt_version, latency_ms, created_ms, provider)
       VALUES ('bark', ?, 'fake-1', ?, ?, 'A dog barks.', '{}', 1, 'fake-model', ?, 1, 100, ?, ?)`,
    )
    .run(subjectId, NOW, NOW + 5_000, sha, NOW, provider);
}

function addJob(handle: DbHandle, subjectId: number, provider: string | null): void {
  handle.sqlite
    .prepare(
      `INSERT INTO vlm_jobs (subject_kind, subject_id, camera_id, start_ms, end_ms, enqueued_ms,
         started_ms, state, provider)
       VALUES ('track', ?, 'fake-1', ?, ?, ?, ?, 'running', ?)`,
    )
    .run(subjectId, NOW, NOW + 5_000, NOW, NOW, provider);
}

function indexNames(handle: DbHandle, table: string): string[] {
  return (
    handle.sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all(table) as Array<{ name: string }>
  ).map((r) => r.name);
}

describe("caption providers (0006 rebuild)", () => {
  it("keeps the captions indexes and adds the vlm_jobs provider index", () => {
    const handle = setup();
    expect(indexNames(handle, "captions")).toEqual([
      "captions_camera_start",
      "captions_start",
      "captions_subject",
    ]);
    expect(indexNames(handle, "vlm_jobs")).toContain("vlm_jobs_provider_started");
    const strict = handle.sqlite
      .prepare(
        "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND name IN ('captions', 'vlm_jobs', 'digest_prose') ORDER BY name",
      )
      .all();
    expect(strict).toEqual([
      { name: "captions", strict: 1 },
      { name: "digest_prose", strict: 1 },
      { name: "vlm_jobs", strict: 1 },
    ]);
  });

  it("defaults provider to local and ties the model hash to the provider", () => {
    const handle = setup();
    const id = addCaption(handle, 1, "The dog digs.");
    const row = handle.sqlite.prepare("SELECT provider FROM captions WHERE id = ?").get(id);
    expect(row).toEqual({ provider: "local" });
    addProviderCaption(handle, 2, "gemini", null);
    addProviderCaption(handle, 3, "local", SHA);
    expect(() => addProviderCaption(handle, 4, "gemini", SHA)).toThrow(/CHECK/);
    expect(() => addProviderCaption(handle, 5, "local", null)).toThrow(/CHECK/);
    expect(() => addProviderCaption(handle, 6, "local", "A".repeat(64))).toThrow(/CHECK/);
    expect(() => addProviderCaption(handle, 7, "openai", null)).toThrow(/CHECK/);
    expect(match(handle, "barks")).toHaveLength(2);
    integrityCheck(handle);
  });

  it("accepts a null or known vlm_jobs.provider only", () => {
    const handle = setup();
    addJob(handle, 1, null);
    addJob(handle, 2, "local");
    addJob(handle, 3, "gemini");
    expect(() => addJob(handle, 4, "off")).toThrow(/CHECK/);
  });

  it("checks digest_prose rows and keeps one per day and provider", () => {
    const handle = setup();
    const insert = handle.sqlite.prepare(
      "INSERT INTO digest_prose (day, provider, model, text, created_ms) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run("2026-12-07", "local", "fake-model", "A quiet day.", NOW);
    insert.run("2026-12-07", "gemini", "gemini-test", "A quiet day.", NOW);
    expect(() => insert.run("2026-12-07", "local", "fake-model", "Again.", NOW)).toThrow(/UNIQUE/);
    expect(() => insert.run("7 Dec", "local", "fake-model", "Text.", NOW)).toThrow(/CHECK/);
    expect(() => insert.run("2026-12-08", "off", "fake-model", "Text.", NOW)).toThrow(/CHECK/);
    expect(() => insert.run("2026-12-08", "local", "", "Text.", NOW)).toThrow(/CHECK/);
    expect(() => insert.run("2026-12-08", "local", "fake-model", "", NOW)).toThrow(/CHECK/);
    expect(() => insert.run("2026-12-08", "local", "fake-model", "x".repeat(601), NOW)).toThrow(
      /CHECK/,
    );
    insert.run("2026-12-08", "local", "fake-model", "x".repeat(600), NOW);
  });
});

describe("upgrading a 0005 database with captions", () => {
  it("indexes the captions that already exist", () => {
    const dir = tempDir();
    const file = join(dir, "doggodash.sqlite");
    const backups = join(dir, "backups");

    const before = openDb(file);
    migrateWithBackup(before, backups, { migrationsFolder: migrationsPrefix(dir, 6) });
    addCamera(before);
    const a = addCaption(before, 1, "The dog digs near the fence.");
    const b = addCaption(before, 2, "The dog barks at the gate.");
    before.sqlite
      .prepare(
        `INSERT INTO vlm_jobs (subject_kind, subject_id, camera_id, start_ms, end_ms, enqueued_ms)
         VALUES ('track', 1, 'fake-1', ?, ?, ?)`,
      )
      .run(NOW, NOW + 5_000, NOW);
    before.sqlite.close();

    const handle = openDb(file);
    try {
      const result = migrateWithBackup(handle, backups);
      expect(result.applied).toBeGreaterThanOrEqual(1);
      expect(match(handle, "dig")).toEqual([a]);
      expect(match(handle, "dog")).toEqual([a, b]);
      integrityCheck(handle);
      // The rebuild keeps every caption, as written by the local model.
      expect(
        handle.sqlite
          .prepare("SELECT id, provider, model_sha256 AS sha FROM captions ORDER BY id")
          .all(),
      ).toEqual([
        { id: a, provider: "local", sha: SHA },
        { id: b, provider: "local", sha: SHA },
      ]);
      expect(
        handle.sqlite.prepare("SELECT subject_id, state, provider FROM vlm_jobs").all(),
      ).toEqual([{ subject_id: 1, state: "queued", provider: null }]);
      // New rows after the upgrade are indexed by the triggers.
      const c = addCaption(handle, 3, "The dog digs again.");
      expect(match(handle, "digs")).toEqual([a, c]);
      integrityCheck(handle);
    } finally {
      handle.sqlite.close();
    }
  });
});

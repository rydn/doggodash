// Phase 3 audio tables (migration 0002_audio): bark_episodes, audio_labels, audio_label_spans and
// audio_coverage.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  audioCoverage,
  audioLabelSpans,
  audioLabels,
  barkEpisodes,
  cameras,
  MIGRATIONS_DIR,
  migrateWithBackup,
  openDb,
  pendingMigrations,
  tracks,
} from "../src/index.js";
import { migratedDb, tempDir } from "./helpers.js";

const NOW = 1_796_000_000_000;
type Handle = ReturnType<typeof migratedDb>["handle"];

function seedCamera(handle: Handle, id = "fake-1") {
  handle.db.insert(cameras).values({ id, name: id, createdMs: NOW, updatedMs: NOW }).run();
}

function insertEpisode(handle: Handle, overrides: Partial<typeof barkEpisodes.$inferInsert> = {}) {
  return handle.db
    .insert(barkEpisodes)
    .values({
      uuid: crypto.randomUUID(),
      cameraId: "fake-1",
      bootId: "boot-1",
      startMs: NOW,
      kind: "bark",
      tagger: "yamnet",
      createdMs: NOW,
      ...overrides,
    })
    .returning()
    .get();
}

function insertTrack(handle: Handle) {
  return handle.db
    .insert(tracks)
    .values({
      uuid: crypto.randomUUID(),
      cameraId: "fake-1",
      class: "dog",
      bootId: "boot-1",
      startMs: NOW,
      lastSeenMs: NOW,
      maxScore: 0.8,
      bestTsMs: NOW,
      bestX: 0.2,
      bestY: 0.3,
      bestW: 0.1,
      bestH: 0.2,
      createdMs: NOW,
    })
    .returning()
    .get();
}

/** A track row written with the phase-2 columns only (drizzle would name every schema column). */
function insertPhase2Track(handle: Handle) {
  handle.sqlite
    .prepare(
      `INSERT INTO tracks (uuid, camera_id, class, boot_id, start_ms, last_seen_ms, max_score,
         best_ts_ms, best_x, best_y, best_w, best_h, created_ms)
       VALUES (?, 'fake-1', 'dog', 'boot-1', ?, ?, 0.8, ?, 0.2, 0.3, 0.1, 0.2, ?)`,
    )
    .run(crypto.randomUUID(), NOW, NOW, NOW, NOW);
}

function insertLabel(handle: Handle, overrides: Partial<typeof audioLabels.$inferInsert> = {}) {
  return handle.db
    .insert(audioLabels)
    .values({
      cameraId: "fake-1",
      startMs: NOW,
      endMs: NOW + 1_000,
      label: "bark",
      source: "manual",
      createdMs: NOW,
      updatedMs: NOW,
      ...overrides,
    })
    .returning()
    .get();
}

const SCORES = JSON.stringify({
  hopMs: 480,
  firstMs: NOW,
  bark: [10, 200],
  howl: [0, 0],
  whine: [0, 0],
  growl: [0, 0],
});
const PEAKS = JSON.stringify({ bark: 0.9, howl: 0.1, whine: 0, growl: 0, dog: 0.8 });

describe("bark_episodes", () => {
  it("stores an open episode with defaults and closes it", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const ep = insertEpisode(handle);
    expect(ep).toMatchObject({
      endMs: null,
      endReason: null,
      barkCount: null,
      scores: null,
      attribution: "pending",
      trackId: null,
      attributionCandidates: 0,
      review: "unreviewed",
      continuationOfId: null,
      duplicateOfId: null,
    });
    const track = insertTrack(handle);
    handle.db
      .update(barkEpisodes)
      .set({
        endMs: NOW + 6_000,
        endReason: "quiet",
        barkCount: 4,
        windows: 13,
        positiveWindows: 9,
        peakScore: 0.97,
        peakMs: NOW + 960,
        meanScore: 0.7,
        confidence: 0.82,
        peaks: PEAKS,
        peakDbfs: -12.5,
        clipStartMs: NOW - 2_000,
        clipEndMs: NOW + 8_000,
        scores: SCORES,
        headVersion: 1,
        attribution: "visible",
        trackId: track.id,
        attributionConfidence: 0.75,
        attributionCandidates: 1,
        review: "confirmed",
      })
      .where(eq(barkEpisodes.id, ep.id))
      .run();
    const closed = handle.db.select().from(barkEpisodes).where(eq(barkEpisodes.id, ep.id)).get();
    expect(closed).toMatchObject({ endReason: "quiet", barkCount: 4, trackId: track.id });
    expect(JSON.parse(closed?.scores ?? "null")).toMatchObject({ hopMs: 480 });
  });

  it("rejects bad enums, half-closed rows, end before start, scores and JSON", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const bad = (overrides: Partial<typeof barkEpisodes.$inferInsert>) => () =>
      insertEpisode(handle, overrides);
    expect(bad({ kind: "meow" as "bark" })).toThrow(/CHECK/);
    expect(bad({ endMs: NOW + 1, endReason: "lost" as "quiet" })).toThrow(/CHECK/);
    expect(bad({ endMs: NOW + 1 })).toThrow(/CHECK/);
    expect(bad({ endReason: "quiet" })).toThrow(/CHECK/);
    expect(bad({ endMs: NOW - 1, endReason: "quiet" })).toThrow(/CHECK/);
    expect(bad({ attribution: "maybe" as "pending" })).toThrow(/CHECK/);
    expect(bad({ review: "ok" as "confirmed" })).toThrow(/CHECK/);
    expect(bad({ confidence: 1.5 })).toThrow(/CHECK/);
    expect(bad({ peakScore: -0.1 })).toThrow(/CHECK/);
    expect(bad({ attributionConfidence: 2 })).toThrow(/CHECK/);
    expect(bad({ barkCount: -1 })).toThrow(/CHECK/);
    expect(bad({ attributionCandidates: -1 })).toThrow(/CHECK/);
    expect(bad({ scores: "[1,2]" })).toThrow(/CHECK/);
    expect(bad({ peaks: "not json" })).toThrow(/CHECK/);
    expect(bad({ clipStartMs: NOW, clipEndMs: NOW - 1 })).toThrow(/CHECK/);
    // daemon_restart is the server's close-out reason.
    expect(insertEpisode(handle, { endMs: NOW, endReason: "daemon_restart" }).endReason).toBe(
      "daemon_restart",
    );
    // STRICT: wrong storage class is refused instead of coerced.
    expect(() =>
      handle.sqlite
        .prepare(
          "INSERT INTO bark_episodes (uuid, camera_id, boot_id, start_ms, kind, tagger, created_ms) VALUES ('u', 'fake-1', 'b', 'soon', 'bark', 'yamnet', 0)",
        )
        .run(),
    ).toThrow(/datatype|cannot store/i);
  });

  it("keeps uuids unique and refuses to delete a camera with episodes", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const ep = insertEpisode(handle);
    expect(() => insertEpisode(handle, { uuid: ep.uuid })).toThrow(/UNIQUE/);
    expect(() => handle.db.delete(cameras).where(eq(cameras.id, "fake-1")).run()).toThrow(
      /FOREIGN KEY/,
    );
  });

  it("nulls continuation, duplicate, track and label links when their rows go", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    seedCamera(handle, "fake-2");
    const track = insertTrack(handle);
    const first = insertEpisode(handle, { endMs: NOW + 1, endReason: "max_duration" });
    const next = insertEpisode(handle, { continuationOfId: first.id, trackId: track.id });
    const dup = insertEpisode(handle, { cameraId: "fake-2", duplicateOfId: first.id });
    const label = insertLabel(handle, { episodeId: first.id, source: "episode" });

    handle.db.delete(barkEpisodes).where(eq(barkEpisodes.id, first.id)).run();
    const row = (id: number) =>
      handle.db.select().from(barkEpisodes).where(eq(barkEpisodes.id, id)).get();
    expect(row(next.id)?.continuationOfId).toBeNull();
    expect(row(dup.id)?.duplicateOfId).toBeNull();
    // Labels outlive their episode (ground truth is never pruned).
    expect(
      handle.db.select().from(audioLabels).where(eq(audioLabels.id, label.id)).get(),
    ).toMatchObject({ episodeId: null, source: "episode" });

    handle.db.delete(tracks).where(eq(tracks.id, track.id)).run();
    expect(row(next.id)?.trackId).toBeNull();
    expect(handle.sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it("uses the open-episode partial index for the boot close-out query", () => {
    const { handle } = migratedDb();
    const plan = handle.sqlite
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM bark_episodes WHERE camera_id = ? AND boot_id <> ? AND end_ms IS NULL",
      )
      .all("fake-1", "boot-2") as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(" ")).toMatch(/bark_episodes_open/);
  });
});

describe("audio_labels", () => {
  it("keeps one label per episode but any number of manual labels", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const ep = insertEpisode(handle);
    insertLabel(handle, { episodeId: ep.id, source: "episode" });
    expect(() => insertLabel(handle, { episodeId: ep.id, source: "episode" })).toThrow(/UNIQUE/);
    insertLabel(handle);
    insertLabel(handle, { label: "howl", barkCount: 2, note: "x".repeat(500) });
    expect(handle.db.select().from(audioLabels).all()).toHaveLength(3);
    // Upsert by episode through the partial unique index.
    handle.sqlite
      .prepare(
        "INSERT INTO audio_labels (camera_id, episode_id, start_ms, end_ms, label, source, created_ms, updated_ms) VALUES ('fake-1', ?, ?, ?, 'not_dog', 'episode', ?, ?) ON CONFLICT (episode_id) WHERE episode_id IS NOT NULL DO UPDATE SET label = excluded.label",
      )
      .run(ep.id, NOW, NOW, NOW, NOW);
    expect(
      handle.db.select().from(audioLabels).where(eq(audioLabels.episodeId, ep.id)).get()?.label,
    ).toBe("not_dog");
  });

  it("rejects bad labels, sources, counts, times and long notes", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const bad = (overrides: Partial<typeof audioLabels.$inferInsert>) => () =>
      insertLabel(handle, overrides);
    expect(bad({ label: "meow" as "bark" })).toThrow(/CHECK/);
    expect(bad({ source: "auto" as "manual" })).toThrow(/CHECK/);
    expect(bad({ barkCount: -1 })).toThrow(/CHECK/);
    expect(bad({ endMs: NOW - 1 })).toThrow(/CHECK/);
    expect(bad({ endMs: NOW + 600_001 })).toThrow(/CHECK/);
    expect(bad({ note: "x".repeat(501) })).toThrow(/CHECK/);
    expect(bad({ episodeId: 999 })).toThrow(/FOREIGN KEY/);
    expect(insertLabel(handle, { endMs: NOW, label: "unsure" }).endMs).toBe(NOW);
    expect(insertLabel(handle, { endMs: NOW + 600_000 }).endMs).toBe(NOW + 600_000);
  });
});

describe("audio_label_spans", () => {
  const span = (overrides: Partial<typeof audioLabelSpans.$inferInsert> = {}) => ({
    cameraId: "fake-1",
    startMs: NOW,
    endMs: NOW + 3_600_000,
    createdMs: NOW,
    updatedMs: NOW,
    ...overrides,
  });

  it("stores spans with boolean defaults and rejects bad times", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const row = handle.db.insert(audioLabelSpans).values(span()).returning().get();
    expect(row).toMatchObject({ complete: false, heldOut: false, note: null });
    handle.db
      .update(audioLabelSpans)
      .set({ complete: true, heldOut: true })
      .where(eq(audioLabelSpans.id, row.id))
      .run();
    expect(handle.sqlite.prepare("SELECT complete, held_out FROM audio_label_spans").get()).toEqual(
      { complete: 1, held_out: 1 },
    );
    const bad = (overrides: Partial<typeof audioLabelSpans.$inferInsert>) => () =>
      handle.db.insert(audioLabelSpans).values(span(overrides)).run();
    expect(bad({ endMs: NOW })).toThrow(/CHECK/);
    expect(bad({ endMs: NOW + 86_400_001 })).toThrow(/CHECK/);
    expect(bad({ note: "x".repeat(501) })).toThrow(/CHECK/);
    expect(bad({ cameraId: "nope" })).toThrow(/FOREIGN KEY/);
    expect(() =>
      handle.sqlite
        .prepare(
          "INSERT INTO audio_label_spans (camera_id, start_ms, end_ms, complete, created_ms, updated_ms) VALUES ('fake-1', 0, 1, 2, 0, 0)",
        )
        .run(),
    ).toThrow(/CHECK/);
  });
});

describe("audio_coverage", () => {
  it("records coverage states and rejects unknown ones", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    for (const state of ["listening", "paused_talk", "no_stream", "daemon_down", "no_model"]) {
      handle.db
        .insert(audioCoverage)
        .values({
          cameraId: "fake-1",
          startMs: NOW,
          endMs: NOW + 60_000,
          state: state as "listening",
        })
        .run();
    }
    const bad = (sql: string) => () => handle.sqlite.prepare(sql).run();
    expect(
      bad(
        "INSERT INTO audio_coverage (camera_id, start_ms, end_ms, state) VALUES ('fake-1', 0, 1, 'analysing')",
      ),
    ).toThrow(/CHECK/);
    expect(
      bad(
        "INSERT INTO audio_coverage (camera_id, start_ms, end_ms, state) VALUES ('fake-1', 10, 5, 'listening')",
      ),
    ).toThrow(/CHECK/);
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

describe("upgrading a phase-2 database", () => {
  it("adds the audio tables and keeps the analytics rows", () => {
    const dir = tempDir();
    const file = join(dir, "doggodash.sqlite");
    const backups = join(dir, "backups");

    const phase2 = openDb(file);
    migrateWithBackup(phase2, backups, { migrationsFolder: migrationsPrefix(dir, 2) });
    seedCamera(phase2);
    insertPhase2Track(phase2);
    phase2.sqlite
      .prepare(
        "INSERT INTO detection_settings (camera_id, enabled, overrides, updated_ms) VALUES ('fake-1', 1, '{\"threshold\":0.8}', ?)",
      )
      .run(NOW);
    const dump = (h: typeof phase2) =>
      ["cameras", "tracks", "detection_settings"].map((t) =>
        h.sqlite.prepare(`SELECT * FROM ${t} ORDER BY 1`).all(),
      );
    const before = dump(phase2);
    expect(pendingMigrations(phase2)).toBeGreaterThan(0);
    phase2.sqlite.close();

    const handle = openDb(file);
    try {
      const result = migrateWithBackup(handle, backups);
      expect(result.applied).toBeGreaterThanOrEqual(1);
      expect(result.backupFile).not.toBeNull();
      expect(pendingMigrations(handle)).toBe(0);
      // Later migrations add nullable columns (0003: tracks.max_speed); the old values stay.
      const after = dump(handle).map((rows) =>
        (rows as Record<string, unknown>[]).map(({ max_speed: _added, ...row }) => row),
      );
      expect(after).toEqual(before);
      expect(handle.sqlite.pragma("foreign_key_check")).toEqual([]);
      // The new tables work against the old rows.
      const ep = insertEpisode(handle, { trackId: 1 });
      insertLabel(handle, { episodeId: ep.id, source: "episode" });
      expect(handle.db.select().from(barkEpisodes).all()).toHaveLength(1);
    } finally {
      handle.sqlite.close();
    }
  });
});

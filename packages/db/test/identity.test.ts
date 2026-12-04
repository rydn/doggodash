// Phase 4 identity and activity tables (migration 0003_identity): dogs, track_embeddings,
// crop_labels, track_identities, identity_spans, activity_segments, zone_visits, interactions, and
// the new nullable columns track_samples.speed and tracks.max_speed. Synthetic data only.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  activitySegments,
  cameras,
  cropLabels,
  dogs,
  identitySpans,
  interactions,
  MIGRATIONS_DIR,
  migrateWithBackup,
  openDb,
  pendingMigrations,
  trackEmbeddings,
  trackIdentities,
  trackSamples,
  tracks,
  zones,
  zoneVisits,
} from "../src/index.js";
import { migratedDb, tempDir } from "./helpers.js";

const NOW = 1_796_000_000_000;
const DAY = 86_400_000;
const DIM = 384;
type Handle = ReturnType<typeof migratedDb>["handle"];

function seedCamera(handle: Handle, id = "fake-1") {
  handle.db.insert(cameras).values({ id, name: id, createdMs: NOW, updatedMs: NOW }).run();
}

function insertDog(handle: Handle, overrides: Partial<typeof dogs.$inferInsert> = {}) {
  return handle.db
    .insert(dogs)
    .values({ name: "Dog A", color: "#e4572e", createdMs: NOW, updatedMs: NOW, ...overrides })
    .returning()
    .get();
}

function insertTrack(handle: Handle, overrides: Partial<typeof tracks.$inferInsert> = {}) {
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
      ...overrides,
    })
    .returning()
    .get();
}

function vector(dim = DIM): Buffer {
  const v = new Float32Array(dim);
  v[0] = 1;
  return Buffer.from(v.buffer);
}

function insertEmbedding(
  handle: Handle,
  trackId: number,
  overrides: Partial<typeof trackEmbeddings.$inferInsert> = {},
) {
  return handle.db
    .insert(trackEmbeddings)
    .values({
      uuid: crypto.randomUUID(),
      trackId,
      cameraId: "fake-1",
      tsMs: NOW,
      x: 0.1,
      y: 0.2,
      w: 0.3,
      h: 0.4,
      source: "main",
      lighting: "day",
      pxH: 180,
      score: 0.9,
      stationary: false,
      model: "fake",
      dim: DIM,
      vector: vector(),
      createdMs: NOW,
      ...overrides,
    })
    .returning()
    .get();
}

function label(
  handle: Handle,
  embeddingId: number,
  overrides: Partial<typeof cropLabels.$inferInsert> = {},
) {
  handle.db
    .insert(cropLabels)
    .values({ embeddingId, identity: "not_ours", createdMs: NOW, updatedMs: NOW, ...overrides })
    .run();
}

function setup() {
  const { handle } = migratedDb();
  seedCamera(handle);
  return handle;
}

describe("dogs", () => {
  it("keeps active names unique case-insensitively, archived ones free", () => {
    const handle = setup();
    const a = insertDog(handle);
    expect(a.sortOrder).toBe(0);
    expect(a.archivedMs).toBeNull();
    expect(() => insertDog(handle, { name: "dog a" })).toThrow(/UNIQUE/);
    handle.db.update(dogs).set({ archivedMs: NOW }).where(eq(dogs.id, a.id)).run();
    const again = insertDog(handle, { name: "DOG A" });
    expect(again.id).not.toBe(a.id);
    // A second archived dog of the same name is fine too.
    handle.db.update(dogs).set({ archivedMs: NOW }).where(eq(dogs.id, again.id)).run();
    insertDog(handle);
  });

  it("rejects bad names, colours and sort orders", () => {
    const handle = setup();
    for (const bad of [
      { name: "" },
      { name: "x".repeat(41) },
      { name: " padded" },
      { color: "#E4572E" },
      { color: "#e4572" },
      { color: "e4572e1" },
      { color: "#e4572g" },
      { sortOrder: -1 },
    ]) {
      expect(() => insertDog(handle, { name: "Ok", ...bad }), JSON.stringify(bad)).toThrow(/CHECK/);
    }
  });
});

describe("track_embeddings", () => {
  it("stores a vector and round-trips it", () => {
    const handle = setup();
    const track = insertTrack(handle);
    const e = insertEmbedding(handle, track.id, {
      posture: JSON.stringify({ lying: 0.7, sitting: 0.1, standing: 0.1, other: 0.1 }),
      cropPath: "fake-1/2026-12-04/0192d3c4-5e6f-7a8b-9c0d-1e2f3a4b5c6d.jpg",
    });
    const row = handle.db.select().from(trackEmbeddings).where(eq(trackEmbeddings.id, e.id)).get();
    expect(row?.vector).toBeInstanceOf(Buffer);
    const back = new Float32Array(
      row?.vector.buffer.slice(row.vector.byteOffset, row.vector.byteOffset + DIM * 4) ??
        new ArrayBuffer(0),
    );
    expect(back[0]).toBe(1);
    expect(back.length).toBe(DIM);
    expect(row?.stationary).toBe(false);
  });

  it("rejects a vector whose length is not dim * 4, and other bad values", () => {
    const handle = setup();
    const track = insertTrack(handle);
    for (const bad of [
      { vector: vector(DIM - 1) },
      { dim: 0, vector: Buffer.alloc(0) },
      { dim: 5000, vector: Buffer.alloc(20000) },
      { source: "tile" as never },
      { lighting: "night" as never },
      { x: 1.5 },
      { score: -0.1 },
      { pxH: -1 },
      { posture: "[1,2]" },
      { posture: "nope" },
    ]) {
      expect(() => insertEmbedding(handle, track.id, bad), JSON.stringify(bad)).toThrow(/CHECK/);
    }
    // STRICT refuses a vector stored as TEXT.
    expect(() =>
      handle.sqlite
        .prepare(
          `INSERT INTO track_embeddings (uuid, track_id, camera_id, ts_ms, x, y, w, h, source,
             lighting, px_h, score, stationary, model, dim, vector, created_ms)
           VALUES ('u', ?, 'fake-1', 0, 0, 0, 0, 0, 'sub', 'day', 1, 0.5, 0, 'fake', 1, 'abcd', 0)`,
        )
        .run(track.id),
    ).toThrow(/cannot store TEXT/);
  });

  it("keeps uuids unique and goes with an unlabelled track", () => {
    const handle = setup();
    const track = insertTrack(handle);
    const e = insertEmbedding(handle, track.id);
    expect(() => insertEmbedding(handle, track.id, { uuid: e.uuid })).toThrow(/UNIQUE/);
    handle.db.delete(tracks).where(eq(tracks.id, track.id)).run();
    expect(handle.db.select().from(trackEmbeddings).all()).toEqual([]);
  });
});

describe("crop_labels", () => {
  it("ties dog_id to identity dog, also when identity is NULL", () => {
    const handle = setup();
    const dog = insertDog(handle);
    const track = insertTrack(handle);
    const ids = Array.from({ length: 6 }, () => insertEmbedding(handle, track.id).id);
    label(handle, ids[0] as number, { identity: "dog", dogId: dog.id, posture: "lying" });
    label(handle, ids[1] as number, { identity: null, posture: "sitting" });
    expect(() => label(handle, ids[2] as number, { identity: "dog" })).toThrow(/CHECK/);
    expect(() => label(handle, ids[2] as number, { identity: "unsure", dogId: dog.id })).toThrow(
      /CHECK/,
    );
    expect(() =>
      label(handle, ids[2] as number, { identity: null, dogId: dog.id, posture: "other" }),
    ).toThrow(/CHECK/);
    expect(() => label(handle, ids[3] as number, { identity: null, posture: null })).toThrow(
      /CHECK/,
    );
    expect(() => label(handle, ids[4] as number, { identity: "maybe" as never })).toThrow(/CHECK/);
    expect(() => label(handle, ids[5] as number, { posture: "jumping" as never })).toThrow(/CHECK/);
    expect(() => label(handle, 99_999)).toThrow(/FOREIGN KEY/);
  });

  it("keeps a labelled embedding (and so its track) from being deleted", () => {
    const handle = setup();
    const track = insertTrack(handle);
    const e = insertEmbedding(handle, track.id);
    label(handle, e.id);
    expect(() =>
      handle.db.delete(trackEmbeddings).where(eq(trackEmbeddings.id, e.id)).run(),
    ).toThrow(/FOREIGN KEY/);
    expect(() => handle.db.delete(tracks).where(eq(tracks.id, track.id)).run()).toThrow(
      /FOREIGN KEY/,
    );
    handle.db.delete(cropLabels).run();
    handle.db.delete(tracks).where(eq(tracks.id, track.id)).run();
    expect(handle.db.select().from(trackEmbeddings).all()).toEqual([]);
  });

  it("keeps a referenced dog from being deleted", () => {
    const handle = setup();
    const dog = insertDog(handle);
    const e = insertEmbedding(handle, insertTrack(handle).id);
    label(handle, e.id, { identity: "dog", dogId: dog.id });
    expect(() => handle.db.delete(dogs).where(eq(dogs.id, dog.id)).run()).toThrow(/FOREIGN KEY/);
  });
});

describe("track_identities", () => {
  it("starts pending and keeps auto, correction and effective consistent", () => {
    const handle = setup();
    const dog = insertDog(handle);
    const track = insertTrack(handle);
    handle.db.insert(trackIdentities).values({ trackId: track.id }).run();
    const row = handle.db.select().from(trackIdentities).get();
    expect(row).toMatchObject({
      autoStatus: "pending",
      autoDogId: null,
      embeddings: 0,
      correction: null,
      effectiveStatus: "pending",
      effectiveDogId: null,
    });
    const set = (values: Partial<typeof trackIdentities.$inferInsert>) =>
      handle.db
        .update(trackIdentities)
        .set(values)
        .where(eq(trackIdentities.trackId, track.id))
        .run();
    set({
      autoStatus: "dog",
      autoDogId: dog.id,
      autoConfidence: 0.8,
      autoVotes: JSON.stringify({ dogs: { [dog.id]: 4 }, notOurs: 0, unknown: 1, total: 5 }),
      embeddings: 5,
      galleryRev: 2,
      computedMs: NOW,
      effectiveStatus: "dog",
      effectiveDogId: dog.id,
    });
    set({ correction: "mixed", correctedMs: NOW, effectiveStatus: "mixed", effectiveDogId: null });
    for (const bad of [
      { autoStatus: "unknown" as const },
      { autoDogId: null },
      { correction: "dog" as const },
      { correctedMs: null },
      { correction: null },
      { effectiveDogId: dog.id },
      { autoConfidence: 1.5 },
      { autoVotes: "[]" },
      { embeddings: -1 },
      { effectiveStatus: "maybe" as never },
    ]) {
      expect(() => set(bad), JSON.stringify(bad)).toThrow(/CHECK/);
    }
    handle.db.delete(tracks).where(eq(tracks.id, track.id)).run();
    expect(handle.db.select().from(trackIdentities).all()).toEqual([]);
  });
});

describe("identity_spans", () => {
  it("stores camera or all-camera spans up to 8 days", () => {
    const handle = setup();
    const span = handle.db
      .insert(identitySpans)
      .values({ startMs: NOW, endMs: NOW + 8 * DAY, createdMs: NOW, updatedMs: NOW })
      .returning()
      .get();
    expect(span).toMatchObject({ cameraId: null, complete: false, heldOut: false, note: null });
    const insert = (values: Partial<typeof identitySpans.$inferInsert>) =>
      handle.db
        .insert(identitySpans)
        .values({ startMs: NOW, endMs: NOW + 1, createdMs: NOW, updatedMs: NOW, ...values })
        .run();
    insert({ cameraId: "fake-1", heldOut: true, complete: true, note: "x".repeat(500) });
    expect(() => insert({ endMs: NOW })).toThrow(/CHECK/);
    expect(() => insert({ endMs: NOW + 8 * DAY + 1 })).toThrow(/CHECK/);
    expect(() => insert({ note: "x".repeat(501) })).toThrow(/CHECK/);
    expect(() => insert({ cameraId: "nope" })).toThrow(/FOREIGN KEY/);
  });
});

describe("activity tables", () => {
  function zone(handle: Handle) {
    return handle.db
      .insert(zones)
      .values({
        cameraId: "fake-1",
        name: "Lawn",
        kind: "include",
        polygon: "[[0,0],[1,0],[1,1]]",
        createdMs: NOW,
        updatedMs: NOW,
      })
      .returning()
      .get();
  }

  it("activity_segments: one per track start, cascades with the track", () => {
    const handle = setup();
    const track = insertTrack(handle);
    const insert = (values: Partial<typeof activitySegments.$inferInsert>) =>
      handle.db
        .insert(activitySegments)
        .values({
          trackId: track.id,
          cameraId: "fake-1",
          startMs: NOW,
          endMs: NOW + 5000,
          state: "stationary",
          posture: "lying",
          meanSpeed: 0.05,
          samples: 5,
          ...values,
        })
        .run();
    insert({});
    expect(() => insert({})).toThrow(/UNIQUE/);
    expect(() => insert({ startMs: NOW + 1, state: "trotting" as never })).toThrow(/CHECK/);
    expect(() => insert({ startMs: NOW + 1, endMs: NOW })).toThrow(/CHECK/);
    expect(() => insert({ startMs: NOW + 1, meanSpeed: -1 })).toThrow(/CHECK/);
    expect(() => insert({ startMs: NOW + 1, posture: "flying" as never })).toThrow(/CHECK/);
    handle.db.delete(tracks).where(eq(tracks.id, track.id)).run();
    expect(handle.db.select().from(activitySegments).all()).toEqual([]);
  });

  it("zone_visits: open visits, transitions, first track set null on prune", () => {
    const handle = setup();
    const dog = insertDog(handle);
    const a = zone(handle);
    const b = zone(handle);
    const track = insertTrack(handle);
    const insert = (values: Partial<typeof zoneVisits.$inferInsert>) =>
      handle.db
        .insert(zoneVisits)
        .values({
          zoneId: b.id,
          cameraId: "fake-1",
          dogId: dog.id,
          firstTrackId: track.id,
          enterMs: NOW,
          dwellMs: 0,
          ...values,
        })
        .returning()
        .get();
    const visit = insert({ fromZoneId: a.id });
    expect(visit).toMatchObject({ exitMs: null, tracks: 1 });
    expect(() => insert({ exitMs: NOW - 1 })).toThrow(/CHECK/);
    expect(() => insert({ dwellMs: -1 })).toThrow(/CHECK/);
    handle.db.delete(tracks).where(eq(tracks.id, track.id)).run();
    expect(handle.db.select().from(zoneVisits).get()?.firstTrackId).toBeNull();
  });

  it("interactions: ordered unique pairs, cascade with either track", () => {
    const handle = setup();
    const t1 = insertTrack(handle);
    const t2 = insertTrack(handle);
    const insert = (values: Partial<typeof interactions.$inferInsert>) =>
      handle.db
        .insert(interactions)
        .values({
          kind: "playing",
          cameraId: "fake-1",
          trackAId: t1.id,
          trackBId: t2.id,
          startMs: NOW,
          endMs: NOW + 10_000,
          score: 0.7,
          ...values,
        })
        .run();
    insert({});
    expect(() => insert({})).toThrow(/UNIQUE/);
    expect(() => insert({ trackAId: t2.id, trackBId: t1.id })).toThrow(/CHECK/);
    expect(() => insert({ trackBId: t1.id })).toThrow(/CHECK/);
    expect(() => insert({ startMs: NOW + 1, score: 2 })).toThrow(/CHECK/);
    expect(() => insert({ startMs: NOW + 1, kind: "fighting" as never })).toThrow(/CHECK/);
    handle.db.delete(tracks).where(eq(tracks.id, t2.id)).run();
    expect(handle.db.select().from(interactions).all()).toEqual([]);
  });
});

describe("speed columns", () => {
  it("are nullable reals on samples and tracks", () => {
    const handle = setup();
    const track = insertTrack(handle, { maxSpeed: 2.5 });
    expect(track.maxSpeed).toBe(2.5);
    const sample = { trackId: track.id, tsMs: NOW, x: 0, y: 0, w: 0.1, h: 0.1, score: 0.9 };
    handle.db
      .insert(trackSamples)
      .values({ ...sample, stationary: false, speed: 1.25 })
      .run();
    handle.db
      .insert(trackSamples)
      .values({ ...sample, stationary: true })
      .run();
    expect(handle.db.select({ speed: trackSamples.speed }).from(trackSamples).all()).toEqual([
      { speed: 1.25 },
      { speed: null },
    ]);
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

describe("upgrading a phase-3 database", () => {
  it("adds the identity tables and nullable speed columns and keeps the rows", () => {
    const dir = tempDir();
    const file = join(dir, "doggodash.sqlite");
    const backups = join(dir, "backups");

    const phase3 = openDb(file);
    migrateWithBackup(phase3, backups, { migrationsFolder: migrationsPrefix(dir, 3) });
    seedCamera(phase3);
    phase3.sqlite
      .prepare(
        `INSERT INTO tracks (uuid, camera_id, class, boot_id, start_ms, last_seen_ms, max_score,
           best_ts_ms, best_x, best_y, best_w, best_h, created_ms)
         VALUES ('t-1', 'fake-1', 'dog', 'boot-1', ?, ?, 0.8, ?, 0.2, 0.3, 0.1, 0.2, ?)`,
      )
      .run(NOW, NOW, NOW, NOW);
    phase3.sqlite
      .prepare(
        "INSERT INTO track_samples (track_id, ts_ms, x, y, w, h, score, stationary) VALUES (1, ?, 0, 0, 0.1, 0.1, 0.9, 0)",
      )
      .run(NOW);
    expect(pendingMigrations(phase3)).toBeGreaterThan(0);
    phase3.sqlite.close();

    const handle = openDb(file);
    try {
      const result = migrateWithBackup(handle, backups);
      expect(result.applied).toBeGreaterThanOrEqual(1);
      expect(result.backupFile).not.toBeNull();
      expect(pendingMigrations(handle)).toBe(0);
      expect(handle.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(handle.db.select().from(tracks).get()).toMatchObject({ uuid: "t-1", maxSpeed: null });
      expect(handle.db.select().from(trackSamples).get()).toMatchObject({ speed: null });
      // The new tables work against the old rows.
      const e = insertEmbedding(handle, 1);
      label(handle, e.id);
      handle.db.insert(trackIdentities).values({ trackId: 1 }).run();
      expect(handle.db.select().from(trackIdentities).all()).toHaveLength(1);
    } finally {
      handle.sqlite.close();
    }
  });
});

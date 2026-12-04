import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  analyticsCoverage,
  cameraPoseLog,
  cameraPresets,
  cameras,
  detectionSettings,
  eventsIn,
  MIGRATIONS_DIR,
  migrateWithBackup,
  openDb,
  pendingMigrations,
  trackSamples,
  tracks,
  trackZones,
  zones,
} from "../src/index.js";
import { migratedDb, tempDir } from "./helpers.js";

const NOW = 1_796_000_000_000;
type Handle = ReturnType<typeof migratedDb>["handle"];

function seedCamera(handle: Handle, id = "fake-1") {
  handle.db.insert(cameras).values({ id, name: id, createdMs: NOW, updatedMs: NOW }).run();
}

const SQUARE = JSON.stringify([
  [0.1, 0.1],
  [0.9, 0.1],
  [0.9, 0.9],
  [0.1, 0.9],
]);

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

function insertZone(handle: Handle, overrides: Partial<typeof zones.$inferInsert> = {}) {
  return handle.db
    .insert(zones)
    .values({
      cameraId: "fake-1",
      name: "Lawn",
      kind: "include",
      polygon: SQUARE,
      createdMs: NOW,
      updatedMs: NOW,
      ...overrides,
    })
    .returning()
    .get();
}

describe("analytics tables", () => {
  it("stores an open track with defaults and closes it", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const track = insertTrack(handle);
    expect(track).toMatchObject({
      endMs: null,
      endReason: null,
      thumbState: "pending",
      sampleCount: 0,
      stationaryMs: 0,
      movingMs: 0,
    });
    handle.db
      .update(tracks)
      .set({ endMs: NOW + 5_000, lastSeenMs: NOW + 5_000, endReason: "lost" })
      .where(eq(tracks.id, track.id))
      .run();
    expect(handle.db.select().from(tracks).get()?.endReason).toBe("lost");
  });

  it("rejects bad classes, end reasons, scores and boxes", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    expect(() => insertTrack(handle, { class: "horse" as never })).toThrow(/CHECK/);
    expect(() => insertTrack(handle, { maxScore: 1.5 })).toThrow(/CHECK/);
    expect(() => insertTrack(handle, { bestW: -0.1 })).toThrow(/CHECK/);
    expect(() => insertTrack(handle, { thumbState: "maybe" as never })).toThrow(/CHECK/);
    // end_reason and end_ms are set together.
    expect(() => insertTrack(handle, { endMs: NOW + 1 })).toThrow(/CHECK/);
    expect(() => insertTrack(handle, { endReason: "lost" })).toThrow(/CHECK/);
    expect(() => insertTrack(handle, { endMs: NOW + 1, endReason: "bored" as never })).toThrow(
      /CHECK/,
    );
    expect(() => insertTrack(handle, { endMs: NOW - 1, endReason: "lost" })).toThrow(/CHECK/);
    expect(() => insertTrack(handle, { lastSeenMs: NOW - 1 })).toThrow(/CHECK/);
    const uuid = "11111111-1111-4111-8111-111111111111";
    insertTrack(handle, { uuid });
    expect(() => insertTrack(handle, { uuid })).toThrow(/UNIQUE/);
  });

  it("cascades samples and zone visits with the track, restricts camera deletion", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const track = insertTrack(handle);
    const zone = insertZone(handle);
    handle.db
      .insert(trackSamples)
      .values({
        trackId: track.id,
        tsMs: NOW,
        x: 0.1,
        y: 0.1,
        w: 0.2,
        h: 0.2,
        score: 0.7,
        stationary: true,
      })
      .run();
    handle.db.insert(trackZones).values({ trackId: track.id, zoneId: zone.id, enterMs: NOW }).run();
    expect(handle.sqlite.prepare("SELECT stationary FROM track_samples").get()).toEqual({
      stationary: 1,
    });
    expect(() => handle.db.delete(cameras).where(eq(cameras.id, "fake-1")).run()).toThrow(
      /FOREIGN KEY/,
    );
    // Zones are soft-deleted; a hard delete of a zone with visits is refused.
    expect(() => handle.db.delete(zones).where(eq(zones.id, zone.id)).run()).toThrow(/FOREIGN KEY/);
    handle.db.delete(tracks).where(eq(tracks.id, track.id)).run();
    expect(handle.db.select().from(trackSamples).all()).toEqual([]);
    expect(handle.db.select().from(trackZones).all()).toEqual([]);
  });

  it("rejects out-of-range samples and exits before entry", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const track = insertTrack(handle);
    const zone = insertZone(handle);
    const sample = {
      trackId: track.id,
      tsMs: NOW,
      x: 0.1,
      y: 0.1,
      w: 0.2,
      h: 0.2,
      score: 0.7,
      stationary: false,
    };
    expect(() =>
      handle.db
        .insert(trackSamples)
        .values({ ...sample, x: 1.01 })
        .run(),
    ).toThrow(/CHECK/);
    expect(() =>
      handle.db
        .insert(trackSamples)
        .values({ ...sample, score: -1 })
        .run(),
    ).toThrow(/CHECK/);
    expect(() =>
      handle.db
        .insert(trackZones)
        .values({ trackId: track.id, zoneId: zone.id, enterMs: NOW, exitMs: NOW - 1 })
        .run(),
    ).toThrow(/CHECK/);
  });

  it("nulls the preset and pose links of a track when they are deleted", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const preset = handle.db
      .insert(cameraPresets)
      .values({ cameraId: "fake-1", onvifToken: "1", name: "Lawn", createdMs: NOW, updatedMs: NOW })
      .returning()
      .get();
    const pose = handle.db
      .insert(cameraPoseLog)
      .values({
        cameraId: "fake-1",
        tsMs: NOW,
        event: "goto_preset",
        source: "user",
        presetId: preset.id,
      })
      .returning()
      .get();
    insertTrack(handle, { presetId: preset.id, poseLogId: pose.id });
    handle.db.delete(cameraPoseLog).run();
    handle.db.delete(cameraPresets).run();
    expect(handle.db.select().from(tracks).get()).toMatchObject({
      presetId: null,
      poseLogId: null,
    });
  });

  it("validates zone polygons, classes, kind and inertia", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    const zone = insertZone(handle, { classes: JSON.stringify(["dog"]) });
    expect(zone).toMatchObject({ inertia: 3, enabled: true, deletedMs: null, presetId: null });
    const twoPoints = JSON.stringify([
      [0, 0],
      [1, 1],
    ]);
    const tooMany = JSON.stringify(Array.from({ length: 33 }, (_, i) => [i / 33, 0.5]));
    expect(() => insertZone(handle, { polygon: twoPoints })).toThrow(/CHECK/);
    expect(() => insertZone(handle, { polygon: tooMany })).toThrow(/CHECK/);
    expect(() => insertZone(handle, { polygon: "not json" })).toThrow(/CHECK/);
    expect(() => insertZone(handle, { polygon: '{"a":1}' })).toThrow(/CHECK/);
    expect(() => insertZone(handle, { classes: '"dog"' })).toThrow(/CHECK/);
    expect(() => insertZone(handle, { kind: "maybe" as never })).toThrow(/CHECK/);
    expect(() => insertZone(handle, { inertia: 0 })).toThrow(/CHECK/);
  });

  it("keeps one detection_settings row per camera with JSON overrides", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    handle.db
      .insert(detectionSettings)
      .values({ cameraId: "fake-1", overrides: JSON.stringify({ minScore: 0.6 }), updatedMs: NOW })
      .run();
    expect(handle.db.select().from(detectionSettings).get()?.enabled).toBe(true);
    expect(() =>
      handle.db.insert(detectionSettings).values({ cameraId: "fake-1", updatedMs: NOW }).run(),
    ).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => handle.db.update(detectionSettings).set({ overrides: "[1]" }).run()).toThrow(
      /CHECK/,
    );
  });

  it("de-duplicates envelope ids in events_in", () => {
    const { handle } = migratedDb();
    const row = { id: "env-1", bootId: "boot-1", seq: 1, kind: "track.start", receivedMs: NOW };
    handle.db.insert(eventsIn).values(row).run();
    expect(() => handle.db.insert(eventsIn).values(row).run()).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(handle.db.insert(eventsIn).values(row).onConflictDoNothing().run().changes).toBe(0);
  });

  it("records coverage states and rejects unknown ones", () => {
    const { handle } = migratedDb();
    seedCamera(handle);
    handle.db
      .insert(analyticsCoverage)
      .values({ cameraId: "fake-1", startMs: NOW, endMs: NOW + 60_000, state: "analysing" })
      .run();
    const bad = (sql: string) => () => handle.sqlite.prepare(sql).run();
    expect(
      bad(
        "INSERT INTO analytics_coverage (camera_id, start_ms, end_ms, state) VALUES ('fake-1', 0, 1, 'napping')",
      ),
    ).toThrow(/CHECK/);
    expect(
      bad(
        "INSERT INTO analytics_coverage (camera_id, start_ms, end_ms, state) VALUES ('fake-1', 10, 5, 'analysing')",
      ),
    ).toThrow(/CHECK/);
  });

  it("uses the open-track partial index for the boot close-out query", () => {
    const { handle } = migratedDb();
    const plan = handle.sqlite
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM tracks WHERE camera_id = ? AND boot_id <> ? AND end_ms IS NULL",
      )
      .all("fake-1", "boot-2") as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(" ")).toMatch(/tracks_open/);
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

describe("upgrading a phase-1 database", () => {
  it("backs up, adds the analytics tables and keeps every phase-1 row", () => {
    const dir = tempDir();
    const file = join(dir, "doggodash.sqlite");
    const backups = join(dir, "backups");

    // 1. A phase-1 database: only 0000_initial applied, with data.
    const phase1 = openDb(file);
    migrateWithBackup(phase1, backups, { migrationsFolder: migrationsPrefix(dir, 1) });
    seedCamera(phase1);
    phase1.db
      .insert(cameraPresets)
      .values({ cameraId: "fake-1", onvifToken: "1", name: "Lawn", createdMs: NOW, updatedMs: NOW })
      .run();
    phase1.sqlite
      .prepare(
        "INSERT INTO recording_segments (camera_id, stream_kind, path, start_ms, end_ms, duration_ms, bytes, run_id, created_ms) VALUES ('fake-1', 'main', 'fake-1/2026-12-03/21-48-00.mp4', ?, ?, 60000, 1234, 'r1', ?)",
      )
      .run(NOW, NOW + 60_000, NOW);
    phase1.sqlite
      .prepare("INSERT INTO settings (key, value, updated_ms) VALUES ('retentionDays', '30', ?)")
      .run(NOW);
    const dump = (h: typeof phase1) =>
      ["cameras", "camera_presets", "recording_segments", "settings"].map((t) =>
        h.sqlite.prepare(`SELECT * FROM ${t} ORDER BY 1`).all(),
      );
    const before = dump(phase1);
    expect(pendingMigrations(phase1)).toBeGreaterThan(0);
    phase1.sqlite.close();

    // 2. Reopen as the phase-2 server does and migrate with the committed migrations.
    const handle = openDb(file);
    try {
      const result = migrateWithBackup(handle, backups, {
        now: () => new Date(Date.UTC(2026, 11, 4, 9, 0, 0)),
      });
      const journal = JSON.parse(
        readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
      ) as { entries: unknown[] };
      expect(result.applied).toBe(journal.entries.length - 1);
      expect(result.backupFile).toBe(join(backups, "pre-migrate-20261204T090000Z.sqlite"));
      expect(readdirSync(backups)).toEqual(["pre-migrate-20261204T090000Z.sqlite"]);
      expect(pendingMigrations(handle)).toBe(0);
      expect(dump(handle)).toEqual(before);
      expect(handle.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(handle.sqlite.pragma("foreign_keys", { simple: true })).toBe(1);

      // The new tables work against the old rows.
      insertTrack(handle);
      insertZone(handle, { presetId: 1 });
      expect(handle.db.select().from(tracks).all()).toHaveLength(1);

      // The backup is the untouched phase-1 database.
      const copy = openDb(result.backupFile as string);
      try {
        expect(dump(copy)).toEqual(before);
        expect(
          copy.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'tracks'").get(),
        ).toBeUndefined();
      } finally {
        copy.sqlite.close();
      }
    } finally {
      handle.sqlite.close();
    }
  });
});

// Phase 5 statistics tables (migration 0004_stats): rollup_minute, rollup_day, heat_grid,
// rollup_dirty and the DOG_KEY_* sentinels. Synthetic data only.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  CAMERA_KEY_ALL,
  cameras,
  DOG_KEY_HIDDEN,
  DOG_KEY_HOUSEHOLD,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_PERSON,
  DOG_KEY_UNKNOWN,
  dogs,
  HEAT_COLS,
  HEAT_ROWS,
  heatGrid,
  MIGRATIONS_DIR,
  migrateWithBackup,
  openDb,
  pendingMigrations,
  rollupDay,
  rollupDirty,
  rollupMinute,
  tracks,
} from "../src/index.js";
import { migratedDb, tempDir } from "./helpers.js";

const NOW = 1_796_000_000_000;
const MINUTE = 60_000;
const MIN0 = Math.floor(NOW / MINUTE) * MINUTE;
type Handle = ReturnType<typeof migratedDb>["handle"];

function seedCamera(handle: Handle, id = "fake-1") {
  handle.db.insert(cameras).values({ id, name: id, createdMs: NOW, updatedMs: NOW }).run();
}

function setup() {
  const { handle } = migratedDb();
  seedCamera(handle);
  return handle;
}

const cells = () => deflateRawSync(Buffer.alloc(HEAT_COLS * HEAT_ROWS * 4));

describe("dog_key sentinels", () => {
  it("are the documented values", () => {
    expect({
      DOG_KEY_HOUSEHOLD,
      DOG_KEY_UNKNOWN,
      DOG_KEY_HIDDEN,
      DOG_KEY_OTHER_ANIMAL,
      DOG_KEY_PERSON,
      CAMERA_KEY_ALL,
    }).toEqual({
      DOG_KEY_HOUSEHOLD: 0,
      DOG_KEY_UNKNOWN: -1,
      DOG_KEY_HIDDEN: -2,
      DOG_KEY_OTHER_ANIMAL: -3,
      DOG_KEY_PERSON: -4,
      CAMERA_KEY_ALL: "*",
    });
  });
});

describe("rollup_minute", () => {
  it("stores dog and camera rows with zero defaults and upserts on the key", () => {
    const handle = setup();
    const dog = handle.db
      .insert(dogs)
      .values({ name: "Dog A", color: "#e4572e", createdMs: NOW, updatedMs: NOW })
      .returning()
      .get();
    handle.db
      .insert(rollupMinute)
      .values([
        { cameraId: "fake-1", minuteMs: MIN0, dogKey: DOG_KEY_HOUSEHOLD, onlineMs: MINUTE },
        { cameraId: "fake-1", minuteMs: MIN0, dogKey: dog.id, visibleMs: 30_000, distanceBl: 4.5 },
        { cameraId: "fake-1", minuteMs: MIN0, dogKey: DOG_KEY_HIDDEN, visibleMs: 1_000 },
      ])
      .run();
    handle.db
      .insert(rollupMinute)
      .values({ cameraId: "fake-1", minuteMs: MIN0, dogKey: dog.id, visibleMs: 40_000 })
      .onConflictDoUpdate({
        target: [rollupMinute.cameraId, rollupMinute.minuteMs, rollupMinute.dogKey],
        set: { visibleMs: 40_000 },
      })
      .run();
    const row = handle.db
      .select()
      .from(rollupMinute)
      .where(and(eq(rollupMinute.minuteMs, MIN0), eq(rollupMinute.dogKey, dog.id)))
      .get();
    expect(row).toMatchObject({ visibleMs: 40_000, distanceBl: 4.5, barkMs: 0, onlineMs: 0 });
    expect(handle.db.select().from(rollupMinute).all()).toHaveLength(3);
  });

  it.each([
    ["an unaligned minute", { minuteMs: MIN0 + 1 }],
    ["more than a minute of ms", { visibleMs: MINUTE + 1 }],
    ["negative ms", { onlineMs: -1 }],
    ["a negative count", { barkEpisodes: -1 }],
    ["a negative distance", { distanceBl: -0.1 }],
    ["the person key", { dogKey: DOG_KEY_PERSON }],
    ["an unknown camera", { cameraId: "nope" }],
  ])("rejects %s", (_name, overrides) => {
    const handle = setup();
    expect(() =>
      handle.db
        .insert(rollupMinute)
        .values({ cameraId: "fake-1", minuteMs: MIN0, dogKey: 0, ...overrides })
        .run(),
    ).toThrow();
  });

  it("keeps a camera with rollups from being deleted", () => {
    const handle = setup();
    handle.db.insert(rollupMinute).values({ cameraId: "fake-1", minuteMs: MIN0, dogKey: 0 }).run();
    expect(() => handle.db.delete(cameras).where(eq(cameras.id, "fake-1")).run()).toThrow();
  });
});

describe("rollup_day", () => {
  const base = { day: "2026-12-03", cameraKey: CAMERA_KEY_ALL, dogKey: 0, builtMs: NOW };

  it("stores a household row with JSON columns and quality", () => {
    const handle = setup();
    const hourly = JSON.stringify({ visibleMs: Array(24).fill(0) });
    handle.db
      .insert(rollupDay)
      .values({
        ...base,
        pairs: JSON.stringify({ "1-2": 5_000 }),
        hourly,
        expectedMs: 2 * 86_400_000,
        horizonFlags: 3,
      })
      .run();
    handle.db
      .insert(rollupDay)
      .values({ ...base, cameraKey: "fake-1", dogKey: DOG_KEY_UNKNOWN })
      .run();
    const row = handle.db.select().from(rollupDay).where(eq(rollupDay.cameraKey, "*")).get();
    expect(row).toMatchObject({ hourly, horizonFlags: 3, kinds: null, longestBoutEpisodeId: null });
    expect(handle.db.select().from(rollupDay).all()).toHaveLength(2);
  });

  it.each([
    ["a malformed day", { day: "2026-1-03" }],
    ["a non-day string", { day: "yesterday!" }],
    ["invalid JSON", { zones: "{" }],
    ["a JSON array", { kinds: "[1]" }],
    ["negative ms", { visibleMs: -1 }],
    ["negative horizon flags", { horizonFlags: -1 }],
    ["an empty camera key", { cameraKey: "" }],
    ["the person key", { dogKey: DOG_KEY_PERSON }],
  ])("rejects %s", (_name, overrides) => {
    const handle = setup();
    expect(() =>
      handle.db
        .insert(rollupDay)
        .values({ ...base, ...overrides })
        .run(),
    ).toThrow();
  });

  it("rejects a duplicate key", () => {
    const handle = setup();
    handle.db.insert(rollupDay).values(base).run();
    expect(() => handle.db.insert(rollupDay).values(base).run()).toThrow();
  });
});

describe("heat_grid", () => {
  const base = {
    cameraId: "fake-1",
    presetKey: 0,
    day: "2026-12-03",
    period: "day" as const,
    dogKey: 0,
    samples: 10,
    builtMs: NOW,
  };

  it("stores a deflated grid with the default size", () => {
    const handle = setup();
    handle.db
      .insert(heatGrid)
      .values({ ...base, cells: cells() })
      .run();
    handle.db
      .insert(heatGrid)
      .values({ ...base, period: "night", dogKey: DOG_KEY_PERSON, cells: cells() })
      .run();
    const row = handle.db.select().from(heatGrid).where(eq(heatGrid.period, "day")).get();
    expect(row).toMatchObject({ cols: HEAT_COLS, rows: HEAT_ROWS, samples: 10 });
    expect(Buffer.isBuffer(row?.cells)).toBe(true);
  });

  it.each([
    ["an unknown period", { period: "dusk" }],
    ["the unknown dog key", { dogKey: DOG_KEY_UNKNOWN }],
    ["the hidden dog key", { dogKey: DOG_KEY_HIDDEN }],
    ["a negative preset key", { presetKey: -1 }],
    ["an empty grid size", { cols: 0 }],
    ["negative samples", { samples: -1 }],
    ["a malformed day", { day: "03-12-2026" }],
  ])("rejects %s", (_name, overrides) => {
    const handle = setup();
    expect(() =>
      handle.db
        .insert(heatGrid)
        // biome-ignore lint/suspicious/noExplicitAny: invalid values on purpose
        .values({ ...base, cells: cells(), ...(overrides as any) })
        .run(),
    ).toThrow();
  });
});

describe("rollup_dirty", () => {
  it("upserts a day and keeps the first mark", () => {
    const handle = setup();
    const mark = (ms: number, reasons: string) =>
      handle.db
        .insert(rollupDirty)
        .values({ day: "2026-12-03", firstMarkedMs: ms, lastMarkedMs: ms, reasons })
        .onConflictDoUpdate({
          target: rollupDirty.day,
          set: { lastMarkedMs: ms, reasons },
        })
        .run();
    mark(NOW, "track");
    mark(NOW + 5, "track,bark");
    expect(handle.db.select().from(rollupDirty).all()).toEqual([
      { day: "2026-12-03", firstMarkedMs: NOW, lastMarkedMs: NOW + 5, reasons: "track,bark" },
    ]);
  });

  it.each([
    ["a malformed day", { day: "2026/12/03" }],
    ["last before first", { lastMarkedMs: NOW - 1 }],
    ["reasons over 200 chars", { reasons: "x".repeat(201) }],
  ])("rejects %s", (_name, overrides) => {
    const handle = setup();
    expect(() =>
      handle.db
        .insert(rollupDirty)
        .values({ day: "2026-12-03", firstMarkedMs: NOW, lastMarkedMs: NOW, ...overrides })
        .run(),
    ).toThrow();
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

describe("upgrading a phase-4 database", () => {
  it("adds the stats tables and keeps the rows", () => {
    const dir = tempDir();
    const file = join(dir, "doggodash.sqlite");
    const backups = join(dir, "backups");

    const phase4 = openDb(file);
    migrateWithBackup(phase4, backups, { migrationsFolder: migrationsPrefix(dir, 4) });
    // Raw SQL: drizzle inserts would name columns the 0003 schema may not have.
    phase4.sqlite
      .prepare(
        "INSERT INTO cameras (id, name, created_ms, updated_ms) VALUES ('fake-1', 'fake-1', ?, ?)",
      )
      .run(NOW, NOW);
    phase4.sqlite
      .prepare(
        "INSERT INTO dogs (name, color, created_ms, updated_ms) VALUES ('Dog B', '#2e86ab', ?, ?)",
      )
      .run(NOW, NOW);
    phase4.sqlite
      .prepare(
        `INSERT INTO tracks (uuid, camera_id, class, boot_id, start_ms, last_seen_ms, max_score,
           best_ts_ms, best_x, best_y, best_w, best_h, created_ms)
         VALUES ('t-1', 'fake-1', 'dog', 'boot-1', ?, ?, 0.8, ?, 0.2, 0.3, 0.1, 0.2, ?)`,
      )
      .run(NOW, NOW, NOW, NOW);
    expect(pendingMigrations(phase4)).toBeGreaterThan(0);
    phase4.sqlite.close();

    const handle = openDb(file);
    try {
      const result = migrateWithBackup(handle, backups);
      expect(result.applied).toBeGreaterThanOrEqual(1);
      expect(result.backupFile).not.toBeNull();
      expect(pendingMigrations(handle)).toBe(0);
      expect(handle.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(handle.db.select().from(tracks).get()).toMatchObject({ uuid: "t-1" });
      expect(handle.db.select().from(dogs).get()).toMatchObject({ name: "Dog B" });
      // The new tables work against the old rows.
      handle.db
        .insert(rollupMinute)
        .values({ cameraId: "fake-1", minuteMs: MIN0, dogKey: 1, visibleMs: 1_000 })
        .run();
      handle.db
        .insert(rollupDay)
        .values({ day: "2026-12-03", cameraKey: "fake-1", dogKey: 1, builtMs: NOW })
        .run();
      handle.db
        .insert(heatGrid)
        .values({
          cameraId: "fake-1",
          presetKey: 0,
          day: "2026-12-03",
          period: "night",
          dogKey: 1,
          samples: 0,
          cells: cells(),
          builtMs: NOW,
        })
        .run();
      handle.db
        .insert(rollupDirty)
        .values({ day: "2026-12-03", firstMarkedMs: NOW, lastMarkedMs: NOW })
        .run();
      for (const table of ["rollup_minute", "rollup_day", "heat_grid", "rollup_dirty"]) {
        const row = handle.sqlite
          .prepare("SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?")
          .get(table) as { strict: number };
        expect({ table, strict: row.strict }).toEqual({ table, strict: 1 });
      }
    } finally {
      handle.sqlite.close();
    }
  });
});

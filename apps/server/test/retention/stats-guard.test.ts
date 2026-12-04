import { type DbHandle, rollupDirty, settings } from "@doggodash/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  advancePrunedThrough,
  HOLD_BACK_MAX_AGE_MS,
  holdBackCutoff,
  PRUNED_THROUGH_KEY,
  readPrunedThrough,
  staleDirtyDays,
  statsHoldBack,
} from "../../src/retention/stats-guard.js";
import { dayStartMs } from "../../src/stats/time.js";
import { memoryDb } from "../helpers.js";

describe("holdBackCutoff", () => {
  it("keeps the cutoff without a dirty day", () => {
    expect(holdBackCutoff(1_000, null)).toBe(1_000);
  });

  it("clamps the cutoff to an older dirty day start", () => {
    expect(holdBackCutoff(1_000, 400)).toBe(400);
  });

  it("leaves the cutoff alone when the dirty day starts after it", () => {
    expect(holdBackCutoff(1_000, 5_000)).toBe(1_000);
    expect(holdBackCutoff(1_000, 1_000)).toBe(1_000);
  });
});

describe("statsHoldBack", () => {
  let db: DbHandle;

  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.sqlite.close());

  const dirty = (...days: string[]) => {
    for (const day of days) {
      db.db.insert(rollupDirty).values({ day, firstMarkedMs: 1, lastMarkedMs: 2 }).run();
    }
  };

  it("is null while nothing waits for a rebuild", () => {
    expect(statsHoldBack(db.db, (day) => dayStartMs(day, "UTC"))).toBeNull();
  });

  it("returns the oldest dirty day and its start in the stats time zone", () => {
    dirty("2026-11-30", "2025-10-26", "2026-01-15");
    const zone = "Europe/London";
    expect(statsHoldBack(db.db, (day) => dayStartMs(day, zone))).toEqual({
      day: "2025-10-26",
      // British Summer Time until 01:00 UTC that day: the local day began at 23:00 UTC.
      startMs: Date.UTC(2025, 9, 25, 23, 0, 0),
    });
  });

  it("with a bound, skips days first marked too long ago and lists them as stale", () => {
    const now = 100 * 3_600_000;
    db.db
      .insert(rollupDirty)
      .values([
        { day: "2026-01-01", firstMarkedMs: now - HOLD_BACK_MAX_AGE_MS - 1, lastMarkedMs: now },
        { day: "2026-01-02", firstMarkedMs: now - HOLD_BACK_MAX_AGE_MS, lastMarkedMs: now },
        { day: "2026-01-03", firstMarkedMs: now, lastMarkedMs: now },
      ])
      .run();
    const utc = (day: string) => dayStartMs(day, "UTC");
    // Unbounded: the oldest day, however old its mark.
    expect(statsHoldBack(db.db, utc)?.day).toBe("2026-01-01");
    expect(statsHoldBack(db.db, utc, { nowMs: now })?.day).toBe("2026-01-02");
    expect(staleDirtyDays(db.db, { nowMs: now })).toEqual(["2026-01-01"]);
    expect(staleDirtyDays(db.db, { nowMs: now, maxAgeMs: 0 })).toEqual([
      "2026-01-01",
      "2026-01-02",
    ]);
    expect(statsHoldBack(db.db, utc, { nowMs: now + HOLD_BACK_MAX_AGE_MS + 1 })).toBeNull();
  });

  it("skips a row that passes the CHECK but is not a calendar day", () => {
    dirty("2026-02-30", "2026-03-01");
    expect(statsHoldBack(db.db, (day) => dayStartMs(day, "UTC"))).toEqual({
      day: "2026-03-01",
      startMs: Date.UTC(2026, 2, 1),
    });
  });
});

describe("pruned-through watermark", () => {
  let db: DbHandle;

  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.sqlite.close());

  it("reads empty, keeps the max per source, and ignores malformed rows", () => {
    expect(readPrunedThrough(db.db)).toEqual({});
    expect(advancePrunedThrough(db.db, { tracks: 500, barks: 100 }, 1)).toEqual({
      tracks: 500,
      barks: 100,
    });
    advancePrunedThrough(db.db, { tracks: 400, barks: 200, samples: 50 }, 2);
    expect(readPrunedThrough(db.db)).toEqual({ tracks: 500, barks: 200, samples: 50 });

    db.db
      .update(settings)
      .set({ value: '{"tracks":"x","listening":7}' })
      .where(eq(settings.key, PRUNED_THROUGH_KEY))
      .run();
    expect(readPrunedThrough(db.db)).toEqual({ listening: 7 });
    db.db
      .update(settings)
      .set({ value: "not json" })
      .where(eq(settings.key, PRUNED_THROUGH_KEY))
      .run();
    expect(readPrunedThrough(db.db)).toEqual({});
  });
});

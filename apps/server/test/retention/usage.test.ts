import type { DbHandle } from "@doggodash/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cameraUsage,
  dailyUsage,
  freeThresholdBytes,
  GIB,
  meanDailyBytes,
  projectedDaysLeft,
  steadyStateBytes,
  utcDayStart,
} from "../../src/retention/usage.js";
import { memoryDb } from "../helpers.js";
import { addSegment, DAY, insertCamera, MIN } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const TODAY = utcDayStart(NOW);

describe("storage math", () => {
  it("threshold is the larger of min_free_gib and min_free_percent of the volume", () => {
    expect(freeThresholdBytes({ minFreeGib: 100, minFreePercent: 10 }, 2000 * GIB)).toBe(200 * GIB);
    expect(freeThresholdBytes({ minFreeGib: 100, minFreePercent: 10 }, 500 * GIB)).toBe(100 * GIB);
    // Unknown volume size: only the absolute minimum is known.
    expect(freeThresholdBytes({ minFreeGib: 100, minFreePercent: 10 }, null)).toBe(100 * GIB);
    expect(freeThresholdBytes({ minFreeGib: 0, minFreePercent: 0 }, 1e12)).toBe(0);
    expect(Number.isInteger(freeThresholdBytes({ minFreeGib: 0.3, minFreePercent: 0 }, null))).toBe(
      true,
    );
  });

  it("mean daily bytes ignores days without footage", () => {
    expect(meanDailyBytes([])).toBe(0);
    expect(meanDailyBytes([0, 0])).toBe(0);
    expect(meanDailyBytes([10, 20, 0, 30])).toBe(20);
  });

  it("projects days of footage from used + free - threshold at the daily rate", () => {
    // 1 TB used, 2 TB free, 0.4 TB threshold at 100 GB/day -> 26 days.
    expect(
      projectedDaysLeft({
        usedBytes: 1e12,
        freeBytes: 2e12,
        thresholdBytes: 4e11,
        dailyBytes: 1e11,
      }),
    ).toBe(26);
    expect(
      projectedDaysLeft({ usedBytes: 0, freeBytes: 10, thresholdBytes: 100, dailyBytes: 1 }),
    ).toBe(0);
    expect(
      projectedDaysLeft({ usedBytes: 1, freeBytes: 1e9, thresholdBytes: 0, dailyBytes: 0 }),
    ).toBeNull();
    expect(
      projectedDaysLeft({ usedBytes: 1, freeBytes: null, thresholdBytes: 0, dailyBytes: 5 }),
    ).toBeNull();
    expect(
      projectedDaysLeft({ usedBytes: 0, freeBytes: 1000, thresholdBytes: 0, dailyBytes: 300 }),
    ).toBe(3.3);
  });

  it("steady state is retention_days times the daily total", () => {
    expect(steadyStateBytes(14, 32e9)).toBe(448e9);
  });
});

describe("usage queries", () => {
  let handle: DbHandle;
  const seg = (cameraId: string, startMs: number, bytes: number) =>
    addSegment(handle.db, "/nonexistent", { cameraId, startMs, bytes, file: false });

  beforeEach(() => {
    handle = memoryDb();
    insertCamera(handle.db, "fake-1");
    insertCamera(handle.db, "fake-2");
    insertCamera(handle.db, "gone", { archivedMs: 1 });
    insertCamera(handle.db, "gone-with-footage", { archivedMs: 1 });
  });
  afterEach(() => handle.sqlite.close());

  it("sums bytes per camera per UTC day by segment start", () => {
    seg("fake-1", TODAY - DAY - MIN, 100); // 23:59 the day before yesterday
    seg("fake-1", TODAY - DAY, 200);
    seg("fake-1", TODAY - DAY + MIN, 300);
    seg("fake-2", TODAY - DAY, 50);
    seg("fake-1", TODAY, 7);
    expect(dailyUsage(handle.db, TODAY - DAY, TODAY)).toEqual([
      { day: "2026-12-03", cameraId: "fake-1", bytes: 500 },
      { day: "2026-12-03", cameraId: "fake-2", bytes: 50 },
    ]);
  });

  it("rates each camera over the last 7 complete UTC days and lists archived cameras with footage", () => {
    // fake-1: 10 GB on each of the last 7 complete days, plus older and today's footage that must
    // not count.
    for (let d = 1; d <= 7; d++) seg("fake-1", TODAY - d * DAY, 10e9);
    seg("fake-1", TODAY - 8 * DAY, 99e9);
    seg("fake-1", TODAY + MIN, 99e9);
    // fake-2: two complete days only (added recently): mean of the days that have footage.
    seg("fake-2", TODAY - 2 * DAY, 3e9);
    seg("fake-2", TODAY - DAY, 5e9);
    seg("gone-with-footage", TODAY - 3 * DAY, 1e9);

    const usage = cameraUsage(handle.db, NOW);
    expect(usage.map((u) => u.cameraId)).toEqual(["fake-1", "fake-2", "gone-with-footage"]);
    expect(usage[0]).toMatchObject({
      bytes: 70e9 + 2 * 99e9,
      oldestMs: TODAY - 8 * DAY,
      gbPerDay7d: 10,
      dailyBytes: 10e9,
    });
    expect(usage[1]).toMatchObject({ bytes: 8e9, oldestMs: TODAY - 2 * DAY, gbPerDay7d: 4 });
    expect(usage[2]).toMatchObject({ bytes: 1e9, gbPerDay7d: 1 });
  });

  it("reports cameras without footage with zero bytes and no rate", () => {
    expect(cameraUsage(handle.db, NOW)).toEqual([
      { cameraId: "fake-1", bytes: 0, oldestMs: null, gbPerDay7d: 0, dailyBytes: 0 },
      { cameraId: "fake-2", bytes: 0, oldestMs: null, gbPerDay7d: 0, dailyBytes: 0 },
    ]);
  });
});

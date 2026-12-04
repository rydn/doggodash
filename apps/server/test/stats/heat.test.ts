import {
  DOG_KEY_HOUSEHOLD,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_PERSON,
  heatGrid,
  identitySpans,
  trackIdentities,
  trackSamples,
} from "@doggodash/db";
import { and, asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { heatRange, heatRebuildable, rebuildHeat } from "../../src/stats/heat.js";
import { decodeHeat, heatCellIndex, heatTotal } from "../../src/stats/heat-codec.js";
import { OPEN_HORIZONS } from "../../src/stats/sources.js";
import { addDays, HOUR_MS } from "../../src/stats/time.js";
import { addDogTrack, at, CAM1, CAM2, type StatsFixture, seedStatsFixture } from "./fixture.js";

const PLAIN = { correctionDay: -1, heldOutDay: -1, outageDay: -1 } as const;
const STEP = 60_000;

function grids(fx: StatsFixture, day: string) {
  return fx.db
    .select()
    .from(heatGrid)
    .where(eq(heatGrid.day, day))
    .orderBy(
      asc(heatGrid.cameraId),
      asc(heatGrid.presetKey),
      asc(heatGrid.period),
      asc(heatGrid.dogKey),
    )
    .all();
}

function grid(
  fx: StatsFixture,
  day: string,
  cameraId: string,
  presetKey: number,
  period: "day" | "night",
  dogKey: number,
) {
  return fx.db
    .select()
    .from(heatGrid)
    .where(
      and(
        eq(heatGrid.day, day),
        eq(heatGrid.cameraId, cameraId),
        eq(heatGrid.presetKey, presetKey),
        eq(heatGrid.period, period),
        eq(heatGrid.dogKey, dogKey),
      ),
    )
    .get();
}

/** samples per (camera, preset, period, dog_key) of a day. */
function counts(fx: StatsFixture, day: string): Record<string, number> {
  return Object.fromEntries(
    grids(fx, day).map((g) => [`${g.cameraId}/${g.presetKey}/${g.period}/${g.dogKey}`, g.samples]),
  );
}

describe("rebuildHeat", () => {
  it("builds one grid per camera x preset x period x dog_key from the samples", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: STEP });
    const day = fx.days[0] as string;
    const door = fx.presets.door;
    const r = rebuildHeat(fx.db, day, fx.ctx());
    expect(r.skipped).toBe(false);
    const { dogA: A, dogB: B } = fx;
    // One sample a minute. fake-1 at "door": T1 Dog A 30, T2 Dog B 15, P1 person 25; fake-1
    // without a preset: T4 Dog A 5, T7 cat 2; fake-2 (no preset): T3 Dog A 20, T5 unknown 5,
    // T8 pending 1, T6 not ours 4, B1 bird 1. Day 2's tracks are outside day 1's range.
    expect(counts(fx, day)).toEqual({
      [`${CAM1}/${door}/day/${DOG_KEY_PERSON}`]: 25,
      [`${CAM1}/${door}/day/${DOG_KEY_HOUSEHOLD}`]: 45,
      [`${CAM1}/${door}/day/${A}`]: 30,
      [`${CAM1}/${door}/day/${B}`]: 15,
      [`${CAM1}/0/day/${DOG_KEY_OTHER_ANIMAL}`]: 2,
      [`${CAM1}/0/day/${DOG_KEY_HOUSEHOLD}`]: 5,
      [`${CAM1}/0/day/${A}`]: 5,
      [`${CAM2}/0/day/${DOG_KEY_OTHER_ANIMAL}`]: 5,
      [`${CAM2}/0/day/${DOG_KEY_HOUSEHOLD}`]: 26,
      [`${CAM2}/0/day/${A}`]: 20,
    });
    expect(r.rows).toBe(10);
    expect(r.samples).toBe(30 + 15 + 25 + 5 + 2 + 20 + 5 + 1 + 4 + 1);

    // T1's ground point (0.15, 0.7) and T2's (0.65, 0.7).
    const t1Cell = heatCellIndex({ x: 0.1, y: 0.5, w: 0.1, h: 0.2 }) as number;
    const t2Cell = heatCellIndex({ x: 0.6, y: 0.5, w: 0.1, h: 0.2 }) as number;
    const a = decodeHeat(grid(fx, day, CAM1, door, "day", A)?.cells as Buffer);
    expect(a[t1Cell]).toBe(30);
    expect(heatTotal(a)).toBe(30);
    const all = decodeHeat(grid(fx, day, CAM1, door, "day", DOG_KEY_HOUSEHOLD)?.cells as Buffer);
    expect([all[t1Cell], all[t2Cell], heatTotal(all)]).toEqual([30, 15, 45]);
    for (const g of grids(fx, day)) {
      expect(heatTotal(decodeHeat(g.cells))).toBe(g.samples);
      expect([g.cols, g.rows]).toEqual([64, 36]);
    }
  });

  it("night runs from the day's startHour to the next day's endHour", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: STEP });
    const [day, next] = fx.days as [string, string];
    const add = (cameraId: string, startMs: number, minutes: number, dogId: number) =>
      addDogTrack(fx.db, {
        cameraId,
        startMs,
        endMs: startMs + minutes * 60_000,
        auto: { status: "dog", dogId },
        sampleStepMs: STEP,
      });
    add(CAM1, at(day, "23:00"), 10, fx.dogA);
    add(CAM2, at(next, "02:00"), 5, fx.dogB);
    add(CAM2, at(next, "06:58"), 4, fx.dogB); // 2 samples before 07:00, 2 after
    rebuildHeat(fx.db, day, fx.ctx());
    const c = counts(fx, day);
    expect(c[`${CAM1}/0/night/${fx.dogA}`]).toBe(10);
    expect(c[`${CAM2}/0/night/${fx.dogB}`]).toBe(5 + 2);
    expect(c[`${CAM2}/0/night/${DOG_KEY_HOUSEHOLD}`]).toBe(7);
    const range = heatRange(day, fx.ctx());
    expect(range.range).toEqual({ start: at(day, "07:00"), end: at(next, "07:00") });
    rebuildHeat(fx.db, next, fx.ctx());
    expect(counts(fx, next)[`${CAM2}/0/day/${fx.dogB}`]).toBe(2);
  });

  it("a held-out uncorrected track never lands under the matcher's dog", () => {
    const fx = seedStatsFixture({ ...PLAIN, heldOutDay: 0, days: 2, sampleStepMs: STEP });
    const day = fx.days[0] as string;
    const door = fx.presets.door;
    rebuildHeat(fx.db, day, fx.ctx());
    // T1 (auto Dog A, held out) goes only to the all-dogs grid; T2 is corrected to Dog B.
    expect(grid(fx, day, CAM1, door, "day", fx.dogA)).toBeUndefined();
    expect(grid(fx, day, CAM1, door, "day", fx.dogB)?.samples).toBe(15);
    expect(grid(fx, day, CAM1, door, "day", DOG_KEY_HOUSEHOLD)?.samples).toBe(45);
    for (const g of grids(fx, day)) expect(g.dogKey === -1 || g.dogKey === -2).toBe(false);

    // A correction moves it on the next rebuild.
    fx.db
      .update(trackIdentities)
      .set({ correction: "dog", correctionDogId: fx.dogA, correctedMs: 1 })
      .where(eq(trackIdentities.trackId, fx.track("T1", day).id))
      .run();
    rebuildHeat(fx.db, day, fx.ctx());
    expect(grid(fx, day, CAM1, door, "day", fx.dogA)?.samples).toBe(30);
  });

  it("is idempotent and replaces the day's grids", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: STEP });
    const day = fx.days[0] as string;
    rebuildHeat(fx.db, day, fx.ctx());
    const strip = () => grids(fx, day).map(({ builtMs: _b, ...g }) => g);
    const before = strip();
    rebuildHeat(fx.db, day, fx.ctx());
    expect(strip()).toEqual(before);
    // T5 corrected to Dog B: a new Dog B grid on fake-2.
    fx.db
      .update(trackIdentities)
      .set({
        correction: "dog",
        correctionDogId: fx.dogB,
        correctedMs: 1,
        effectiveStatus: "dog",
        effectiveDogId: fx.dogB,
      })
      .where(eq(trackIdentities.trackId, fx.track("T5", day).id))
      .run();
    rebuildHeat(fx.db, day, fx.ctx());
    expect(grid(fx, day, CAM2, 0, "day", fx.dogB)?.samples).toBe(5);
  });

  it("skips a day outside the sample horizon and keeps its stored grids", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: STEP });
    const day = fx.days[0] as string;
    rebuildHeat(fx.db, day, fx.ctx());
    const before = grids(fx, day);
    expect(before.length).toBeGreaterThan(0);
    // Retention prunes the samples; the horizon is now after the day's range start.
    fx.db.delete(trackSamples).run();
    const ctx = fx.ctx(undefined, { ...OPEN_HORIZONS, heat: at(day, "07:00") + 1 });
    expect(heatRebuildable(day, ctx)).toBe(false);
    const r = rebuildHeat(fx.db, day, ctx);
    expect(r).toMatchObject({ skipped: true, rows: 0 });
    expect(grids(fx, day)).toEqual(before);
    // An empty sample table (+Infinity horizon) trusts nothing either.
    expect(
      rebuildHeat(fx.db, day, fx.ctx(undefined, { ...OPEN_HORIZONS, heat: Infinity })).skipped,
    ).toBe(true);
    expect(grids(fx, day)).toEqual(before);
    // The track horizon also guards it (no class or identity without the tracks).
    expect(
      heatRebuildable(
        day,
        fx.ctx(undefined, { ...OPEN_HORIZONS, activity: at(addDays(day, 1), "00:00") }),
      ),
    ).toBe(false);
    // Without the horizon the rebuild would erase the history.
    rebuildHeat(fx.db, day, fx.ctx());
    expect(grids(fx, day)).toEqual([]);
  });

  it("a skipped day drops its per-dog grids when a later held-out span overlaps it", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: STEP });
    const [day, next] = fx.days as [string, string];
    const door = fx.presets.door;
    const built = fx.range.endMs + HOUR_MS;
    rebuildHeat(fx.db, day, fx.ctx(built));
    rebuildHeat(fx.db, next, fx.ctx(built));
    expect(grid(fx, day, CAM1, door, "day", fx.dogA)?.samples).toBe(30);
    const span = (startMs: number, endMs: number, updatedMs: number) =>
      fx.db
        .insert(identitySpans)
        .values({
          cameraId: null,
          startMs,
          endMs,
          complete: true,
          heldOut: true,
          createdMs: 0,
          updatedMs,
        })
        .run();
    // Samples pruned: both days are past the horizon and skipped from now on.
    fx.db.delete(trackSamples).run();
    const later = fx.ctx(built + HOUR_MS, { ...OPEN_HORIZONS, heat: Infinity });
    // A span that was already there when the grids were built changes nothing.
    span(at(day, "08:00"), at(day, "09:00"), built - 1);
    const before = grids(fx, day);
    expect(rebuildHeat(fx.db, day, later).skipped).toBe(true);
    expect(grids(fx, day)).toEqual(before);

    // A span created after the build over the day: its dog grids go, the others stay.
    span(at(day, "08:00"), at(day, "09:00"), built + 1);
    expect(rebuildHeat(fx.db, day, later)).toMatchObject({ skipped: true, rows: 0 });
    const after = grids(fx, day);
    expect(after.filter((g) => g.dogKey > 0)).toEqual([]);
    expect(after).toEqual(before.filter((g) => g.dogKey <= 0));
    expect(grid(fx, day, CAM1, door, "day", DOG_KEY_HOUSEHOLD)?.samples).toBe(45);
    // The next day's range does not reach the span: its grids are kept.
    const nextBefore = grids(fx, next);
    rebuildHeat(fx.db, next, later);
    expect(grids(fx, next)).toEqual(nextBefore);
    expect(nextBefore.some((g) => g.dogKey > 0)).toBe(true);
  });

  it("a day exactly at the horizon is rebuilt", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1, sampleStepMs: STEP });
    const day = fx.days[0] as string;
    const start = heatRange(day, fx.ctx()).range.start;
    expect(start).toBe(at(day, "07:00"));
    const r = rebuildHeat(
      fx.db,
      day,
      fx.ctx(start + 30 * 24 * HOUR_MS, { ...OPEN_HORIZONS, heat: start }),
    );
    expect(r.skipped).toBe(false);
    expect(r.rows).toBeGreaterThan(0);
  });
});

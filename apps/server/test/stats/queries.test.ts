// Read side of the statistics (T9): responses built from synthetic rollups validate against the
// shared schemas, match the rows they come from, clamp quality, survive NULL JSON columns, never
// show a held-out guess under a dog, and compute baseline flags at read time.
import {
  CAMERA_KEY_ALL,
  type Db,
  DOG_KEY_HIDDEN,
  DOG_KEY_HOUSEHOLD,
  DOG_KEY_UNKNOWN,
  identitySpans,
  rollupDay,
  zones,
} from "@doggodash/db";
import {
  statsBarkCalendarSchema,
  statsBaselinesSchema,
  statsDayListSchema,
  statsHeatSchema,
  statsOverviewSchema,
  statsSeriesSchema,
  statsZonesSchema,
} from "@doggodash/shared";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { DEFAULT_ANOMALY_SETTINGS } from "../../src/stats/baselines.js";
import { rebuildDay } from "../../src/stats/day.js";
import { rebuildHeat } from "../../src/stats/heat.js";
import { rebuildMinutes } from "../../src/stats/minute.js";
import {
  barkCalendar,
  baselines,
  coverageShare,
  dayList,
  heat,
  heldOutStaleDays,
  overview,
  parseHourly,
  parseZones,
  type ReadContext,
  series,
  seriesSelect,
  zoneStats,
} from "../../src/stats/queries.js";
import { OPEN_HORIZONS } from "../../src/stats/sources.js";
import {
  addDays,
  type DayKey,
  DEFAULT_NIGHT,
  dayBounds,
  HOUR_MS,
  MINUTE_MS,
} from "../../src/stats/time.js";
import { HORIZON_FLAG } from "../../src/stats/types.js";
import {
  addDogTrack,
  at,
  CAM1,
  CAM2,
  CAMERAS,
  dayRow,
  insertDogs,
  minuteSums,
  type StatsFixture,
  seedStatsFixture,
  statsDb,
} from "./fixture.js";

const MIN = MINUTE_MS;
const PLAIN = { correctionDay: -1, heldOutDay: -1, outageDay: -1 } as const;

/** Builds minutes, days and heat of every fixture day at `nowMs` (default: after the range). */
function buildAll(fx: StatsFixture, nowMs = fx.range.endMs + HOUR_MS): void {
  for (const day of fx.days) buildDay(fx, day, nowMs);
}

function buildDay(fx: StatsFixture, day: DayKey, nowMs: number): void {
  const ctx = fx.ctx(nowMs);
  const { startMs, endMs } = dayBounds(day, fx.tz);
  for (const cam of CAMERAS) rebuildMinutes(fx.db, cam, startMs, endMs, ctx);
  rebuildDay(fx.db, day, ctx);
  rebuildHeat(fx.db, day, ctx);
}

function rc(fx: { tz: string }, nowMs: number): ReadContext {
  return { timezone: fx.tz, nowMs, anomaly: DEFAULT_ANOMALY_SETTINGS, night: DEFAULT_NIGHT };
}

function row(db: Db, day: DayKey, cameraKey: string, dogKey: number) {
  const r = dayRow(db, day, cameraKey, dogKey);
  if (r === undefined) throw new Error(`no rollup_day row ${day} ${cameraKey} ${dogKey}`);
  return r;
}

describe("overview", () => {
  it("reads one day's '*' rows with quality per camera, and validates", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1, sampleStepMs: MIN });
    buildAll(fx);
    const [day] = fx.days as [DayKey];
    const o = statsOverviewSchema.parse(overview(fx.db, day, rc(fx, fx.range.endMs + HOUR_MS)));
    expect(o.day).toBe(day);
    expect(o.timezone).toBe(fx.tz);
    expect(o.builtMs).toBe(fx.range.endMs + HOUR_MS);
    expect(o.dogs.map((d) => d.dogKey)).toEqual([fx.dogA, fx.dogB, DOG_KEY_UNKNOWN]);

    const a = o.dogs[0]?.day;
    // T1 08:00-08:30 on fake-1 plus T3 12:00-12:20 on fake-2, which covers T4 12:10-12:15.
    expect(a?.visibleMs).toBe(50 * MIN);
    expect(a?.activeMs).toBe(35 * MIN);
    expect(a?.restingMs).toBe(15 * MIN);
    expect(a?.restActiveRatio).toBeCloseTo(15 / 35, 9);
    expect(a?.barkMs).toBe(row(fx.db, day, CAMERA_KEY_ALL, fx.dogA).barkMs);
    expect(o.dogs[1]?.day.activeMs).toBe(0);
    expect(o.dogs[1]?.day.restActiveRatio).toBeNull();

    const hh = row(fx.db, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
    expect(o.household.barkMs).toBe(hh.barkMs);
    expect(o.household.barkEpisodes).toBe(hh.barkEpisodes);
    expect(o.household.togetherMs).toBe(hh.togetherMs);
    expect(o.household.personMs).toBe(hh.personMs);
    // The E3 + E4 chain on fake-1: 7 minutes from E3.
    expect(o.household.longestBout).toMatchObject({
      episodeId: fx.episode("E3", day).id,
      cameraId: CAM1,
      durationMs: 7 * MIN,
    });
    expect(o.household.kinds.howl).toBe(40_000);
    expect(o.quality).toMatchObject({ analysed: 1, listening: 1, grade: "good", partial: false });
    expect(o.cameras.map((c) => c.cameraId)).toEqual([CAM1, CAM2]);
    // One day of history only: every flag is insufficient.
    expect(o.dogs[0]?.flags.activeMs.headline.state).toBe("insufficient");
  });

  it("clamps coverage shares to 1 and reads NULL JSON columns as empty", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    buildAll(fx);
    const [day] = fx.days as [DayKey];
    fx.db
      .update(rollupDay)
      .set({
        analysedMs: sql`${rollupDay.expectedMs} * 3`,
        onlineMs: sql`${rollupDay.expectedMs} + 1`,
        tracksIdentified: 99,
      })
      .where(eq(rollupDay.dogKey, DOG_KEY_HOUSEHOLD))
      .run();
    fx.db.update(rollupDay).set({ kinds: null, hourly: null, pairs: null, zones: null }).run();
    const read = rc(fx, fx.range.endMs + HOUR_MS);
    const o = statsOverviewSchema.parse(overview(fx.db, day, read));
    expect(o.quality.analysed).toBe(1);
    expect(o.quality.uptime).toBe(1);
    expect(o.quality.identified).toBe(1);
    for (const c of o.cameras) expect(c.quality.analysed).toBe(1);
    expect(o.household.kinds).toEqual({ bark: 0, howl: 0, whine: 0, growl: 0 });
    expect(o.household.pairs).toEqual({});
    const days = statsDayListSchema.parse(
      dayList(fx.db, { from: day, to: day, dogKey: fx.dogA, camera: CAMERA_KEY_ALL }, read),
    );
    expect(days[0]?.hourly.activeMs).toEqual(new Array(24).fill(0));
    expect(zoneStats(fx.db, { from: day, to: day, dogKey: fx.dogA }, read).zones).toEqual([]);
  });

  it("grades a camera with an outage lower and keeps the household good", () => {
    const fx = seedStatsFixture({ ...PLAIN, outageDay: 0, days: 1 });
    buildAll(fx);
    const [day] = fx.days as [DayKey];
    const o = statsOverviewSchema.parse(overview(fx.db, day, rc(fx, fx.range.endMs + HOUR_MS)));
    const cam2 = o.cameras.find((c) => c.cameraId === CAM2)?.quality;
    expect(cam2?.analysed).toBeCloseTo(22 / 24, 6);
    expect(cam2?.grade).toBe("partial");
    expect(cam2?.uptime).toBeLessThan(1);
    expect(o.quality.analysed).toBeCloseTo(46 / 48, 6);
    expect(o.quality.grade).toBe("good");
  });

  it("measures today's coverage against the time up to the build, not the whole day", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    const [day] = fx.days as [DayKey];
    const noon = dayBounds(day, fx.tz).startMs + 12 * HOUR_MS;
    buildDay(fx, day, noon);
    const hh = row(fx.db, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
    expect(coverageShare(hh, "analysed", fx.tz)).toBeGreaterThan(0.95);
    const o = statsOverviewSchema.parse(overview(fx.db, day, rc(fx, noon)));
    expect(o.quality.grade).toBe("good");
  });

  it("an empty day answers zeros with quality none", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    const o = statsOverviewSchema.parse(overview(fx.db, "2026-01-01", rc(fx, fx.range.endMs)));
    expect(o.builtMs).toBeNull();
    expect(o.quality.grade).toBe("none");
    expect(o.dogs.map((d) => d.dogKey)).toEqual([fx.dogA, fx.dogB]);
    expect(o.dogs[0]?.day.visibleMs).toBe(0);
  });
});

describe("held-out spans", () => {
  it("a fresh build shows the held-out track only on the hidden card", () => {
    const fx = seedStatsFixture({ ...PLAIN, heldOutDay: 0, days: 1 });
    buildAll(fx);
    const [day] = fx.days as [DayKey];
    const o = statsOverviewSchema.parse(overview(fx.db, day, rc(fx, fx.range.endMs + HOUR_MS)));
    const keys = o.dogs.map((d) => d.dogKey);
    expect(keys).toContain(DOG_KEY_HIDDEN);
    // Dog A keeps only fake-2's T3 (T4 lies inside it); T1 is hidden.
    expect(o.dogs.find((d) => d.dogKey === fx.dogA)?.day.visibleMs).toBe(20 * MIN);
    expect(o.dogs.find((d) => d.dogKey === DOG_KEY_HIDDEN)?.day.visibleMs).toBe(30 * MIN);
  });

  it("a span added after the build hides every per-dog answer until the day is rebuilt", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: MIN });
    const built = fx.range.endMs + HOUR_MS;
    buildAll(fx, built);
    const [day, next] = fx.days as [DayKey, DayKey];
    const read = rc(fx, built + HOUR_MS);
    // Before the span Dog A shows T1 on `day`.
    expect(
      dayList(fx.db, { from: day, to: next, dogKey: fx.dogA, camera: "*" }, read),
    ).toHaveLength(2);
    const { startMs, endMs } = dayBounds(day, fx.tz);
    fx.db
      .insert(identitySpans)
      .values({
        cameraId: null,
        startMs: startMs + 7 * HOUR_MS,
        endMs: startMs + 9 * HOUR_MS,
        complete: false,
        heldOut: true,
        createdMs: built + 1,
        updatedMs: built + 1,
      })
      .run();
    expect([...heldOutStaleDays(fx.db, day, next, fx.tz)]).toEqual([day]);

    const o = statsOverviewSchema.parse(overview(fx.db, day, read));
    expect(o.dogs.filter((d) => d.dogKey > 0)).toEqual([]);
    expect(o.household.togetherMs).toBe(0);
    expect(o.household.pairs).toEqual({});
    expect(o.household.barkMs).toBeGreaterThan(0);

    const days = dayList(fx.db, { from: day, to: next, dogKey: fx.dogA, camera: "*" }, read);
    expect(days.map((d) => d.day)).toEqual([next]);
    const hhDays = dayList(fx.db, { from: day, to: next, dogKey: 0, camera: "*" }, read);
    expect(hhDays.map((d) => [d.day, d.togetherMs > 0])).toEqual([
      [day, false],
      [next, true],
    ]);

    const s = series(
      fx.db,
      { from: startMs, to: endMs, step: 3600, camera: "*", dogKey: fx.dogA },
      read,
    );
    expect(s.series.visibleMs.every((v) => v === 0)).toBe(true);
    const all = series(fx.db, { from: startMs, to: endMs, step: 3600, camera: "*" }, read);
    expect(all.series.visibleMs.some((v) => v > 0)).toBe(true);

    const h = heat(
      fx.db,
      {
        camera: CAM1,
        preset: fx.presets.door,
        from: day,
        to: next,
        period: "all",
        dogKey: fx.dogA,
      },
      read,
    );
    expect(h.days).toBe(1);
    const cal = barkCalendar(fx.db, { from: day, to: next, dogKey: fx.dogA }, read);
    expect(cal.days.map((d) => d.day)).toEqual([next]);
    const hhCal = barkCalendar(fx.db, { from: day, to: day, dogKey: 0 }, read);
    expect(hhCal.attribution.filter((a) => a.dogKey > 0)).toEqual([]);
    expect(zoneStats(fx.db, { from: day, to: day, dogKey: fx.dogA }, read).zones).toEqual([]);
    expect(baselines(fx.db, day, fx.dogA, read)).toEqual({ metrics: [] });

    // Rebuilt after the span: Dog A is back, T1 now hidden.
    buildDay(fx, day, built + 2);
    expect(heldOutStaleDays(fx.db, day, next, fx.tz).size).toBe(0);
    const again = statsOverviewSchema.parse(overview(fx.db, day, read));
    expect(again.dogs.find((d) => d.dogKey === fx.dogA)?.day.visibleMs).toBe(20 * MIN);
    expect(again.dogs.find((d) => d.dogKey === DOG_KEY_HIDDEN)?.day.visibleMs).toBe(30 * MIN);
  });
});

describe("held-out spans past the activity horizon", () => {
  it("a span created after the horizon keeps the carried dog rows hidden", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: MIN });
    const built = fx.range.endMs + HOUR_MS;
    buildAll(fx, built);
    const [day, next] = fx.days as [DayKey, DayKey];
    const read = rc(fx, built + HOUR_MS);
    const { startMs, endMs } = dayBounds(day, fx.tz);
    fx.db
      .insert(identitySpans)
      .values({
        cameraId: null,
        startMs: startMs + 7 * HOUR_MS,
        endMs: startMs + 9 * HOUR_MS,
        complete: true,
        heldOut: true,
        createdMs: built + 1,
        updatedMs: built + 1,
      })
      .run();
    // The marked day is rebuilt with its tracks past the horizon: activity and barks carry
    // the matcher's dog keys over, so the day must stay stale.
    const past = { ...OPEN_HORIZONS, activity: endMs, barks: endMs };
    const r = rebuildDay(fx.db, day, fx.ctx(built + 2, past));
    expect(r.kept).toEqual(expect.arrayContaining(["activity", "barks"]));
    expect([...heldOutStaleDays(fx.db, day, next, fx.tz)]).toEqual([day]);
    const days = dayList(fx.db, { from: day, to: next, dogKey: fx.dogA, camera: "*" }, read);
    expect(days.map((d) => d.day)).toEqual([next]);
    const o = statsOverviewSchema.parse(overview(fx.db, day, read));
    expect(o.dogs.filter((d) => d.dogKey > 0)).toEqual([]);
    const s = series(
      fx.db,
      { from: startMs, to: endMs, step: 3600, camera: "*", dogKey: fx.dogA },
      read,
    );
    expect(s.series.visibleMs.every((v) => v === 0)).toBe(true);
  });
});

describe("held-out spans and heat", () => {
  it("heat stays hidden for a dog until the grids, not the day rows, are rebuilt", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: MIN });
    const built = fx.range.endMs + HOUR_MS;
    buildAll(fx, built);
    const [day, next] = fx.days as [DayKey, DayKey];
    const read = rc(fx, built + HOUR_MS);
    const q = {
      camera: CAM1,
      preset: fx.presets.door,
      from: day,
      to: next,
      period: "all" as const,
      dogKey: fx.dogA,
    };
    expect(heat(fx.db, q, read).days).toBe(2);
    const { startMs } = dayBounds(day, fx.tz);
    fx.db
      .insert(identitySpans)
      .values({
        cameraId: null,
        startMs: startMs + 7 * HOUR_MS,
        endMs: startMs + 9 * HOUR_MS,
        complete: true,
        heldOut: true,
        createdMs: built + 1,
        updatedMs: built + 1,
      })
      .run();
    // Only rollup_day is rebuilt (heat skipped past its horizon, or not run yet): the day rows
    // are fresh, the grids still hold T1 under Dog A.
    rebuildDay(fx.db, day, fx.ctx(built + 2));
    expect(heldOutStaleDays(fx.db, day, next, fx.tz).size).toBe(0);
    expect([...heldOutStaleDays(fx.db, day, next, fx.tz, DEFAULT_NIGHT)]).toEqual([day]);
    const h = heat(fx.db, q, read);
    expect([h.days, h.samples]).toEqual([1, 30]);
    // The household grid is not an identity answer and stays.
    expect(heat(fx.db, { ...q, dogKey: 0 }, read).days).toBe(2);
    // Rebuilding the grids lifts it, with T1 now out of Dog A's grid.
    rebuildHeat(fx.db, day, fx.ctx(built + 3));
    expect(heldOutStaleDays(fx.db, day, next, fx.tz, DEFAULT_NIGHT).size).toBe(0);
    const again = heat(fx.db, q, read);
    expect([again.days, again.samples]).toEqual([1, 30]);
  });
});

describe("held-out spans and the night tail", () => {
  it("a span on the next morning before the night ends hides the day's night grid", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: MIN });
    const [day, next] = fx.days as [DayKey, DayKey];
    // Dog A on fake-1 at 02:00 the next morning: part of `day`'s night (19:00 -> 07:00).
    addDogTrack(fx.db, {
      cameraId: CAM1,
      startMs: at(next, "02:00"),
      endMs: at(next, "02:10"),
      auto: { status: "dog", dogId: fx.dogA },
      sampleStepMs: MIN,
    });
    const built = fx.range.endMs + HOUR_MS;
    buildAll(fx, built);
    const read = rc(fx, built + HOUR_MS);
    const q = {
      camera: CAM1,
      preset: 0,
      from: day,
      to: next,
      period: "night" as const,
      dogKey: fx.dogA,
    };
    expect([heat(fx.db, q, read).days, heat(fx.db, q, read).samples]).toEqual([1, 10]);
    fx.db
      .insert(identitySpans)
      .values({
        cameraId: null,
        startMs: at(next, "01:00"),
        endMs: at(next, "03:00"),
        complete: true,
        heldOut: true,
        createdMs: built + 1,
        updatedMs: built + 1,
      })
      .run();
    // The span is on `next`'s calendar day, but only `day`'s heat range (to 07:00) reaches it.
    expect([...heldOutStaleDays(fx.db, day, next, fx.tz, DEFAULT_NIGHT)]).toEqual([day]);
    expect([...heldOutStaleDays(fx.db, day, next, fx.tz)]).toEqual([next]);
    expect(heat(fx.db, q, read).days).toBe(0);
    // A night that does not wrap keeps `day`'s heat inside its calendar day.
    const noWrap = { startHour: 0, endHour: 6 };
    expect([...heldOutStaleDays(fx.db, day, next, fx.tz, noWrap)]).toEqual([next]);
    // The household grid is not an identity answer.
    expect(heat(fx.db, { ...q, dogKey: 0 }, read).days).toBeGreaterThan(0);
    // Rebuilding the night's grids lifts it; the held-out track is now kept from Dog A.
    rebuildHeat(fx.db, day, fx.ctx(built + 2));
    rebuildHeat(fx.db, next, fx.ctx(built + 2));
    expect(heldOutStaleDays(fx.db, day, next, fx.tz, DEFAULT_NIGHT).size).toBe(0);
    expect(heat(fx.db, q, read).days).toBe(0);
  });
});

describe("days and barks calendar", () => {
  it("lists built days with the camera key's quality, per camera and per dog", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 3 });
    buildAll(fx);
    const read = rc(fx, fx.range.endMs + HOUR_MS);
    const [first, , last] = fx.days as [DayKey, DayKey, DayKey];
    const days = statsDayListSchema.parse(
      dayList(
        fx.db,
        { from: addDays(first, -5), to: addDays(last, 5), dogKey: fx.dogA, camera: CAM1 },
        read,
      ),
    );
    expect(days.map((d) => d.day)).toEqual(fx.days);
    const r = row(fx.db, first, CAM1, fx.dogA);
    expect(days[0]).toMatchObject({
      visibleMs: r.visibleMs,
      activeMs: r.activeMs,
      barkMs: r.barkMs,
      personMs: 0,
      togetherMs: 0,
    });
    expect(days[0]?.hourly).toEqual(parseHourly(r.hourly));
    expect(days[0]?.quality.grade).toBe("good");
    const hh = dayList(fx.db, { from: first, to: last, dogKey: 0, camera: CAM1 }, read);
    expect(hh[0]?.personMs).toBe(25 * MIN);
    // Dog B never barks: its days still list, with zeros.
    const b = dayList(fx.db, { from: first, to: last, dogKey: fx.dogB, camera: CAM2 }, read);
    expect(b.map((d) => d.visibleMs)).toEqual([0, 0, 0]);
  });

  it("sums the bark calendar, ranks the longest bouts and attributes per dog key", () => {
    const fx = seedStatsFixture({ days: 4 });
    buildAll(fx);
    const read = rc(fx, fx.range.endMs + HOUR_MS);
    const [first, , , last] = fx.days as [DayKey, DayKey, DayKey, DayKey];
    const cal = statsBarkCalendarSchema.parse(
      barkCalendar(fx.db, { from: first, to: last, dogKey: 0 }, read),
    );
    expect(cal.days).toHaveLength(4);
    for (const d of cal.days) {
      const hh = row(fx.db, d.day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
      expect(d.barkMs).toBe(hh.barkMs);
      expect(d.hours.barkMs.reduce((a, b) => a + b, 0)).toBe(hh.barkMs);
      expect(d.listening).not.toBeNull();
      expect(d.listening).toBeLessThanOrEqual(1);
    }
    expect(cal.longest).toHaveLength(4);
    expect(cal.longest.every((b) => b.durationMs === 7 * MIN)).toBe(true);
    const sums = new Map<number, number>();
    for (const r of fx.db
      .select()
      .from(rollupDay)
      .where(eq(rollupDay.cameraKey, CAMERA_KEY_ALL))
      .all()) {
      if (r.dogKey !== 0 && r.barkMs > 0) sums.set(r.dogKey, (sums.get(r.dogKey) ?? 0) + r.barkMs);
    }
    expect(cal.attribution).toEqual(
      [...sums]
        .sort(([a], [b]) => (a > 0 ? a : 1e9 - a) - (b > 0 ? b : 1e9 - b))
        .map(([dogKey, barkMs]) => ({ dogKey, barkMs })),
    );
    // The held-out day's E1 is attributed to hidden, never to Dog A.
    expect(cal.attribution.find((a) => a.dogKey === DOG_KEY_HIDDEN)?.barkMs).toBe(30_000);
    const a = barkCalendar(fx.db, { from: first, to: last, dogKey: fx.dogA }, read);
    expect(a.days.map((d) => d.barkMs)).toEqual(
      fx.days.map((d) => dayRow(fx.db, d, CAMERA_KEY_ALL, fx.dogA)?.barkMs ?? 0),
    );
  });
});

describe("series", () => {
  it("buckets rollup_minute by step with every column as long as t", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    buildAll(fx);
    const [day] = fx.days as [DayKey];
    const { startMs, endMs } = dayBounds(day, fx.tz);
    const read = rc(fx, endMs + HOUR_MS);
    const s = statsSeriesSchema.parse(
      series(fx.db, { from: startMs, to: endMs, step: 3600, camera: "*", dogKey: fx.dogA }, read),
    );
    expect(s.step).toBe(3600);
    expect(s.t).toHaveLength(24);
    expect(s.t[0]).toBe(startMs / 1000);
    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
    const m1 = minuteSums(fx.db, CAM1, fx.dogA, startMs, endMs);
    const m2 = minuteSums(fx.db, CAM2, fx.dogA, startMs, endMs);
    expect(sum(s.series.visibleMs)).toBe(m1.visibleMs + m2.visibleMs);
    expect(sum(s.series.barkMs)).toBe(m1.barkMs + m2.barkMs);
    expect(sum(s.series.analysedMs)).toBe(2 * 24 * HOUR_MS);
    // 08:00-09:00 holds T1's 30 minutes.
    expect(s.series.visibleMs[8]).toBe(30 * MIN);

    // No dog: dogs, unknown and hidden summed (not other animals); household barking.
    const all = series(fx.db, { from: startMs, to: endMs, step: 3600, camera: "*" }, read);
    expect(sum(all.series.visibleMs)).toBe((35 + 20 + 15 + 6) * MIN);
    expect(sum(all.series.barkMs)).toBe(450_000 + 40_000);
    const cam1 = series(
      fx.db,
      { from: startMs, to: endMs, step: 3600, camera: CAM1, dogKey: fx.dogA },
      read,
    );
    expect(sum(cam1.series.visibleMs)).toBe(35 * MIN);

    // Auto step, unaligned range: buckets start at the step boundary at or before `from`.
    const short = series(
      fx.db,
      {
        from: startMs + 8 * HOUR_MS + 30_500,
        to: startMs + 9 * HOUR_MS,
        camera: CAM1,
        dogKey: fx.dogA,
      },
      read,
    );
    expect(short.step).toBe(60);
    expect(short.t[0]).toBe((startMs + 8 * HOUR_MS) / 1000);
    expect(short.t).toHaveLength(60);
    expect(sum(short.series.visibleMs)).toBe(30 * MIN);
  });

  it("reads rollup_minute through an index, never a full scan", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    const read = rc(fx, fx.range.endMs);
    for (const q of [
      { from: fx.range.startMs, to: fx.range.endMs, camera: "*" },
      { from: fx.range.startMs, to: fx.range.endMs, camera: "*", dogKey: fx.dogA },
      { from: fx.range.startMs, to: fx.range.endMs, camera: CAM1, dogKey: fx.dogA },
    ]) {
      const { sql: text, params } = seriesSelect(fx.db, q, read).toSQL();
      const plan = fx.handle.sqlite
        .prepare(`EXPLAIN QUERY PLAN ${text}`)
        .all(...(params as unknown[])) as { detail: string }[];
      const details = plan.map((p) => p.detail).join(" | ");
      expect(details).toMatch(/SEARCH rollup_minute USING (PRIMARY KEY|INDEX)/);
      expect(details).not.toMatch(/SCAN rollup_minute/);
    }
  });
});

describe("heat", () => {
  it("sums a camera x preset over days, maxCell is the largest cell, presets for the picker", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: MIN });
    buildAll(fx);
    const [day, next] = fx.days as [DayKey, DayKey];
    const read = rc(fx, fx.range.endMs + HOUR_MS);
    const one = statsHeatSchema.parse(
      heat(
        fx.db,
        {
          camera: CAM1,
          preset: fx.presets.door,
          from: day,
          to: day,
          period: "day",
          dogKey: fx.dogA,
        },
        read,
      ),
    );
    expect(one.samples).toBe(30);
    expect(one.maxCell).toBe(30);
    expect(one.days).toBe(1);
    const two = statsHeatSchema.parse(
      heat(
        fx.db,
        {
          camera: CAM1,
          preset: fx.presets.door,
          from: day,
          to: next,
          period: "all",
          dogKey: fx.dogA,
        },
        read,
      ),
    );
    expect(two.samples).toBe(60);
    expect(two.maxCell).toBe(Math.max(...two.cells));
    expect(two.days).toBe(2);
    expect(two.presets).toEqual([
      { presetKey: 0, name: null, days: 2 },
      { presetKey: fx.presets.door, name: "door", days: 2 },
    ]);
    const night = heat(
      fx.db,
      {
        camera: CAM1,
        preset: fx.presets.door,
        from: day,
        to: next,
        period: "night",
        dogKey: fx.dogA,
      },
      read,
    );
    expect([night.samples, night.maxCell, night.days]).toEqual([0, 0, 0]);
    const none = statsHeatSchema.parse(
      heat(
        fx.db,
        { camera: CAM2, preset: 999, from: day, to: day, period: "all", dogKey: 0 },
        read,
      ),
    );
    expect(none.cells).toHaveLength(64 * 36);
    expect(none.maxCell).toBe(0);
  });
});

describe("zones", () => {
  it("sums dwell, visits and transitions per dog key with names from the zones table", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 3 });
    buildAll(fx);
    const [first, , last] = fx.days as [DayKey, DayKey, DayKey];
    const read = rc(fx, fx.range.endMs + HOUR_MS);
    const z = statsZonesSchema.parse(
      zoneStats(fx.db, { from: first, to: last, dogKey: fx.dogA }, read),
    );
    expect(z.zones).toEqual([
      {
        zoneId: fx.zones.bed,
        name: "bed",
        cameraId: CAM1,
        deleted: false,
        dwellMs: 3 * 15 * MIN,
        visits: 3,
        meanDwellMs: 15 * MIN,
      },
      {
        zoneId: fx.zones.door,
        name: "door",
        cameraId: CAM1,
        deleted: false,
        dwellMs: 3 * 10 * MIN,
        visits: 3,
        meanDwellMs: 10 * MIN,
      },
    ]);
    expect(z.transitions).toEqual([
      { fromZoneId: fx.zones.door, toZoneId: fx.zones.bed, count: 3 },
    ]);

    fx.db.update(zones).set({ deletedMs: 1 }).where(eq(zones.id, fx.zones.bed)).run();
    const after = zoneStats(fx.db, { from: first, to: last, dogKey: fx.dogA }, read);
    expect(after.zones.find((x) => x.zoneId === fx.zones.bed)).toMatchObject({
      name: "bed",
      deleted: true,
    });
    // dog_key 0: every dog merged, the unknown yard visit too.
    const all = zoneStats(fx.db, { from: first, to: last, dogKey: 0 }, read);
    expect(all.zones.find((x) => x.zoneId === fx.zones.yard)?.visits).toBe(3);
  });

  it("parseZones drops malformed entries", () => {
    const z = parseZones(
      JSON.stringify({
        "4": { visits: 2, dwellMs: 10, transitionsFrom: { "3": 1, x: 2, "0": 1 } },
        bad: {},
        "-1": {},
      }),
    );
    expect([...z.keys()]).toEqual([4]);
    expect([...(z.get(4)?.transitionsFrom ?? [])]).toEqual([[3, 1]]);
    expect(parseZones("not json").size).toBe(0);
    expect(parseZones(null).size).toBe(0);
  });
});

describe("baselines", () => {
  const TZ = "UTC";
  const DAY = 24 * HOUR_MS;

  /** 28 built history days ending the day before `day` (Dog A active 60-64 min), then `day`. */
  function seedHistory(opts: {
    todayActiveMs: number;
    todayAnalysed?: number;
    skipDogDay?: DayKey;
  }) {
    const handle = statsDb();
    const { db } = handle;
    const { dogA } = insertDogs(db);
    const day = "2026-06-30";
    const put = (d: DayKey, dogKey: number, values: Partial<typeof rollupDay.$inferInsert>) =>
      db
        .insert(rollupDay)
        .values({
          day: d,
          cameraKey: CAMERA_KEY_ALL,
          dogKey,
          builtMs: dayBounds(d, TZ).endMs,
          ...values,
        })
        .run();
    for (let i = 28; i >= 0; i--) {
      const d = addDays(day, -i);
      const today = i === 0;
      put(d, DOG_KEY_HOUSEHOLD, {
        expectedMs: 2 * DAY,
        onlineMs: 2 * DAY,
        analysedMs: today ? (opts.todayAnalysed ?? 2 * DAY) : 2 * DAY,
        listeningMs: 2 * DAY,
        barkMs: 5 * MIN,
        barkEpisodes: 4,
        togetherMs: 20 * MIN,
      });
      if (d === opts.skipDogDay) continue;
      put(d, dogA, {
        activeMs: today ? opts.todayActiveMs : (60 + (i % 5)) * MIN,
        visibleMs: 90 * MIN,
      });
    }
    return {
      handle,
      db,
      dogA,
      day,
      read: {
        timezone: TZ,
        nowMs: dayBounds(day, TZ).endMs + 1,
        anomaly: DEFAULT_ANOMALY_SETTINGS,
        night: DEFAULT_NIGHT,
      },
    };
  }

  it("flags a 3x day high and a missing dog low, both windows", () => {
    const high = seedHistory({ todayActiveMs: 200 * MIN });
    const b = statsBaselinesSchema.parse(baselines(high.db, high.day, high.dogA, high.read));
    expect(b.metrics.map((m) => m.metric)).toEqual([
      "activeMs",
      "restingMs",
      "visibleMs",
      "barkMs",
    ]);
    const active = b.metrics[0];
    expect(active?.value).toBe(200 * MIN);
    expect(active?.w7).toMatchObject({ window: 7, state: "high", validDays: 7 });
    expect(active?.w28).toMatchObject({
      window: 28,
      state: "high",
      validDays: 28,
      median: 62 * MIN,
    });
    expect(active?.headline).toEqual(active?.w28);
    expect(b.metrics[2]?.headline.state).toBe("normal");

    const low = seedHistory({ todayActiveMs: 0 });
    const l = baselines(low.db, low.day, low.dogA, low.read).metrics[0];
    expect(l?.headline.state).toBe("low");
    // A camera outage must not look like a lazy dog.
    const outage = seedHistory({ todayActiveMs: 0, todayAnalysed: DAY / 2 });
    expect(
      baselines(outage.db, outage.day, outage.dogA, outage.read).metrics[0]?.headline.state,
    ).toBe("normal");
  });

  it("a built day without a dog row counts as 0; poor or partial days are not history", () => {
    const s = seedHistory({ todayActiveMs: 62 * MIN, skipDogDay: "2026-06-29" });
    const w7 = baselines(s.db, s.day, s.dogA, s.read).metrics[0]?.w7;
    expect(w7?.validDays).toBe(7);
    s.db
      .update(rollupDay)
      .set({ analysedMs: DAY })
      .where(and(eq(rollupDay.day, "2026-06-28"), eq(rollupDay.dogKey, DOG_KEY_HOUSEHOLD)))
      .run();
    s.db
      .update(rollupDay)
      .set({ horizonFlags: HORIZON_FLAG.activity })
      .where(eq(rollupDay.day, "2026-06-27"))
      .run();
    const after = baselines(s.db, s.day, s.dogA, s.read).metrics;
    expect(after[0]?.w7.validDays).toBe(5);
    // Barking rests on listening and the barks bit: neither change touches it.
    expect(after[3]?.w7.validDays).toBe(7);
    s.db
      .update(rollupDay)
      .set({ horizonFlags: HORIZON_FLAG.barks })
      .where(eq(rollupDay.day, "2026-06-26"))
      .run();
    expect(baselines(s.db, s.day, s.dogA, s.read).metrics[3]?.w7.validDays).toBe(6);
  });

  it("household metrics and the overview embed the same flags", () => {
    const s = seedHistory({ todayActiveMs: 200 * MIN });
    const b = statsBaselinesSchema.parse(baselines(s.db, s.day, DOG_KEY_HOUSEHOLD, s.read));
    expect(b.metrics.map((m) => m.metric)).toEqual(["barkMs", "barkEpisodes", "togetherMs"]);
    expect(b.metrics.every((m) => m.headline.state === "normal")).toBe(true);
    const o = statsOverviewSchema.parse(overview(s.db, s.day, s.read));
    const active = baselines(s.db, s.day, s.dogA, s.read).metrics[0];
    const card = o.dogs.find((d) => d.dogKey === s.dogA);
    expect(card?.flags.activeMs).toEqual({
      w7: active?.w7,
      w28: active?.w28,
      headline: active?.headline,
    });
    expect(o.household.flags.barkMs).toEqual({
      w7: b.metrics[0]?.w7,
      w28: b.metrics[0]?.w28,
      headline: b.metrics[0]?.headline,
    });
  });

  it("too little history is insufficient", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 3 });
    buildAll(fx);
    const read = rc(fx, fx.range.endMs + HOUR_MS);
    const m = baselines(fx.db, fx.days[2] as DayKey, fx.dogA, read).metrics[0];
    expect(m?.w7).toMatchObject({ state: "insufficient", validDays: 2 });
    expect(m?.headline.window).toBe(7);
  });
});

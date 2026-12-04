import {
  activitySegments,
  audioLabels,
  barkEpisodes,
  CAMERA_KEY_ALL,
  DOG_KEY_HIDDEN,
  DOG_KEY_HOUSEHOLD,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_UNKNOWN,
  rollupDay,
  streamHealth,
  trackIdentities,
} from "@doggodash/db";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  DAY_GROUPS,
  type HourlyJson,
  REST_BRIDGE_MS,
  rebuildDay,
  unionDistance,
} from "../../src/stats/day.js";
import { minuteChunks, rebuildMinutes } from "../../src/stats/minute.js";
import { OPEN_HORIZONS } from "../../src/stats/sources.js";
import { dayBounds, HOUR_MS, MINUTE_MS } from "../../src/stats/time.js";
import { HORIZON_FLAG, type Horizons } from "../../src/stats/types.js";
import {
  addDogTrack,
  at,
  CAM1,
  CAM2,
  CAMERAS,
  dayDogKeys,
  dayRow,
  minuteSums,
  NORMAL_DAY_TRUTH,
  type StatsFixture,
  seedStatsFixture,
} from "./fixture.js";

const MIN = MINUTE_MS;
const PLAIN = { correctionDay: -1, heldOutDay: -1, outageDay: -1 } as const;

function row(fx: StatsFixture, day: string, cameraKey: string, dogKey: number) {
  const r = dayRow(fx.db, day, cameraKey, dogKey);
  if (r === undefined) throw new Error(`no rollup_day row ${day} ${cameraKey} ${dogKey}`);
  return r;
}

function hourly(r: { hourly: string | null }): HourlyJson {
  return JSON.parse(r.hourly as string) as HourlyJson;
}

function withHorizons(fx: StatsFixture, h: Partial<Horizons>) {
  return fx.ctx(undefined, { ...OPEN_HORIZONS, ...h });
}

function correctTo(fx: StatsFixture, trackId: number, dogId: number) {
  fx.db
    .update(trackIdentities)
    .set({
      correction: "dog",
      correctionDogId: dogId,
      correctedMs: 1,
      effectiveStatus: "dog",
      effectiveDogId: dogId,
    })
    .where(eq(trackIdentities.trackId, trackId))
    .run();
}

function dump(fx: StatsFixture, day: string) {
  return fx.db
    .select()
    .from(rollupDay)
    .where(eq(rollupDay.day, day))
    .orderBy(asc(rollupDay.cameraKey), asc(rollupDay.dogKey))
    .all()
    .map(({ builtMs: _b, ...r }) => r);
}

describe("unionDistance", () => {
  it("sums one camera's segments and takes the larger speed across cameras", () => {
    const seg = (cameraId: string, start: number, end: number, speed: number) => ({
      cameraId,
      start,
      end,
      speed,
      state: "walking" as const,
    });
    expect(unionDistance([seg("a", 0, 10_000, 1), seg("a", 5_000, 10_000, 1)])).toBe(15);
    expect(unionDistance([seg("a", 0, 10_000, 1), seg("b", 5_000, 15_000, 2)])).toBe(25);
    expect(
      unionDistance([{ cameraId: "a", start: 0, end: 10_000, speed: 3, state: "stationary" }]),
    ).toBe(0);
  });
});

describe("rebuildDay: a normal day", () => {
  const fx = seedStatsFixture(PLAIN);
  const day = fx.days[0] as string;
  const t = (time: string) => at(day, time, fx.tz);
  const result = rebuildDay(fx.db, day, fx.ctx());

  it("rebuilds every group and writes one household row per camera key", () => {
    expect(result.rebuilt).toEqual([...DAY_GROUPS]);
    expect(result.kept).toEqual([]);
    expect(result.horizonFlags).toBe(0);
    for (const c of [...CAMERAS, CAMERA_KEY_ALL]) {
      expect(row(fx, day, c, DOG_KEY_HOUSEHOLD).horizonFlags).toBe(0);
    }
    expect(dayDogKeys(fx.db, day)).toEqual(
      [DOG_KEY_OTHER_ANIMAL, DOG_KEY_UNKNOWN, DOG_KEY_HOUSEHOLD, fx.dogA, fx.dogB].sort(
        (a, b) => a - b,
      ),
    );
  });

  it("camera rows match the hand-computed truth and the minute rollups", () => {
    const truth = NORMAL_DAY_TRUTH;
    const a1 = row(fx, day, CAM1, fx.dogA);
    expect(a1).toMatchObject({
      visibleMs: truth[CAM1].dogA.visibleMs,
      activeMs: truth[CAM1].dogA.activeMs,
      runningMs: truth[CAM1].dogA.runningMs,
      restingMs: truth[CAM1].dogA.restingMs,
      barkMs: truth[CAM1].dogA.barkMs,
      barkEpisodes: 1,
      barkCount: 5,
      longestRestMs: 15 * MIN,
      longestRestStartMs: t("08:10"),
      firstActiveMs: t("08:00"),
      lastActiveMs: t("12:15"),
    });
    expect(a1.distanceBl).toBeCloseTo(truth[CAM1].dogA.distanceBl, 6);
    const c1 = row(fx, day, CAM1, DOG_KEY_HOUSEHOLD);
    expect(c1).toMatchObject({ ...truth[CAM1].camera, longestBoutMs: 420_000 });

    // Every camera row equals the sum of the day's rollup_minute rows.
    const { startMs, endMs } = dayBounds(day, fx.tz);
    for (const cameraId of CAMERAS) {
      for (const c of minuteChunks(startMs, endMs)) {
        rebuildMinutes(fx.db, cameraId, c.start, c.end, fx.ctx());
      }
      for (const dogKey of [fx.dogA, fx.dogB, DOG_KEY_UNKNOWN, DOG_KEY_OTHER_ANIMAL]) {
        const m = minuteSums(fx.db, cameraId, dogKey, startMs, endMs);
        const d = dayRow(fx.db, day, cameraId, dogKey);
        expect({
          visibleMs: d?.visibleMs ?? 0,
          activeMs: d?.activeMs ?? 0,
          restingMs: d?.restingMs ?? 0,
          barkMs: d?.barkMs ?? 0,
          barkEpisodes: d?.barkEpisodes ?? 0,
        }).toEqual({
          visibleMs: m.visibleMs,
          activeMs: m.activeMs,
          restingMs: m.restingMs,
          barkMs: m.barkMs,
          barkEpisodes: m.barkEpisodes,
        });
        expect(d?.distanceBl ?? 0).toBeCloseTo(m.distanceBl, 6);
      }
      const m0 = minuteSums(fx.db, cameraId, DOG_KEY_HOUSEHOLD, startMs, endMs);
      const d0 = row(fx, day, cameraId, DOG_KEY_HOUSEHOLD);
      for (const k of [
        "personMs",
        "otherAnimalMs",
        "dogPersonMs",
        "togetherMs",
        "barkMs",
        "barkEpisodes",
        "barkCount",
        "onlineMs",
        "analysedMs",
        "listeningMs",
      ] as const) {
        expect([k, d0[k]]).toEqual([k, m0[k]]);
      }
    }
  });

  it("the '*' row is a union across cameras: a dog seen by both counts once", () => {
    // Dog A: fake-1 08:00-08:30 + 12:10-12:15, fake-2 12:00-12:20 (12:10-12:15 seen twice).
    const a = row(fx, day, CAMERA_KEY_ALL, fx.dogA);
    expect(a).toMatchObject({
      visibleMs: 50 * MIN,
      activeMs: 35 * MIN,
      runningMs: 5 * MIN,
      restingMs: 15 * MIN,
      longestRestMs: 15 * MIN,
      longestRestStartMs: t("08:10"),
      firstActiveMs: t("08:00"),
      lastActiveMs: t("12:20"),
      barkMs: 70_000,
      barkEpisodes: 2,
      barkCount: 5,
      longestBoutMs: 40_000,
      longestBoutCameraId: CAM2,
      longestBoutStartMs: t("12:05"),
      longestBoutEpisodeId: fx.episode("E7", day).id,
    });
    // 1200 + 1200 body lengths, minus the 5 minutes at 1 bl/s seen by both cameras.
    expect(a.distanceBl).toBeCloseTo(2100, 6);
    expect(JSON.parse(a.kinds as string)).toEqual({
      bark: 30_000,
      howl: 40_000,
      whine: 0,
      growl: 0,
    });
    const h = hourly(a);
    for (const arr of Object.values(h)) expect(arr).toHaveLength(24);
    expect(h.visibleMs[8]).toBe(30 * MIN);
    expect(h.visibleMs[12]).toBe(20 * MIN);
    expect(h.activeMs[8]).toBe(15 * MIN);
    expect(h.restingMs[8]).toBe(15 * MIN);
    expect(h.barkMs[8]).toBe(30_000);
    expect(h.barkMs[12]).toBe(40_000);
    expect(h.barkEpisodes[12]).toBe(1);

    expect(row(fx, day, CAMERA_KEY_ALL, fx.dogB)).toMatchObject({
      visibleMs: 15 * MIN,
      activeMs: 0,
      restingMs: 15 * MIN,
      longestRestMs: 15 * MIN,
      firstActiveMs: null,
      lastActiveMs: null,
    });
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_UNKNOWN).visibleMs).toBe(6 * MIN);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_OTHER_ANIMAL).visibleMs).toBe(6 * MIN);
  });

  it("the '*' household row: together, pairs, persons, barks, longest bout chain", () => {
    const all = row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
    expect(all).toMatchObject({
      // Our dogs (known, unknown, hidden): Dog A 50 min (Dog B inside it) + unknown 6 min.
      visibleMs: 56 * MIN,
      personMs: 25 * MIN,
      otherAnimalMs: 6 * MIN,
      dogPersonMs: 15 * MIN,
      togetherMs: 15 * MIN,
      // E1 + E3 + E4 + E7; the duplicate E2, rejected E5 and not_dog E6 never count.
      barkMs: 490_000,
      barkEpisodes: 4,
      barkCount: 55,
      // E3 + its continuation E4 are one bout.
      longestBoutMs: 420_000,
      longestBoutEpisodeId: fx.episode("E3", day).id,
      longestBoutCameraId: CAM1,
      longestBoutStartMs: t("21:00"),
    });
    expect(all.distanceBl).toBeCloseTo(2100 + 360, 6);
    expect(JSON.parse(all.pairs as string)).toEqual({ [`${fx.dogA}-${fx.dogB}`]: 15 * MIN });
    expect(JSON.parse(all.kinds as string)).toEqual({
      bark: 450_000,
      howl: 40_000,
      whine: 0,
      growl: 0,
    });
    expect(hourly(all).barkEpisodes[21]).toBe(2);
    expect(row(fx, day, CAM1, DOG_KEY_HOUSEHOLD).pairs).toBeNull();
  });

  it("zones per dog key, merged under the household row", () => {
    const zA = JSON.parse(row(fx, day, CAMERA_KEY_ALL, fx.dogA).zones as string);
    expect(zA).toEqual({
      [fx.zones.door]: { visits: 1, dwellMs: 10 * MIN, transitionsFrom: {} },
      [fx.zones.bed]: { visits: 1, dwellMs: 15 * MIN, transitionsFrom: { [fx.zones.door]: 1 } },
    });
    const zU = JSON.parse(row(fx, day, CAM2, DOG_KEY_UNKNOWN).zones as string);
    expect(zU).toEqual({ [fx.zones.yard]: { visits: 1, dwellMs: 5 * MIN, transitionsFrom: {} } });
    const z0 = JSON.parse(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD).zones as string);
    expect(Object.keys(z0).map(Number).sort()).toEqual(
      [fx.zones.door, fx.zones.bed, fx.zones.yard].sort(),
    );
    expect(row(fx, day, CAM2, fx.dogA).zones).toBeNull();
  });

  it("data quality sits on the household rows", () => {
    const all = row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
    expect(all).toMatchObject({
      expectedMs: 2 * 24 * HOUR_MS,
      // fake-1 03:00-03:10: main offline but sub online still counts.
      onlineMs: 2 * 24 * HOUR_MS,
      analysedMs: 2 * 24 * HOUR_MS,
      listeningMs: 2 * 24 * HOUR_MS,
      tracks: 8,
      tracksIdentified: 4,
      tracksUnknown: 2,
      tracksHidden: 0,
      corrections: 0,
      embeddings: 18,
    });
    expect(row(fx, day, CAM1, DOG_KEY_HOUSEHOLD)).toMatchObject({
      expectedMs: 24 * HOUR_MS,
      tracks: 4,
      tracksIdentified: 3,
      embeddings: 9,
    });
    // Quality columns are never on dog rows.
    expect(row(fx, day, CAMERA_KEY_ALL, fx.dogA)).toMatchObject({ tracks: 0, expectedMs: 0 });
  });

  it("is idempotent", () => {
    const before = dump(fx, day);
    rebuildDay(fx.db, day, fx.ctx());
    expect(dump(fx, day)).toEqual(before);
  });
});

describe("rebuildDay: special days", () => {
  const fx = seedStatsFixture();
  for (const day of fx.days) rebuildDay(fx.db, day, fx.ctx());

  it("a correction moves the track to the corrected dog", () => {
    const day = fx.days[1] as string;
    expect(row(fx, day, CAMERA_KEY_ALL, fx.dogB).visibleMs).toBe(20 * MIN);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_UNKNOWN).visibleMs).toBe(1 * MIN);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD).corrections).toBe(1);
  });

  it("a held-out uncorrected track is hidden, never under the matcher's dog", () => {
    const day = fx.days[2] as string;
    const a = row(fx, day, CAMERA_KEY_ALL, fx.dogA);
    expect(a.visibleMs).toBe(20 * MIN);
    expect(hourly(a).visibleMs[8]).toBe(0);
    expect(a.barkMs).toBe(40_000);
    expect(a.zones).toBeNull();
    expect(dayRow(fx.db, day, CAM1, fx.dogA)?.visibleMs).toBe(5 * MIN);
    const hidden = row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HIDDEN);
    expect(hidden).toMatchObject({ visibleMs: 30 * MIN, barkMs: 30_000, barkEpisodes: 1 });
    expect(
      Object.keys(JSON.parse(hidden.zones as string))
        .map(Number)
        .sort(),
    ).toEqual([fx.zones.door, fx.zones.bed].sort());
    // T2 is corrected (auto Dog A -> Dog B): the correction counts inside the span.
    expect(row(fx, day, CAMERA_KEY_ALL, fx.dogB).visibleMs).toBe(15 * MIN);
    const all = row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
    expect(all).toMatchObject({
      togetherMs: 0,
      tracksHidden: 1,
      corrections: 1,
      tracksIdentified: 3,
    });
    expect(JSON.parse(all.pairs as string)).toEqual({});
  });

  it("the spring-forward day is 23 h and keeps 24 hourly slots", () => {
    const day = fx.days[3] as string;
    expect(day).toBe("2026-03-29");
    const all = row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
    expect(all.expectedMs).toBe(2 * 23 * HOUR_MS);
    expect(row(fx, day, CAM1, DOG_KEY_HOUSEHOLD).onlineMs).toBe(23 * HOUR_MS);
    // The fake-2 outage 11:00-13:00.
    expect(row(fx, day, CAM2, DOG_KEY_HOUSEHOLD)).toMatchObject({
      onlineMs: 21 * HOUR_MS,
      analysedMs: 21 * HOUR_MS,
      listeningMs: 21 * HOUR_MS,
    });
    for (const arr of Object.values(hourly(all))) expect(arr).toHaveLength(24);
  });
});

describe("rebuildDay: DST hourly arrays", () => {
  it("spring forward: the skipped hour stays 0", () => {
    const fx = seedStatsFixture({ ...PLAIN, firstDay: "2026-03-29", days: 1 });
    const day = "2026-03-29";
    addDogTrack(fx.db, {
      cameraId: CAM1,
      startMs: at(day, "00:30"),
      endMs: at(day, "03:00"),
      auto: { status: "dog", dogId: fx.dogB },
    });
    rebuildDay(fx.db, day, fx.ctx());
    const b = row(fx, day, CAMERA_KEY_ALL, fx.dogB);
    expect(b.visibleMs).toBe(15 * MIN + 90 * MIN);
    const h = hourly(b);
    expect([h.visibleMs[0], h.visibleMs[1], h.visibleMs[2]]).toEqual([30 * MIN, 0, 60 * MIN]);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD).expectedMs).toBe(2 * 23 * HOUR_MS);
  });

  it("fall back: the repeated hour is summed into its slot and the day is 25 h", () => {
    const fx = seedStatsFixture({ ...PLAIN, firstDay: "2026-10-25", days: 1 });
    const day = "2026-10-25";
    const start = at(day, "00:30");
    addDogTrack(fx.db, {
      cameraId: CAM2,
      startMs: start,
      endMs: start + 3 * HOUR_MS,
      auto: { status: "dog", dogId: fx.dogB },
    });
    rebuildDay(fx.db, day, fx.ctx());
    const h = hourly(row(fx, day, CAMERA_KEY_ALL, fx.dogB));
    expect([h.visibleMs[0], h.visibleMs[1], h.visibleMs[2]]).toEqual([
      30 * MIN,
      120 * MIN,
      30 * MIN,
    ]);
    expect(h.visibleMs.reduce((a, b) => a + b, 0)).toBe(3 * HOUR_MS + 15 * MIN);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD)).toMatchObject({
      expectedMs: 2 * 25 * HOUR_MS,
      onlineMs: 2 * 25 * HOUR_MS,
    });
  });

  it("New York and Sydney days have 24 slots too", () => {
    for (const [tz, day, hours] of [
      ["America/New_York", "2026-03-08", 23],
      ["Australia/Sydney", "2026-04-05", 25],
    ] as const) {
      const fx = seedStatsFixture({ ...PLAIN, tz, firstDay: day, days: 1 });
      rebuildDay(fx.db, day, fx.ctx());
      const all = row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
      expect(all.expectedMs).toBe(2 * hours * HOUR_MS);
      for (const arr of Object.values(hourly(all))) expect(arr).toHaveLength(24);
      expect(row(fx, day, CAMERA_KEY_ALL, fx.dogA).visibleMs).toBe(50 * MIN);
    }
  });
});

describe("rebuildDay: longest rest", () => {
  it("bridges gaps up to REST_BRIDGE_MS across tracks and cameras, not longer ones", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    const day = fx.days[0] as string;
    const t = (time: string) => at(day, time, fx.tz);
    // Dog B rests 08:05-08:20 on fake-1 (fixture). Add rests that continue it on fake-2 after a
    // 60 s gap (bridged) and then after a 61 s gap (a new rest).
    const rest = (cameraId: string, startMs: number, endMs: number) =>
      addDogTrack(fx.db, {
        cameraId,
        startMs,
        endMs,
        auto: { status: "dog", dogId: fx.dogB },
        segments: [{ state: "stationary", startMs, endMs }],
      });
    rest(CAM2, t("08:20") + REST_BRIDGE_MS, t("08:40"));
    rest(CAM1, t("08:40") + REST_BRIDGE_MS + 1000, t("09:30"));
    rebuildDay(fx.db, day, fx.ctx());
    const b = row(fx, day, CAMERA_KEY_ALL, fx.dogB);
    expect(b.longestRestMs).toBe(t("09:30") - (t("08:40") + REST_BRIDGE_MS + 1000));
    expect(b.restingMs).toBe(15 * MIN + 19 * MIN + (50 * MIN - 61_000));

    // Lengthen the bridged run so it wins: it includes the bridged gap.
    rest(CAM2, t("08:40"), t("08:41"));
    rebuildDay(fx.db, day, fx.ctx());
    const b2 = row(fx, day, CAMERA_KEY_ALL, fx.dogB);
    expect(b2.longestRestStartMs).toBe(t("08:05"));
    expect(b2.longestRestMs).toBe(t("09:30") - t("08:05"));
  });
});

describe("rebuildDay: horizons (rule P3)", () => {
  function setup() {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    const day = fx.days[0] as string;
    rebuildDay(fx.db, day, fx.ctx());
    return { fx, day, end: dayBounds(day, fx.tz).endMs };
  }

  it("health pruned: online_ms is kept while activity is rebuilt", () => {
    const { fx, day, end } = setup();
    fx.db.delete(streamHealth).run();
    correctTo(fx, fx.track("T5", day).id, fx.dogB);
    const r = rebuildDay(fx.db, day, withHorizons(fx, { health: end }));
    expect(r.kept).toEqual(["health"]);
    expect(r.horizonFlags).toBe(HORIZON_FLAG.health);
    const all = row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD);
    expect(all).toMatchObject({
      onlineMs: 2 * 24 * HOUR_MS,
      expectedMs: 2 * 24 * HOUR_MS,
      horizonFlags: HORIZON_FLAG.health,
      corrections: 1,
    });
    expect(row(fx, day, CAMERA_KEY_ALL, fx.dogB).visibleMs).toBe(20 * MIN);
    expect(row(fx, day, CAMERA_KEY_ALL, fx.dogB).horizonFlags).toBe(HORIZON_FLAG.health);

    // Without the horizon the same rebuild would erase the history.
    rebuildDay(fx.db, day, fx.ctx());
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD).onlineMs).toBe(0);
  });

  it("embeddings pruned: the identity quality is kept, the track counts are rebuilt", () => {
    const { fx, day, end } = setup();
    fx.db.update(trackIdentities).set({ embeddings: 0 }).run();
    correctTo(fx, fx.track("T5", day).id, fx.dogB);
    const r = rebuildDay(fx.db, day, withHorizons(fx, { heat: end }));
    expect(r.kept).toEqual(["identity"]);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD)).toMatchObject({
      embeddings: 18,
      tracksIdentified: 5,
      tracksUnknown: 1,
      corrections: 1,
      horizonFlags: HORIZON_FLAG.quality,
    });
    expect(row(fx, day, CAM2, DOG_KEY_HOUSEHOLD).embeddings).toBe(9);
  });

  it("barks pruned: bark columns and hourly bark arrays are kept, a bark-only dog row survives", () => {
    const { fx, day, end } = setup();
    const before = row(fx, day, CAMERA_KEY_ALL, fx.dogA);
    fx.db.delete(audioLabels).run();
    fx.db.delete(barkEpisodes).run();
    // Dog A's activity disappears too (its segments re-derived away), so only kept barks remain.
    fx.db.delete(activitySegments).where(eq(activitySegments.dogId, fx.dogA)).run();
    const r = rebuildDay(fx.db, day, withHorizons(fx, { barks: end }));
    expect(r.kept).toEqual(["barks"]);
    const a = row(fx, day, CAMERA_KEY_ALL, fx.dogA);
    expect(a).toMatchObject({
      visibleMs: 0,
      barkMs: before.barkMs,
      barkEpisodes: before.barkEpisodes,
      longestBoutMs: before.longestBoutMs,
      longestBoutEpisodeId: before.longestBoutEpisodeId,
      kinds: before.kinds,
      horizonFlags: HORIZON_FLAG.barks,
    });
    const h = hourly(a);
    expect(h.barkMs).toEqual(hourly(before).barkMs);
    expect(h.visibleMs.every((v) => v === 0)).toBe(true);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD)).toMatchObject({
      barkMs: 490_000,
      longestBoutMs: 420_000,
    });
  });

  it("coverage pruned: analysed and listening are kept under one flag", () => {
    const { fx, day, end } = setup();
    fx.handle.sqlite.exec("DELETE FROM analytics_coverage; DELETE FROM audio_coverage;");
    const r = rebuildDay(fx.db, day, withHorizons(fx, { analysed: end, listening: end }));
    expect(r.kept).toEqual(["analysed", "listening"]);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD)).toMatchObject({
      analysedMs: 2 * 24 * HOUR_MS,
      listeningMs: 2 * 24 * HOUR_MS,
      horizonFlags: HORIZON_FLAG.coverage,
    });
  });

  it("built_ms stays at the earlier build while activity or barks are carried over", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    const day = fx.days[0] as string;
    const end = dayBounds(day, fx.tz).endMs;
    const t0 = end + HOUR_MS;
    const builtAt = () => [
      ...new Set(
        fx.db
          .select({ b: rollupDay.builtMs })
          .from(rollupDay)
          .where(eq(rollupDay.day, day))
          .all()
          .map((r) => r.b),
      ),
    ];
    rebuildDay(fx.db, day, fx.ctx(t0));
    expect(builtAt()).toEqual([t0]);
    // Health or coverage carried over: identities were read fresh, the time moves.
    rebuildDay(fx.db, day, fx.ctx(t0 + 1, { ...OPEN_HORIZONS, health: end, analysed: end }));
    expect(builtAt()).toEqual([t0 + 1]);
    // Activity carried over: the dog rows are the earlier build's, so is the time.
    const r = rebuildDay(fx.db, day, fx.ctx(t0 + 2, { ...OPEN_HORIZONS, activity: end }));
    expect(r.kept).toEqual(["activity"]);
    expect(builtAt()).toEqual([t0 + 1]);
    rebuildDay(fx.db, day, fx.ctx(t0 + 3, { ...OPEN_HORIZONS, barks: end }));
    expect(builtAt()).toEqual([t0 + 1]);
    // Rebuilt in full again: the time moves on.
    rebuildDay(fx.db, day, fx.ctx(t0 + 4));
    expect(builtAt()).toEqual([t0 + 4]);
    // Nothing stored: carried zeros hold no identities, the build time is now.
    fx.db.delete(rollupDay).run();
    rebuildDay(fx.db, day, fx.ctx(t0 + 5, { ...OPEN_HORIZONS, activity: end, barks: end }));
    expect(builtAt()).toEqual([t0 + 5]);
  });

  it("a day with nothing stored and every source past its horizon writes flagged zero rows", () => {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    const day = fx.days[0] as string;
    const closed = Object.fromEntries(
      Object.keys(OPEN_HORIZONS).map((k) => [k, Number.POSITIVE_INFINITY]),
    ) as unknown as Horizons;
    const r = rebuildDay(fx.db, day, fx.ctx(undefined, closed));
    expect(r.rebuilt).toEqual([]);
    expect(r.horizonFlags).toBe(
      HORIZON_FLAG.activity |
        HORIZON_FLAG.barks |
        HORIZON_FLAG.health |
        HORIZON_FLAG.coverage |
        HORIZON_FLAG.quality,
    );
    expect(dayDogKeys(fx.db, day)).toEqual([DOG_KEY_HOUSEHOLD]);
    expect(row(fx, day, CAMERA_KEY_ALL, DOG_KEY_HOUSEHOLD).visibleMs).toBe(0);
  });
});

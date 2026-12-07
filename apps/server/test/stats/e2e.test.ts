// Phase 5 end-to-end (T14): 35 synthetic days on two cameras with "Dog A" and "Dog B" go through the
// real createStats (fake clock, real notify outbox with a fake ntfy fetch) and the stats routes on
// a Fastify instance. The tests are ordered: later ones build on the state the earlier ones left
// (the history build, the nightly run, today's jobs, a correction, the retention prune), so keep
// the order. Expected numbers are hand-computed from the day plan in fixture.ts.
//
// Day plan: index 3 is the 23 h DST day (2026-03-29), 5 has T5 corrected to Dog B, 6 is held out
// 07:30-09:00, 7 has the fake-2 outage 11:00-13:00, 34 (yesterday) has an injected 16 min 20 s
// bark episode (3x the usual 490 s of household barking), 35 is "today".
import {
  auditLog,
  notifications,
  rollupDay,
  rollupDirty,
  rollupMinute,
  tracks,
} from "@doggodash/db";
import {
  statsBarkCalendarSchema,
  statsBaselinesSchema,
  statsDayListSchema,
  statsHeatSchema,
  statsOverviewSchema,
  statsStatusSchema,
  statsZonesSchema,
} from "@doggodash/shared";
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../../src/http/errors.js";
import { zodSerializerCompiler, zodValidatorCompiler } from "../../src/http/zod.js";
import { SKIP_RATE_LIMITED } from "../../src/notify/policy.js";
import { createRetention } from "../../src/retention/index.js";
import { createStats, type StatsRunner } from "../../src/stats/index.js";
import { registerStatsRoutes } from "../../src/stats/routes.js";
import { addDays, type DayKey, MINUTE_MS } from "../../src/stats/time.js";
import { fakeRecorder, roomyVolume } from "../retention/helpers.js";
import { statsCore } from "./core.js";
import {
  addCoverage,
  addDogTrack,
  addEpisode,
  addHealth,
  addHeldOutSpan,
  at,
  CAM1,
  CAM2,
  dayDogKeys,
  dayRow,
  minuteDogKeys,
  minuteSums,
  NORMAL_DAY_TRUTH,
  type StatsFixture,
  seedStatsFixture,
} from "./fixture.js";

const MIN = MINUTE_MS;
const N = 35;
const CORRECTION = 5;
const HELD = 6;
const OUTAGE = 7;
const DST = 3;
const ANOMALY = N - 1;
const STALE = 8;

describe("stats end to end (35 synthetic days)", () => {
  let fx: StatsFixture;
  let core: ReturnType<typeof statsCore>;
  let stats: StatsRunner;
  let app: FastifyInstance;
  let days: DayKey[];
  let today: DayKey;
  let dogA: number;
  let dogB: number;
  let door: number;
  let anomalyEpisode: number;
  let todayTrack: number;

  const day = (i: number): DayKey => days[i] as DayKey;
  /** Start of local day i (index N is today). */
  const startOf = (i: number): number => at(i >= N ? today : day(i), "00:00");
  const dayRows = () =>
    fx.db.select().from(rollupDay).orderBy(asc(rollupDay.day), asc(rollupDay.cameraKey)).all();

  async function get<T>(url: string, parse: (v: unknown) => T): Promise<T> {
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
    return parse(res.json());
  }
  const overview = (i: number) =>
    get(`/api/stats/overview?day=${day(i)}`, (v) => statsOverviewSchema.parse(v));
  const dogDay = (o: Awaited<ReturnType<typeof overview>>, key: number) =>
    o.dogs.find((d) => d.dogKey === key)?.day;
  const dayList = (from: number, to: number, dogKey: number, camera = "*") =>
    get(`/api/stats/days?from=${day(from)}&to=${day(to)}&dogKey=${dogKey}&camera=${camera}`, (v) =>
      statsDayListSchema.parse(v),
    );

  beforeAll(async () => {
    fx = seedStatsFixture({
      days: N,
      correctionDay: CORRECTION,
      heldOutDay: HELD,
      outageDay: OUTAGE,
      sampleStepMs: MIN,
    });
    days = fx.days;
    dogA = fx.dogA;
    dogB = fx.dogB;
    door = fx.presets.door;
    today = addDays(day(N - 1), 1);

    // Yesterday: a 16 min 20 s bark episode on top of the usual 490 s of household barking.
    anomalyEpisode = addEpisode(fx.db, {
      cameraId: CAM1,
      startMs: at(day(ANOMALY), "23:00"),
      endMs: at(day(ANOMALY), "23:16:20"),
      barkCount: 80,
    });

    core = statsCore(fx.handle, at(today, "02:50"));
    // No raw-data retention surprises while the history builds (the prune test lowers this).
    core.settings.patch({ analytics: { sampleRetentionDays: 120 } });
    stats = createStats({ ...core, notify: core.notify });

    app = Fastify();
    app.setValidatorCompiler(zodValidatorCompiler);
    app.setSerializerCompiler(zodSerializerCompiler);
    app.setErrorHandler(errorHandler);
    registerStatsRoutes(
      app,
      {
        db: core.db,
        clock: core.clock,
        settings: core.settings,
        config: core.config,
        paths: core.paths,
        log: core.log,
        secrets: core.secrets,
        stats,
      },
      { snapshots: { get: async () => null } },
    );
    await app.ready();

    // History: every day before yesterday through the rebuild job, yesterday through the nightly.
    await stats.rebuild(day(0), day(N - 2));
    await stats.idle();
    await stats.runNightly();
  }, 180_000);

  afterAll(async () => {
    await stats?.stop();
    await app?.close();
    await core?.scheduler.stop();
    fx?.handle.sqlite.close();
  });

  // -------------------------------------------------------------------------------------------
  // Values against hand-computed truth

  it("rollup_minute and rollup_day match the hand-computed day on a normal day", async () => {
    const i = 10;
    const startMs = startOf(i);
    const endMs = startOf(i + 1);
    for (const [cam, truth] of [
      [CAM1, NORMAL_DAY_TRUTH[CAM1]],
      [CAM2, NORMAL_DAY_TRUTH[CAM2]],
    ] as const) {
      const a = minuteSums(fx.db, cam, dogA, startMs, endMs);
      expect(a.visibleMs, cam).toBe(truth.dogA.visibleMs);
      expect(a.activeMs, cam).toBe(truth.dogA.activeMs);
      expect(a.runningMs, cam).toBe(truth.dogA.runningMs);
      expect(a.restingMs, cam).toBe(truth.dogA.restingMs);
      expect(a.barkMs, cam).toBe(truth.dogA.barkMs);
      expect(a.barkEpisodes, cam).toBe(truth.dogA.barkEpisodes);
      const c = minuteSums(fx.db, cam, 0, startMs, endMs);
      expect(c.personMs, cam).toBe(truth.camera.personMs);
      expect(c.otherAnimalMs, cam).toBe(truth.camera.otherAnimalMs);
      expect(c.dogPersonMs, cam).toBe(truth.camera.dogPersonMs);
      expect(c.togetherMs, cam).toBe(truth.camera.togetherMs);
      expect(c.barkMs, cam).toBe(truth.camera.barkMs);
      expect(c.barkEpisodes, cam).toBe(truth.camera.barkEpisodes);
      expect(c.barkCount, cam).toBe(truth.camera.barkCount);
    }
    const b = minuteSums(fx.db, CAM1, dogB, startMs, endMs);
    expect([b.visibleMs, b.restingMs, b.activeMs]).toEqual([15 * MIN, 15 * MIN, 0]);

    const o = await overview(i);
    expect(o.timezone).toBe(fx.tz);
    // Dog A: T1 08:00-08:30 (cam 1) and T3 12:00-12:20 (cam 2, covers T4 12:10-12:15 on cam 1).
    const a = dogDay(o, dogA);
    expect(a).toMatchObject({
      visibleMs: 50 * MIN,
      activeMs: 35 * MIN,
      runningMs: 5 * MIN,
      restingMs: 15 * MIN,
      // T1 08:10-08:25 is the longest rest.
      longestRestMs: 15 * MIN,
      // Only E1 (08:02:00 + 30 s) is attributed to Dog A on cam 1; E7 (a howl) on cam 2 is too.
      barkMs: 70_000,
      barkEpisodes: 2,
      // '*' takes the per-instant maximum over the cameras: T4 (cam 1, 12:10-12:15) overlaps T3
      // (cam 2) and its 5 min x 60 s x 1 bl/s = 300 bl are not counted twice.
      distanceBl:
        NORMAL_DAY_TRUTH[CAM1].dogA.distanceBl + NORMAL_DAY_TRUTH[CAM2].dogA.distanceBl - 300,
    });
    expect(a?.firstActiveMs).toBe(at(day(i), "08:00"));
    expect(a?.lastActiveMs).toBe(at(day(i), "12:20"));
    expect(a?.restActiveRatio).toBeCloseTo(15 / 35, 6);
    expect(dogDay(o, dogB)).toMatchObject({
      visibleMs: 15 * MIN,
      restingMs: 15 * MIN,
      activeMs: 0,
    });
    // The grey cards: T5 + T8 are unknown, nothing is hidden.
    expect(dogDay(o, -1)?.visibleMs).toBe(6 * MIN);
    expect(dogDay(o, -2)).toBeUndefined();
    expect(o.dogs.map((d) => d.dogKey)).toEqual([dogA, dogB, -1]);

    expect(o.household).toMatchObject({
      togetherMs: 15 * MIN,
      personMs: 25 * MIN,
      dogPersonMs: 15 * MIN,
      // Cat 17:00-17:02 on cam 1, not_ours 16:00-16:04 and the bird inside it on cam 2.
      otherAnimalMs: 6 * MIN,
      // E1 30 s + E3 300 s + E4 120 s + E7 40 s; the duplicate E2, E5 and E6 never count.
      barkMs: 490_000,
      barkEpisodes: 4,
      barkCount: 55,
    });
    expect(o.household.kinds).toEqual({ bark: 450_000, howl: 40_000, whine: 0, growl: 0 });
    expect(o.household.longestBout).toMatchObject({
      cameraId: CAM1,
      startMs: at(day(i), "21:00"),
      durationMs: 7 * MIN,
    });
    expect(o.household.pairs).toEqual({ [`${dogA}-${dogB}`]: 15 * MIN });
    expect(o.quality).toMatchObject({ tracks: 8, unknown: 2, hidden: 0, corrections: 0 });
    expect(o.quality.identified).toBeCloseTo(4 / 8, 6);
    expect(o.quality.grade).toBe("good");
    expect(o.quality.partial).toBe(false);
    expect(o.cameras.map((c) => c.cameraId).sort()).toEqual([CAM1, CAM2]);
    // Normal days sit on their baseline.
    expect(o.household.flags.barkMs.headline.state).toBe("normal");
    expect(o.dogs.find((d) => d.dogKey === dogA)?.flags.activeMs.headline.state).toBe("normal");
  });

  // Day 0 is the first day with data: its rollup must be built like any other day.
  it("builds the first day with data like every other day", async () => {
    const [first] = await dayList(0, 0, dogA);
    expect(first?.visibleMs).toBe(50 * MIN);
    expect(first?.quality.partial).toBe(false);
  });

  it("every day of the 35 matches its plan, special days included", async () => {
    const idx = days.map((_, i) => i).filter((i) => i > 0);
    const at1 = (f: (i: number) => number) => idx.map(f);
    const dogAVisible = await dayList(1, N - 1, dogA);
    expect(dogAVisible.map((d) => d.day)).toEqual(days.slice(1));
    // Held out: T1 (30 min) is hidden, T3 covers T4. Outage: no T3, so T1 + T4 = 35 min.
    expect(dogAVisible.map((d) => d.visibleMs)).toEqual(
      at1((i) => (i === HELD ? 20 * MIN : i === OUTAGE ? 35 * MIN : 50 * MIN)),
    );
    const household = await dayList(1, N - 1, 0);
    expect(household.map((d) => d.barkMs)).toEqual(
      at1((i) => (i === ANOMALY ? 1_470_000 : i === OUTAGE ? 450_000 : 490_000)),
    );
    expect(household.map((d) => d.barkEpisodes)).toEqual(
      at1((i) => (i === ANOMALY ? 5 : i === OUTAGE ? 3 : 4)),
    );
    // Dog B: T2 every day, T5 on the correction day.
    const dogBVisible = await dayList(1, N - 1, dogB);
    expect(dogBVisible.map((d) => d.visibleMs)).toEqual(
      at1((i) => (i === CORRECTION ? 20 * MIN : 15 * MIN)),
    );
    // Together: A and B on cam 1 08:05-08:20, except while T1 is hidden.
    expect(household.map((d) => d.togetherMs)).toEqual(at1((i) => (i === HELD ? 0 : 15 * MIN)));
    // The day rows carry the minute sums (cam 1, Dog A) day by day.
    for (const i of [1, DST, CORRECTION, OUTAGE, ANOMALY]) {
      const row = dayRow(fx.db, day(i), CAM1, dogA);
      expect(row?.visibleMs, day(i)).toBe(NORMAL_DAY_TRUTH[CAM1].dogA.visibleMs);
      const mins = minuteSums(fx.db, CAM1, dogA, startOf(i), startOf(i + 1));
      expect(mins.visibleMs, day(i)).toBe(row?.visibleMs);
    }
  });

  it("corrections count and the outage shows in the data quality, never hidden", async () => {
    const corr = await overview(CORRECTION);
    expect(corr.quality.corrections).toBe(1);
    expect(dogDay(corr, -1)?.visibleMs).toBe(1 * MIN); // only T8 stays unknown
    expect(dogDay(corr, dogB)?.visibleMs).toBe(20 * MIN);

    const out = await overview(OUTAGE);
    // fake-2 was offline and not analysed for 2 of 24 h; fake-1 has 03:00-03:10 sub only (online).
    expect(out.quality.uptime).toBeCloseTo(46 / 48, 4);
    expect(out.quality.analysed).toBeCloseTo(46 / 48, 4);
    expect(out.quality.listening).toBeCloseTo(46 / 48, 4);
    const cam2 = out.cameras.find((c) => c.cameraId === CAM2)?.quality;
    const cam1 = out.cameras.find((c) => c.cameraId === CAM1)?.quality;
    expect(cam2?.uptime).toBeCloseTo(22 / 24, 4);
    expect(cam2?.grade).toBe("partial");
    expect(cam1?.uptime).toBeCloseTo(1, 4);
    expect(cam1?.grade).toBe("good");
    // A camera outage never reads as a lazy dog: Dog A's visible time is lower but not flagged low.
    expect(out.dogs.find((d) => d.dogKey === dogA)?.flags.visibleMs.headline.state).not.toBe("low");
  });

  it("the 23 h DST day has hourly arrays of 24 slots with the spring hour empty", async () => {
    const [row] = await dayList(DST, DST, 0);
    expect(row?.day).toBe(day(DST));
    for (const arr of Object.values(row?.hourly ?? {})) {
      expect(arr).toHaveLength(24);
      expect(arr[1]).toBe(0); // 01:00-02:00 does not exist on 2026-03-29
    }
    const h = row?.hourly;
    expect(h?.barkMs[8]).toBe(30_000); // E1
    expect(h?.barkMs[12]).toBe(40_000); // E7
    expect(h?.barkMs[21]).toBe(420_000); // E3 + E4
    expect(h?.barkMs.reduce((a, b) => a + b, 0)).toBe(490_000);
    expect(h?.barkEpisodes.reduce((a, b) => a + b, 0)).toBe(4);
    // T1 stationary 08:10-08:25 and T2 08:05-08:20: 08:05-08:25 at once.
    expect(h?.restingMs[8]).toBe(20 * MIN);
    // 23 h expected, not 24: the day is still graded good and shares stay within [0, 1].
    expect(row?.quality.uptime).toBeGreaterThan(0.99);
    expect(row?.quality.uptime).toBeLessThanOrEqual(1);
    expect(row?.quality.grade).toBe("good");
  });

  it("zones, heat and the bark calendar answer from the rollups", async () => {
    const zones = await get(`/api/stats/zones?from=${day(10)}&to=${day(12)}&dogKey=${dogA}`, (v) =>
      statsZonesSchema.parse(v),
    );
    const doorZone = zones.zones.find((z) => z.zoneId === fx.zones.door);
    const bedZone = zones.zones.find((z) => z.zoneId === fx.zones.bed);
    expect(doorZone).toMatchObject({ visits: 3, dwellMs: 3 * 10 * MIN, cameraId: CAM1 });
    expect(bedZone).toMatchObject({ visits: 3, dwellMs: 3 * 15 * MIN, meanDwellMs: 15 * MIN });
    expect(zones.transitions).toEqual([
      { fromZoneId: fx.zones.door, toZoneId: fx.zones.bed, count: 3 },
    ]);

    const heatUrl = (dogKey: number, from: number, to: number) =>
      `/api/stats/heat?camera=${CAM1}&preset=${door}&from=${day(from)}&to=${day(to)}&dogKey=${dogKey}`;
    // T1 samples once a minute for 30 minutes on the door preset, every day.
    const h = await get(heatUrl(dogA, 1, 5), (v) => statsHeatSchema.parse(v));
    expect([h.samples, h.days]).toEqual([5 * 30, 5]);
    expect(h.cells.reduce((a, b) => a + b, 0)).toBe(150);
    // Held-out day: T1 is only in the household grid, T2 (corrected to Dog B) is Dog B's.
    const heldA = await get(heatUrl(dogA, HELD, HELD), (v) => statsHeatSchema.parse(v));
    expect(heldA.samples).toBe(0);
    const heldB = await get(heatUrl(dogB, HELD, HELD), (v) => statsHeatSchema.parse(v));
    expect(heldB.samples).toBe(15);
    const heldAll = await get(heatUrl(0, HELD, HELD), (v) => statsHeatSchema.parse(v));
    expect(heldAll.samples).toBe(45);

    const cal = await get(
      `/api/stats/barks/calendar?from=${day(1)}&to=${day(N - 1)}&dogKey=0`,
      (v) => statsBarkCalendarSchema.parse(v),
    );
    expect(cal.days).toHaveLength(N - 1);
    expect(cal.days.find((d) => d.day === day(ANOMALY))?.barkMs).toBe(1_470_000);
    expect(cal.days.find((d) => d.day === day(ANOMALY))?.hours.barkMs[23]).toBe(980_000);
    // The longest bout of the range is yesterday's single 16 min 20 s episode.
    expect(cal.longest[0]).toMatchObject({
      episodeId: anomalyEpisode,
      cameraId: CAM1,
      durationMs: 980_000,
    });
    expect(cal.longest).toHaveLength(10);
  });

  // -------------------------------------------------------------------------------------------
  // Held-out blind rule

  it("a held-out track is never under a dog key", async () => {
    const t1 = fx.track("T1", day(HELD));
    expect(t1.dogKey).toBe(-2);
    const keys = minuteDogKeys(fx.db, at(day(HELD), "08:00"), at(day(HELD), "08:30"));
    // The household row, hidden T1 and Dog B (T2, corrected). Dog A is nowhere in the span.
    expect(keys).toEqual([-2, 0, dogB]);
    expect(minuteSums(fx.db, CAM1, dogA, at(day(HELD), "07:30"), at(day(HELD), "09:00")).rows).toBe(
      0,
    );
    expect(
      minuteSums(fx.db, CAM1, -2, at(day(HELD), "08:00"), at(day(HELD), "08:30")).visibleMs,
    ).toBe(30 * MIN);
    expect(dayDogKeys(fx.db, day(HELD))).toContain(-2);
    const o = await overview(HELD);
    expect(dogDay(o, -2)).toMatchObject({ visibleMs: 30 * MIN, activeMs: 15 * MIN });
    expect(dogDay(o, dogA)?.visibleMs).toBe(20 * MIN);
    // E1 (08:02, 5 barks) belongs to the hidden T1: Dog A keeps only E7 (40 s).
    expect(dogDay(o, dogA)?.barkMs).toBe(40_000);
    expect(o.household.barkMs).toBe(490_000);
    expect(o.household.togetherMs).toBe(0);
    expect(o.quality.hidden).toBe(1);
    const cal = await get(`/api/stats/barks/calendar?from=${day(HELD)}&to=${day(HELD)}`, (v) =>
      statsBarkCalendarSchema.parse(v),
    );
    expect(cal.attribution.find((a) => a.dogKey === dogA)?.barkMs).toBe(40_000);
  });

  it("answers nothing per dog for a day whose held-out span changed after its rollup", async () => {
    // A span added after the day was built: the rollup may hold the dog's track under a dog key.
    const spanMs = at(day(STALE), "08:00");
    core.clock.set(at(today, "03:00"));
    const id = addHeldOutSpan(fx.db, { cameraId: null, startMs: spanMs, endMs: spanMs + 30 * MIN });
    fx.handle.sqlite
      .prepare("UPDATE identity_spans SET updated_ms = ? WHERE id = ?")
      .run(core.clock.now(), id);
    const stale = await overview(STALE);
    expect(stale.dogs.filter((d) => d.dogKey > 0)).toEqual([]);
    expect(stale.household.togetherMs).toBe(0);
    expect(stale.household.pairs).toEqual({});
    const staleDays = await dayList(STALE, STALE, dogA);
    expect(staleDays).toEqual([]);
    const baselines = await get(`/api/stats/baselines?day=${day(STALE)}&dogKey=${dogA}`, (v) =>
      statsBaselinesSchema.parse(v),
    );
    expect(baselines.metrics).toEqual([]);
    // The household barking is not per dog and stays.
    expect(stale.household.barkMs).toBe(490_000);

    // The rebuild through the route clears the guard; T1 now counts as hidden.
    core.clock.advance(MIN);
    const res = await app.inject({
      method: "POST",
      url: "/api/stats/rebuild",
      payload: { from: day(STALE), to: day(STALE) },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ days: 1 });
    await stats.idle();
    const audit = fx.db.select().from(auditLog).where(eq(auditLog.action, "stats.rebuild")).all();
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]?.detail ?? "{}")).toEqual({
      from: day(STALE),
      to: day(STALE),
      days: 1,
    });
    const fresh = await overview(STALE);
    expect(dogDay(fresh, -2)?.visibleMs).toBe(30 * MIN);
    expect(dogDay(fresh, dogA)?.visibleMs).toBe(20 * MIN);
    expect(fresh.household.togetherMs).toBe(0);
    expect(
      fx.db
        .select()
        .from(rollupDirty)
        .where(eq(rollupDirty.day, day(STALE)))
        .all(),
    ).toHaveLength(0);
  });

  // -------------------------------------------------------------------------------------------
  // Baselines, anomalies and alerts (the nightly run happened in beforeAll at 02:50)

  it("flags the injected 3x barking night", async () => {
    const o = await overview(ANOMALY);
    const f = o.household.flags.barkMs;
    expect(o.household.barkMs).toBe(1_470_000);
    expect(f.headline.window).toBe(28);
    expect(f.headline.state).toBe("high");
    expect(f.w7.state).toBe("high");
    expect(f.w28).toMatchObject({ state: "high", median: 490_000, mad: 0, validDays: 28 });
    expect(f.w28.ratio).toBeCloseTo(3.0, 6);
    // sigma = max(1.4826 x MAD = 0, floor 60 s, 0.1 x median = 49 s) = 60 s.
    expect(f.w28.z).toBeCloseTo((1_470_000 - 490_000) / 60_000, 3);
    // One more episode (5 against 4) is not an anomaly, and no dog's own numbers changed.
    expect(o.household.flags.barkEpisodes.headline.state).toBe("normal");
    for (const d of o.dogs) expect(d.flags.barkMs.headline.state, String(d.dogKey)).toBe("normal");
    expect(o.household.flags.togetherMs.headline.state).toBe("normal");

    const base = await get(`/api/stats/baselines?day=${day(ANOMALY)}`, (v) =>
      statsBaselinesSchema.parse(v),
    );
    expect(base.metrics.map((m) => m.metric)).toEqual(["barkMs", "barkEpisodes", "togetherMs"]);
    expect(base.metrics[0]).toMatchObject({ metric: "barkMs", value: 1_470_000 });
    expect(base.metrics[0]?.headline.state).toBe("high");

    // The day before is an ordinary day, and a day with too little history is insufficient.
    expect((await overview(ANOMALY - 1)).household.flags.barkMs.headline.state).toBe("normal");
    expect((await overview(2)).household.flags.barkMs.w28.state).toBe("insufficient");
  });

  const anomalyRows = () =>
    fx.db
      .select()
      .from(notifications)
      .where(eq(notifications.kind, "stats_anomaly"))
      .orderBy(asc(notifications.id))
      .all();
  const longRows = () =>
    fx.db
      .select()
      .from(notifications)
      .where(eq(notifications.kind, "long_bark"))
      .orderBy(asc(notifications.id))
      .all();

  it("the bark watch judges tonight even when nothing happened after midnight", async () => {
    // 02:50: tonight so far is 19:00-02:00 of the injected night. Today (after midnight) has no
    // activity yet, so its rollup row has no hourly arrays: that is zero barking, not "no data".
    expect(await stats.alerts.barkWatch()).toBeGreaterThan(0);
    const keys = anomalyRows().map((r) => r.dedupeKey);
    expect(keys).toContain(`anomaly:bark:*:${day(ANOMALY)}:tonight`);
    expect(keys).toContain(`anomaly:bark:${CAM1}:${day(ANOMALY)}:tonight`);
  });

  it("the day summary stays quiet: it lists dog activity and togetherness, not barking", async () => {
    expect(await stats.alerts.evaluateDay(day(ANOMALY))).toBe(false);
    expect(anomalyRows().filter((r) => r.dedupeKey?.startsWith("anomaly:day:"))).toHaveLength(0);
  });

  it("long barking alerts once per bout, then the hourly cap stores the rest unsent", async () => {
    // Yesterday 23:00 + 16 min 20 s, seen at 02:50.
    expect(await stats.alerts.longBarkTick()).toBe(1);
    expect(await stats.alerts.longBarkTick()).toBe(0);
    expect(longRows()).toHaveLength(1);
    expect(longRows()[0]).toMatchObject({
      cameraId: CAM1,
      dedupeKey: `long_bark:${anomalyEpisode}`,
      priority: 4,
      error: null,
    });
    expect(longRows()[0]?.body).toBe("Barked for 16 min on Fake 1 (since 23:00).");

    // Seven more 3 min bouts tonight: five fit under the cap of 6 per hour, two do not.
    for (let k = 0; k < 7; k++) {
      const s = at(today, "00:10") + k * 20 * MIN;
      addEpisode(fx.db, { cameraId: CAM1, startMs: s, endMs: s + 3 * MIN });
    }
    expect(await stats.alerts.longBarkTick()).toBe(7);
    expect(await stats.alerts.longBarkTick()).toBe(0);
    const long = longRows();
    expect(long).toHaveLength(8);
    expect(long.filter((r) => r.error === null)).toHaveLength(6);
    expect(long.slice(0, 6).every((r) => r.error === null)).toBe(true);
    expect(long.slice(6).map((r) => r.error)).toEqual([SKIP_RATE_LIMITED, SKIP_RATE_LIMITED]);
  });

  it("the bark watch with barking after midnight alerts once per subject and delivers", async () => {
    // 11 minutes later (the today row of 02:50 is stale now): tonight so far is 19:00-03:00 with
    // seven 3 min bouts after midnight, 2 660 s against a usual 420 s: 6.3x. The 02:50 watch
    // already alerted for tonight (19:00-02:00: E3 + E4 420 s + the 980 s episode = 1 400 s,
    // 3.3x), so tonight's dedupe key holds and nothing new is stored: once per subject.
    core.clock.advance(11 * MIN);
    expect(await stats.alerts.barkWatch()).toBe(0);
    expect(await stats.alerts.barkWatch()).toBe(0);
    const rows = anomalyRows().filter((r) => r.dedupeKey?.startsWith("anomaly:bark:"));
    expect(rows.map((r) => r.dedupeKey).sort()).toEqual(
      [
        `anomaly:bark:*:${day(ANOMALY)}:tonight`,
        `anomaly:bark:${CAM1}:${day(ANOMALY)}:tonight`,
      ].sort(),
    );
    for (const r of rows) {
      expect(r.title).toBe("Barking 3.3x usual tonight");
      expect(r.error).toBeNull();
      expect(r.body).toContain("since 19:00");
      expect(r.body).toContain("28-day median");
      // Never a link, host or address in a body.
      expect(r.body).not.toMatch(/https?:|\d+\.\d+\.\d+\.\d+/);
    }
    // The cap is per toggle group: 6 long-bark and 2 anomaly alerts all went out.
    await core.notify.deliverDue();
    expect(core.fetched).toHaveLength(8);
    const sent = fx.db
      .select()
      .from(notifications)
      .all()
      .filter((r) => r.sentMs !== null);
    expect(sent).toHaveLength(8);
    expect(
      longRows()
        .slice(6)
        .every((r) => r.sentMs === null),
    ).toBe(true);
    const status = await get("/api/stats/status", (v) => statsStatusSchema.parse(v));
    expect(status.alertsSent24h).toBe(8);
    expect(status.timezone).toBe(fx.tz);
    expect(status.lastNightlyMs).toBe(at(today, "02:50"));
    expect(status.dirtyDays).toBe(0);
  });

  // -------------------------------------------------------------------------------------------
  // Minute, today and heat jobs on live data

  it("the minute, today and heat jobs build the live day", async () => {
    // Dog A on cam 1 10:00-10:10 (walking), seen live; 30 s after the track ended.
    todayTrack = addDogTrack(fx.db, {
      cameraId: CAM1,
      startMs: at(today, "10:00"),
      endMs: at(today, "10:10"),
      presetId: door,
      auto: { status: "dog", dogId: dogA },
      sampleStepMs: MIN,
    });
    for (const cam of [CAM1, CAM2]) {
      const range = { cameraId: cam, startMs: at(today, "00:00"), endMs: at(today, "10:12:30") };
      addCoverage(fx.db, "analytics", { ...range, state: "analysing" });
      addCoverage(fx.db, "audio", { ...range, state: "listening" });
      addHealth(fx.handle, cam, range.startMs, at(today, "10:13"), "online");
    }
    core.clock.set(at(today, "10:12:30"));
    stats.mark(CAM1, at(today, "10:00"), at(today, "10:10"), "test");
    await stats.runMinutes();
    const m = minuteSums(fx.db, CAM1, dogA, at(today, "10:00"), at(today, "10:10"));
    expect([m.visibleMs, m.activeMs, m.restingMs]).toEqual([10 * MIN, 10 * MIN, 0]);
    // Closed minutes only: now - 2 min = 10:10:30, the minute 10:10 is still open.
    const rowsAfter = fx.db
      .select({ n: sql<number>`max(${rollupMinute.minuteMs})` })
      .from(rollupMinute)
      .where(and(eq(rollupMinute.cameraId, CAM1), eq(rollupMinute.dogKey, 0)))
      .get();
    expect(rowsAfter?.n).toBe(at(today, "10:09"));
    const status = stats.statsStatus();
    expect(status.lastMinutePassMs).toBe(at(today, "10:12:30"));
    expect(status.lagMs).not.toBeNull();
    expect(status.lagMs as number).toBeLessThanOrEqual(3 * MIN);
    expect(status.queueMinutes).toBe(0);
    expect(status.lastError).toBeNull();

    await stats.runToday();
    const row = dayRow(fx.db, today, "*", dogA);
    expect(row?.visibleMs).toBe(10 * MIN);
    expect(row?.builtMs).toBe(at(today, "10:12:30"));
    const o = await get(`/api/stats/overview?day=${today}`, (v) => statsOverviewSchema.parse(v));
    expect(o.builtMs).toBe(at(today, "10:12:30"));
    expect(dogDay(o, dogA)?.visibleMs).toBe(10 * MIN);
    // Today grades on the time so far: 10 h of 24 h analysed is still good, not poor.
    expect(o.quality.grade).toBe("good");

    await stats.runHeat();
    const heat = await get(
      `/api/stats/heat?camera=${CAM1}&preset=${door}&from=${today}&to=${today}&dogKey=${dogA}`,
      (v) => statsHeatSchema.parse(v),
    );
    expect(heat.samples).toBe(10);
    expect(heat.days).toBe(1);
    expect(todayTrack).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------------------------
  // A correction moves a held-out track

  it("correcting the held-out track moves it from hidden to its dog", async () => {
    await stats.start();
    const t1 = fx.track("T1", day(HELD));
    fx.handle.sqlite
      .prepare(
        `UPDATE track_identities SET correction = 'dog', correction_dog_id = ?, corrected_ms = ?,
           effective_status = 'dog', effective_dog_id = ? WHERE track_id = ?`,
      )
      .run(dogA, core.clock.now(), dogA, t1.id);
    core.events.emit({
      type: "track.identity",
      trackId: t1.id,
      cameraId: CAM1,
      status: "dog",
      dogId: dogA,
    });
    expect(
      fx.db
        .select()
        .from(rollupDirty)
        .where(eq(rollupDirty.day, day(HELD)))
        .all(),
    ).toHaveLength(1);
    // Before the rebuild the stored rows still hold it as hidden.
    expect(dayRow(fx.db, day(HELD), "*", -2)?.visibleMs).toBe(30 * MIN);

    expect(await stats.runDirty()).toEqual([day(HELD)]);
    expect(dayRow(fx.db, day(HELD), "*", -2)).toBeUndefined();
    expect(minuteDogKeys(fx.db, at(day(HELD), "08:00"), at(day(HELD), "08:30"))).toEqual([
      0,
      dogA,
      dogB,
    ]);
    expect(minuteSums(fx.db, CAM1, -2, at(day(HELD), "00:00"), at(day(HELD), "23:59")).rows).toBe(
      0,
    );
    const o = await overview(HELD);
    expect(dogDay(o, -2)).toBeUndefined();
    // Now a normal day: Dog A 50 min, A and B together 15 min, E1 attributed again.
    expect(dogDay(o, dogA)).toMatchObject({ visibleMs: 50 * MIN, barkMs: 70_000 });
    expect(o.household.togetherMs).toBe(15 * MIN);
    expect(o.quality.hidden).toBe(0);
    expect(o.quality.corrections).toBeGreaterThanOrEqual(2); // T1 and T2
    const heatA = await get(
      `/api/stats/heat?camera=${CAM1}&preset=${door}&from=${day(HELD)}&to=${day(HELD)}&dogKey=${dogA}`,
      (v) => statsHeatSchema.parse(v),
    );
    expect(heatA.samples).toBe(30);
  });

  // -------------------------------------------------------------------------------------------
  // Retention prune then rebuild keeps history

  it("a retention prune followed by a rebuild keeps the history", async () => {
    core.clock.set(at(today, "12:00"));
    const before = dayRows().map(({ builtMs: _b, horizonFlags: _h, ...rest }) => rest);
    const minuteRowsBefore = fx.db.select({ n: sql<number>`count(*)` }).from(rollupMinute).get()?.n;
    const dogAVisibleBefore = (await dayList(0, N - 1, dogA)).map((d) => d.visibleMs);
    expect(before.length).toBeGreaterThan(N * 3);

    core.settings.patch({
      analytics: { eventRetentionDays: 7, trackRetentionDays: 14, sampleRetentionDays: 7 },
    });
    const retention = createRetention(
      { ...core, recorder: fakeRecorder(), notify: core.notify },
      { statfs: roomyVolume },
    );
    const trackCount = () => fx.db.select({ n: sql<number>`count(*)` }).from(tracks).get()?.n ?? 0;
    const trackIn = (from: number, to: number) =>
      fx.db
        .select({ n: sql<number>`count(*)` })
        .from(tracks)
        .where(and(gte(tracks.startMs, startOf(from)), lt(tracks.startMs, startOf(to))))
        .get()?.n ?? 0;
    const all = trackCount();
    expect(trackIn(0, 3)).toBeGreaterThan(0);

    // Day 3 still waits for a rebuild: the prune keeps it (and everything after it) until it ran.
    stats.mark(CAM1, at(day(DST), "10:00"), at(day(DST), "10:05"), "test");
    const first = await retention.pruneAnalytics();
    expect(first.tracks).toBeGreaterThan(0);
    expect(trackIn(0, DST)).toBe(0);
    expect(trackIn(DST, N)).toBeGreaterThan(0);
    const afterGuard = trackCount();
    expect(afterGuard).toBeLessThan(all);

    // The rebuild of the held-back day, then the prune catches up (cutoff 14 days back).
    expect(await stats.runDirty()).toEqual([day(DST)]);
    const second = await retention.pruneAnalytics();
    expect(second.tracks).toBeGreaterThan(0);
    const cutoff = core.clock.now() - 14 * 24 * 60 * MIN;
    // What is left past the cutoff is identity ground truth (a correction or a held-out span).
    const old = fx.db.select().from(tracks).where(lt(tracks.endMs, cutoff)).all();
    const protectedIds = new Set(
      fx.handle.sqlite
        .prepare(
          `SELECT t.id FROM tracks t
             LEFT JOIN track_identities i ON i.track_id = t.id
            WHERE i.correction IS NOT NULL
               OR EXISTS (SELECT 1 FROM identity_spans s WHERE t.start_ms >= s.start_ms AND t.start_ms < s.end_ms)`,
        )
        .all()
        .map((r) => (r as { id: number }).id),
    );
    expect(old.length).toBeGreaterThan(0);
    for (const t of old) expect(protectedIds.has(t.id), `track ${t.id}`).toBe(true);
    expect(trackIn(24, N)).toBeGreaterThan(0);
    expect(trackCount()).toBeLessThan(afterGuard);

    // Rebuild every day over the pruned sources: the stored history is carried over.
    await stats.rebuild(day(0), day(N - 1));
    await stats.idle();
    const after = dayRows().map(({ builtMs: _b, horizonFlags: _h, ...rest }) => rest);
    expect(after).toEqual(before);
    expect(fx.db.select({ n: sql<number>`count(*)` }).from(rollupMinute).get()?.n).toBe(
      minuteRowsBefore,
    );
    expect((await dayList(0, N - 1, dogA)).map((d) => d.visibleMs)).toEqual(dogAVisibleBefore);

    // The old days say they come from an older build; the recent ones do not.
    const quality = (await dayList(0, N - 1, 0)).map((d) => d.quality.partial);
    expect(quality[0]).toBe(true);
    expect(quality[N - 1]).toBe(false);
    // The anomaly of yesterday is still flagged against the days with complete data.
    const flags = (await overview(ANOMALY)).household.flags.barkMs;
    expect(flags.headline.state).toBe("high");
    expect(stats.statsStatus().lastError).toBeNull();
  }, 60_000);

  it("raising retention after the prune does not let a rebuild erase the history (F1)", async () => {
    const before = dayRows().map(({ builtMs: _b, horizonFlags: _h, ...rest }) => rest);
    const dogAVisibleBefore = (await dayList(0, N - 1, dogA)).map((d) => d.visibleMs);
    // Protected tracks (the correction, the held-out span) survived the 14-day prune.
    const survivors = fx.db
      .select({ n: sql<number>`count(*)` })
      .from(tracks)
      .where(lt(tracks.endMs, core.clock.now() - 14 * 24 * 60 * MIN))
      .get()?.n;
    expect(survivors).toBeGreaterThan(0);

    core.settings.patch({
      analytics: { eventRetentionDays: 365, trackRetentionDays: 365, sampleRetentionDays: 365 },
    });
    await stats.rebuild(day(0), day(N - 1));
    await stats.idle();
    const after = dayRows().map(({ builtMs: _b, horizonFlags: _h, ...rest }) => rest);
    expect(after).toEqual(before);
    expect((await dayList(0, N - 1, dogA)).map((d) => d.visibleMs)).toEqual(dogAVisibleBefore);
    expect(stats.statsStatus().lastError).toBeNull();
  }, 60_000);
});

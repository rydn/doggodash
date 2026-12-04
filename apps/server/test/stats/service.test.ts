import { heatGrid, notifications, rollupDirty, rollupMinute } from "@doggodash/db";
import { type ServerEvent, statsStatusSchema } from "@doggodash/shared";
import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START_ORDER, STOP_ORDER } from "../../src/services.js";
import { createStats, type StatsRunner } from "../../src/stats/index.js";
import { addDays, MINUTE_MS } from "../../src/stats/time.js";
import { statsCore } from "./core.js";
import {
  addDogTrack,
  addEpisode,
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

describe("stats service", () => {
  let fx: StatsFixture;
  let core: ReturnType<typeof statsCore>;
  let stats: StatsRunner;
  let events: ServerEvent[];
  let day0: string;
  let day1: string;
  let day2: string;
  let day3: string;
  let today: string;

  beforeEach(() => {
    fx = seedStatsFixture();
    [day0, day1, day2, day3] = fx.days as [string, string, string, string];
    today = addDays(day3, 1);
    core = statsCore(fx.handle, at(today, "12:00"));
    events = [];
    core.events.subscribe((e) => events.push(e));
    stats = createStats({ ...core, notify: core.notify });
  });
  afterEach(async () => {
    await stats.stop();
    await core.scheduler.stop();
    fx.handle.sqlite.close();
  });

  const dirty = () =>
    fx.db
      .select({ day: rollupDirty.day, reasons: rollupDirty.reasons })
      .from(rollupDirty)
      .orderBy(asc(rollupDirty.day))
      .all();
  const updatedDays = () =>
    events.flatMap((e) => (e.type === "stats.updated" ? e.days : [])).sort();

  it("is an area that starts after and stops before analytics", () => {
    expect(START_ORDER.indexOf("stats")).toBeGreaterThan(START_ORDER.indexOf("analytics"));
    expect(STOP_ORDER.indexOf("stats")).toBeLessThan(STOP_ORDER.indexOf("analytics"));
    expect(stats.timezone()).toBe(fx.tz);
  });

  it("marks the days and queues the minutes the source events touch", async () => {
    await stats.start();
    const t3 = fx.track("T3", day1);
    core.events.emit({ type: "activity.updated", trackId: t3.id });
    core.events.emit({
      type: "track.identity",
      trackId: t3.id,
      cameraId: CAM2,
      status: "dog",
      dogId: fx.dogA,
    });
    expect(dirty()).toEqual([{ day: day1, reasons: "activity,identity" }]);
    expect(stats.statsStatus().queueMinutes).toBe(20);

    // Held-out spans carry no camera: every camera is queued.
    core.events.emit({ type: "identity.spans", from: at(day2, "07:30"), to: at(day2, "09:00") });
    expect(stats.statsStatus().queueMinutes).toBe(20 + 2 * 90);

    // A continuation after midnight also marks the day its chain started (longest bout).
    const root = addEpisode(fx.db, {
      cameraId: CAM1,
      startMs: at(day0, "23:50"),
      endMs: at(day0, "23:59"),
    });
    const next = addEpisode(fx.db, {
      cameraId: CAM1,
      startMs: at(day1, "00:00"),
      endMs: at(day1, "00:10"),
      continuationOfId: root,
    });
    core.events.emit({ type: "bark.ended", cameraId: CAM1, episodeId: next });
    core.events.emit({ type: "track.ended", cameraId: CAM1, trackId: 987_654 }); // unknown: ignored
    expect(dirty()).toEqual([
      { day: day0, reasons: "bark" },
      { day: day1, reasons: "activity,identity,bark" },
      { day: day2, reasons: "spans" },
    ]);
    const status = stats.statsStatus();
    expect(statsStatusSchema.parse(status)).toEqual(status);
    expect(status).toMatchObject({ dirtyDays: 3, oldestDirtyDay: day0, timezone: fx.tz });

    // After stop() nothing is marked any more.
    await stats.stop();
    core.events.emit({ type: "activity.updated", trackId: fx.track("T3", day2).id });
    expect(dirty()).toHaveLength(3);
  });

  it("builds closed minutes only and keeps the rest queued", async () => {
    core.clock.set(at(day1, "12:15:30"));
    stats.mark(CAM2, at(day1, "12:00"), at(day1, "12:20"), "test");
    await stats.runMinutes();
    const dogA = () =>
      minuteSums(fx.db, CAM2, fx.dogA, at(day1, "00:00"), at(day1, "23:59")).visibleMs;
    // now - 2 min = 12:13:30: the minutes up to 12:13 are closed.
    expect(dogA()).toBe(13 * MINUTE_MS);
    expect(stats.statsStatus().queueMinutes).toBe(7);
    expect(updatedDays()).toEqual([day1]);
    // The trailing window started at the beginning of the (empty) day and reached 12:13.
    const cameraRows = fx.db
      .select({ m: rollupMinute.minuteMs })
      .from(rollupMinute)
      .where(and(eq(rollupMinute.cameraId, CAM1), eq(rollupMinute.dogKey, 0)))
      .all();
    expect(cameraRows).toHaveLength(12 * 60 + 13);
    expect(stats.statsStatus().lagMs).toBe(150_000);

    core.clock.set(at(day1, "12:30"));
    await stats.runMinutes();
    expect(dogA()).toBe(NORMAL_DAY_TRUTH[CAM2].dogA.visibleMs);
    expect(stats.statsStatus()).toMatchObject({
      queueMinutes: 0,
      lastMinutePassMs: at(day1, "12:30"),
      lagMs: 120_000,
    });

    // A mark behind the trailing window (a correction of an older day) is built from the queue.
    const day0DogA = () =>
      minuteSums(fx.db, CAM2, fx.dogA, at(day0, "00:00"), at(day0, "23:59")).visibleMs;
    expect(day0DogA()).toBe(0);
    stats.mark(CAM2, at(day0, "12:00"), at(day0, "12:20"), "test");
    await stats.runMinutes();
    expect(day0DogA()).toBe(NORMAL_DAY_TRUTH[CAM2].dogA.visibleMs);
    expect(stats.statsStatus().queueMinutes).toBe(0);
  });

  it("rebuilds requested days and clears their marks", async () => {
    expect(await stats.rebuild(day0, day3)).toEqual({ days: 4 });
    await stats.idle();
    expect(dirty()).toEqual([]);
    for (const day of fx.days) expect(dayRow(fx.db, day, "*", 0), day).toBeDefined();
    expect(minuteSums(fx.db, CAM2, fx.dogA, fx.range.startMs, fx.range.endMs).rows).toBeGreaterThan(
      0,
    );
    const d1 = dayRow(fx.db, day1, CAM2, fx.dogA);
    expect(d1?.visibleMs).toBe(NORMAL_DAY_TRUTH[CAM2].dogA.visibleMs);
    // Held-out day: Dog A's uncorrected T1 counts as hidden, never under the dog.
    const held = fx.heldOut;
    expect(held).not.toBeNull();
    if (held) {
      expect(minuteDogKeys(fx.db, held.startMs, held.endMs)).toContain(-2);
      expect(dayDogKeys(fx.db, held.day)).toContain(-2);
      expect(minuteSums(fx.db, CAM1, fx.dogA, held.startMs, held.endMs).visibleMs).toBe(0);
    }
    expect(updatedDays()).toEqual(fx.days);
    expect(stats.statsStatus().lastError).toBeNull();
  });

  it("nightly: yesterday and every dirty day before today, oldest first", async () => {
    core.clock.set(at(today, "02:50"));
    stats.mark(CAM1, at(day0, "10:00"), at(day0, "10:05"), "test");
    stats.mark(CAM1, at(today, "01:00"), at(today, "01:05"), "test");
    await stats.runNightly();
    expect(dayRow(fx.db, day0, "*", 0)).toBeDefined();
    expect(dayRow(fx.db, day3, "*", 0)).toBeDefined(); // yesterday, never marked
    expect(dayRow(fx.db, day1, "*", 0)).toBeUndefined();
    expect(dayRow(fx.db, day2, "*", 0)).toBeUndefined();
    // Today stays marked until it is yesterday.
    expect(dirty().map((d) => d.day)).toEqual([today]);
    expect(updatedDays()).toEqual([day0, day3]);
    expect(stats.statsStatus()).toMatchObject({
      lastNightlyMs: at(today, "02:50"),
      dirtyDays: 1,
      oldestDirtyDay: today,
    });

    // runDirty does the same without today; the start-up catch-up adds today, whose row stays.
    stats.mark(CAM2, at(day2, "10:00"), at(day2, "10:05"), "test");
    expect(await stats.runDirty()).toEqual([day2]);
    expect(await stats.runDirty({ today: true })).toEqual([today]);
    expect(dirty().map((d) => d.day)).toEqual([today]);
  });

  it("a restart before the minute pass still rebuilds today's queued marks (F4)", async () => {
    // day1 is "today": the trailing window built Dog A's minutes on fake-2 at 12:00-12:20.
    core.clock.set(at(day1, "12:30"));
    await stats.runMinutes();
    const dogA = () =>
      minuteSums(fx.db, CAM2, fx.dogA, at(day1, "12:00"), at(day1, "12:20")).visibleMs;
    expect(dogA()).toBeGreaterThan(0);

    // A held-out span over those minutes, then a restart before the next minute pass.
    addHeldOutSpan(fx.db, { cameraId: null, startMs: at(day1, "12:00"), endMs: at(day1, "12:20") });
    stats.mark("*", at(day1, "12:00"), at(day1, "12:20"), "spans");
    await stats.stop();
    stats = createStats({ ...core, notify: core.notify }, { startupDelayMs: 5 });

    // The new runner's queue is empty and its trailing window starts at 12:28: the start-up
    // catch-up rebuilds today from rollup_dirty.
    await stats.start();
    await vi.waitFor(() => expect(dogA()).toBe(0));
    await stats.idle();
    expect(minuteDogKeys(fx.db, at(day1, "12:00"), at(day1, "12:20"))).toContain(-2);
    expect(dirty().map((d) => d.day)).toEqual([day1]);
  });

  it("stop() mid-pass puts the unbuilt queued minutes back (F4)", async () => {
    core.clock.set(at(day1, "12:30"));
    // 12 h 20 min: three 6 h chunks. stop() lands after the first one.
    stats.mark(CAM2, at(day1, "00:00"), at(day1, "12:20"), "test");
    expect(stats.statsStatus().queueMinutes).toBe(740);
    const pass = stats.runMinutes();
    setImmediate(() => void stats.stop());
    await pass;
    expect(stats.statsStatus().queueMinutes).toBe(740 - 360);

    await stats.start();
    await stats.runMinutes();
    expect(stats.statsStatus().queueMinutes).toBe(0);
    expect(minuteSums(fx.db, CAM2, fx.dogA, at(day1, "00:00"), at(day1, "23:59")).visibleMs).toBe(
      NORMAL_DAY_TRUTH[CAM2].dogA.visibleMs,
    );
  });

  it("today's rows and heat grids", async () => {
    core.clock.set(at(day3, "18:00"));
    await stats.runToday();
    expect(dayRow(fx.db, day3, "*", 0)?.builtMs).toBe(at(day3, "18:00"));
    await stats.runHeat();
    expect(updatedDays()).toEqual([day3, day3]);
  });

  it("the tail of a wrapping night reaches its start day's heat grid (F6)", async () => {
    expect(core.settings.get().stats.night).toMatchObject({ startHour: 19, endHour: 7 });
    const nightGrid = (day: string) =>
      fx.db
        .select({ samples: heatGrid.samples })
        .from(heatGrid)
        .where(
          and(
            eq(heatGrid.day, day),
            eq(heatGrid.cameraId, CAM2),
            eq(heatGrid.period, "night"),
            eq(heatGrid.dogKey, fx.dogB),
          ),
        )
        .get()?.samples;
    // day3's night runs until today 07:00. The 06:30 heat run comes before the track.
    core.clock.set(at(today, "06:30"));
    await stats.runHeat();
    addDogTrack(fx.db, {
      cameraId: CAM2,
      startMs: at(today, "06:40"),
      endMs: at(today, "06:50"),
      auto: { status: "dog", dogId: fx.dogB },
      sampleStepMs: MINUTE_MS,
    });
    // At 07:30 the current period is today's day, but day3's night still gets its tail.
    core.clock.set(at(today, "07:30"));
    await stats.runHeat();
    expect(nightGrid(day3)).toBe(10);

    // A mark of a morning instant before 07:00 also marks the night's day; 07:00 on does not.
    fx.db.delete(rollupDirty).run();
    stats.mark(CAM2, at(today, "06:40"), at(today, "06:50"), "test");
    expect(dirty().map((d) => d.day)).toEqual([day3, today]);
    fx.db.delete(rollupDirty).run();
    stats.mark(CAM2, at(today, "07:00"), at(today, "07:10"), "test");
    expect(dirty().map((d) => d.day)).toEqual([today]);
  });

  it("checks fresh tracks for the unknown-animal rule", async () => {
    await stats.start();
    const now = core.clock.now();
    const cat = addDogTrack(fx.db, {
      cameraId: CAM1,
      class: "cat",
      startMs: now - 5 * MINUTE_MS,
      endMs: now - 4 * MINUTE_MS,
      auto: { status: "unknown" },
    });
    core.events.emit({ type: "track.ended", cameraId: CAM1, trackId: cat });
    await new Promise((resolve) => setImmediate(resolve));
    const rows = fx.db.select().from(notifications).all();
    expect(rows.map((r) => [r.kind, r.body])).toEqual([
      ["unknown_animal", "A cat on Fake 1 at 11:55 (1 min)."],
    ]);
    expect(dirty().map((d) => d.day)).toEqual([today]);
  });
});

import { type Db, type DbHandle, notifications, rollupDay } from "@doggodash/db";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SKIP_DISABLED, SKIP_RATE_LIMITED } from "../../src/notify/policy.js";
import {
  type Alerts,
  barkWatchWindow,
  createAlerts,
  parseHourlyBark,
} from "../../src/stats/alerts.js";
import { addDays, DAY_MS, type DayKey, MINUTE_MS } from "../../src/stats/time.js";
import { statsCore } from "./core.js";
import {
  addDogTrack,
  addEpisode,
  addHeldOutSpan,
  at,
  CAM1,
  CAM2,
  insertDogs,
  statsDb,
  TZ,
} from "./fixture.js";

const DAY = "2026-06-10";
const NIGHT = { startHour: 19, endHour: 7 };
const zeros = () => new Array<number>(24).fill(0);

function rows(db: Db) {
  return db.select().from(notifications).orderBy(asc(notifications.id)).all();
}

describe("barkWatchWindow", () => {
  it("covers the completed hours of tonight or of today", () => {
    expect(barkWatchWindow(at(DAY, "22:30"), TZ, NIGHT)).toEqual({
      day: DAY,
      label: "tonight",
      startHour: 19,
      spans: [{ dayOffset: 0, fromHour: 19, toHour: 22 }],
    });
    // After midnight the night still belongs to the evening it started on.
    expect(barkWatchWindow(at(DAY, "02:30"), TZ, NIGHT)).toEqual({
      day: addDays(DAY, -1),
      label: "tonight",
      startHour: 19,
      spans: [
        { dayOffset: 0, fromHour: 19, toHour: 24 },
        { dayOffset: 1, fromHour: 0, toHour: 2 },
      ],
    });
    expect(barkWatchWindow(at(DAY, "12:05"), TZ, NIGHT)).toEqual({
      day: DAY,
      label: "today",
      startHour: 0,
      spans: [{ dayOffset: 0, fromHour: 0, toHour: 12 }],
    });
    // Less than one completed hour of the night: nothing to judge yet.
    expect(barkWatchWindow(at(DAY, "19:40"), TZ, NIGHT)).toBeNull();
    // A night that ends before 03:00 leaves "today so far" too short until 03:00.
    expect(barkWatchWindow(at(DAY, "02:30"), TZ, { startHour: 22, endHour: 2 })).toBeNull();
  });
});

describe("stats alerts", () => {
  let handle: DbHandle;
  let db: Db;
  let core: ReturnType<typeof statsCore>;
  let alerts: Alerts;
  let dogA: number;
  let dogB: number;

  beforeEach(() => {
    handle = statsDb();
    db = handle.db;
    ({ dogA, dogB } = insertDogs(db));
    core = statsCore(handle, at(DAY, "21:10"));
    alerts = createAlerts({
      db: handle,
      notify: core.notify,
      settings: core.settings,
      clock: core.clock,
      log: core.log,
      timezone: TZ,
    });
  });
  afterEach(async () => {
    await core.scheduler.stop();
    handle.sqlite.close();
  });

  describe("R1 long bark bout", () => {
    /** A chain of three episodes 21:05 -> now (21:10), the last still open. */
    const chain = (cameraId = CAM1, startTime = "21:05", trackId: number | null = null) => {
      const s = at(DAY, startTime);
      const root = addEpisode(db, {
        cameraId,
        startMs: s,
        endMs: s + MINUTE_MS,
        attribution: trackId === null ? "unattributed" : "visible",
        trackId,
      });
      const mid = addEpisode(db, {
        cameraId,
        startMs: s + MINUTE_MS,
        endMs: s + 3 * MINUTE_MS,
        continuationOfId: root,
      });
      addEpisode(db, {
        cameraId,
        startMs: s + 3 * MINUTE_MS,
        endMs: null,
        continuationOfId: mid,
      });
      return root;
    };

    it("alerts once per continuation chain, with the attributed dog", async () => {
      const t = addDogTrack(db, {
        cameraId: CAM1,
        startMs: at(DAY, "21:00"),
        endMs: at(DAY, "21:08"),
        auto: { status: "dog", dogId: dogA },
      });
      const root = chain(CAM1, "21:05", t);
      expect(await alerts.longBarkTick()).toBe(1);
      core.clock.advance(15_000);
      expect(await alerts.longBarkTick()).toBe(0);
      core.clock.advance(10 * MINUTE_MS);
      expect(await alerts.longBarkTick()).toBe(0);
      const stored = rows(db);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        kind: "long_bark",
        cameraId: CAM1,
        title: "Long barking",
        body: "Barking for 5 min on Fake 1 (since 21:05) (Dog A).",
        priority: 4,
        dedupeKey: `long_bark:${root}`,
        error: null,
      });
    });

    it("gives no dog name for a track inside a held-out span", async () => {
      addHeldOutSpan(db, { cameraId: CAM1, startMs: at(DAY, "20:30"), endMs: at(DAY, "21:30") });
      const t = addDogTrack(db, {
        cameraId: CAM1,
        startMs: at(DAY, "21:00"),
        endMs: at(DAY, "21:08"),
        auto: { status: "dog", dogId: dogA },
      });
      chain(CAM1, "21:05", t);
      expect(await alerts.longBarkTick()).toBe(1);
      expect(rows(db)[0]?.body).toBe("Barking for 5 min on Fake 1 (since 21:05).");
    });

    it("ignores short bouts, duplicates, rejected and old bouts", async () => {
      const s = at(DAY, "21:00");
      const original = addEpisode(db, { cameraId: CAM1, startMs: s, endMs: s + 60_000 });
      addEpisode(db, {
        cameraId: CAM2,
        startMs: s,
        endMs: s + 5 * MINUTE_MS,
        duplicateOfId: original,
      });
      addEpisode(db, { cameraId: CAM2, startMs: s, endMs: s + 5 * MINUTE_MS, review: "rejected" });
      addEpisode(db, { cameraId: CAM2, startMs: at(DAY, "14:00"), endMs: null });
      expect(await alerts.longBarkTick()).toBe(0);
      expect(rows(db)).toHaveLength(0);
    });

    it("stores the alert over the hourly cap as rate limited", async () => {
      for (let i = 0; i < 7; i++) {
        const s = at(DAY, "20:00") + i * 8 * MINUTE_MS;
        addEpisode(db, { cameraId: CAM1, startMs: s, endMs: s + 3 * MINUTE_MS });
      }
      expect(await alerts.longBarkTick()).toBe(7);
      const errors = rows(db).map((r) => r.error);
      expect(errors.filter((e) => e === null)).toHaveLength(6);
      expect(errors.at(-1)).toBe(SKIP_RATE_LIMITED);
    });

    it("lowers the priority in the quiet hours and respects the toggle", async () => {
      core.settings.patch({ stats: { alerts: { quietHours: { startHour: 21, endHour: 7 } } } });
      chain(CAM1, "21:05");
      await alerts.longBarkTick();
      expect(rows(db)[0]?.priority).toBe(2);

      core.settings.patch({ notify: { longBark: false } });
      chain(CAM2, "21:06");
      await alerts.longBarkTick();
      expect(rows(db)[1]).toMatchObject({ cameraId: CAM2, error: SKIP_DISABLED });
    });
  });

  describe("R2 unknown animal", () => {
    beforeEach(() => core.clock.set(at(DAY, "14:10")));

    it("alerts on a fresh cat or a dog that is not ours, once per camera and kind", async () => {
      const cat = addDogTrack(db, {
        cameraId: CAM1,
        class: "cat",
        startMs: at(DAY, "14:03"),
        endMs: at(DAY, "14:03:45"),
        auto: { status: "unknown" },
      });
      expect(await alerts.onTrack(cat)).toBe(true);
      const notOurs = addDogTrack(db, {
        cameraId: CAM2,
        startMs: at(DAY, "14:00"),
        endMs: at(DAY, "14:01"),
        auto: { status: "not_ours" },
      });
      expect(await alerts.onTrack(notOurs)).toBe(true);
      // The same track again (identity recomputed), and a second cat on the same camera.
      expect(await alerts.onTrack(cat)).toBe(false);
      const cat2 = addDogTrack(db, {
        cameraId: CAM1,
        class: "cat",
        startMs: at(DAY, "14:05"),
        endMs: at(DAY, "14:06"),
        auto: { status: "unknown" },
      });
      expect(await alerts.onTrack(cat2)).toBe(false);
      expect(rows(db).map((r) => [r.kind, r.title, r.body, r.priority, r.dedupeKey])).toEqual([
        [
          "unknown_animal",
          "Animal seen",
          "A cat on Fake 1 at 14:03 (45 s).",
          3,
          `unknown_animal:${CAM1}:cat`,
        ],
        [
          "unknown_animal",
          "Unknown dog",
          "A dog that is not yours on Fake 2 at 14:00 (1 min).",
          3,
          `unknown_animal:${CAM2}:not_ours`,
        ],
      ]);
    });

    it("never alerts inside a held-out span, on old tracks, on our dogs or short visits", async () => {
      addHeldOutSpan(db, { cameraId: CAM2, startMs: at(DAY, "13:00"), endMs: at(DAY, "15:00") });
      const heldCat = addDogTrack(db, {
        cameraId: CAM2,
        class: "cat",
        startMs: at(DAY, "14:00"),
        endMs: at(DAY, "14:02"),
        auto: { status: "unknown" },
      });
      // Re-identified after a gallery rebuild two days later.
      const old = addDogTrack(db, {
        cameraId: CAM1,
        startMs: at(DAY, "14:00") - 2 * DAY_MS,
        endMs: at(DAY, "14:05") - 2 * DAY_MS,
        auto: { status: "not_ours" },
      });
      const corrected = addDogTrack(db, {
        cameraId: CAM1,
        class: "cat",
        startMs: at(DAY, "14:00"),
        endMs: at(DAY, "14:02"),
        auto: { status: "unknown" },
        correction: { kind: "dog", dogId: dogB },
      });
      const short = addDogTrack(db, {
        cameraId: CAM1,
        startMs: at(DAY, "14:00"),
        endMs: at(DAY, "14:00:05"),
        auto: { status: "not_ours" },
      });
      const unknown = addDogTrack(db, {
        cameraId: CAM1,
        startMs: at(DAY, "14:00"),
        endMs: at(DAY, "14:02"),
        auto: { status: "unknown" },
        embeddings: 5,
      });
      for (const id of [heldCat, old, corrected, short, unknown, 999_999]) {
        expect(await alerts.onTrack(id), String(id)).toBe(false);
      }
      expect(rows(db)).toHaveLength(0);

      // 'unknown' is opt-in.
      core.settings.patch({ stats: { alerts: { unknownAnimalKinds: ["unknown"] } } });
      expect(await alerts.onTrack(unknown)).toBe(true);
      expect(rows(db)[0]?.body).toBe("An unrecognised dog on Fake 1 at 14:00 (2 min).");
    });
  });

  describe("R3 anomalies", () => {
    const insertDay = (
      day: DayKey,
      cameraKey: string,
      dogKey: number,
      values: Partial<typeof rollupDay.$inferInsert> & { barkHours?: Record<number, number> },
    ) => {
      const { barkHours, ...rest } = values;
      const barkMs = zeros();
      for (const [h, v] of Object.entries(barkHours ?? {})) barkMs[Number(h)] = v;
      db.insert(rollupDay)
        .values({
          day,
          cameraKey,
          dogKey,
          builtMs: core.clock.now(),
          expectedMs: dogKey === 0 ? DAY_MS : 0,
          hourly: JSON.stringify({
            visibleMs: zeros(),
            activeMs: zeros(),
            restingMs: zeros(),
            barkMs,
            barkEpisodes: zeros(),
          }),
          ...rest,
        })
        .run();
    };

    it("flags barking tonight at 3x the 28-day median, once", async () => {
      core.clock.set(at(DAY, "22:30"));
      for (let k = 1; k <= 28; k++) {
        const v = k % 2 === 0 ? 65_000 : 55_000; // 195 s / 165 s a night: median 180 s
        for (const cam of ["*", CAM1]) {
          insertDay(addDays(DAY, -k), cam, 0, {
            listeningMs: DAY_MS,
            barkHours: { 19: v, 20: v, 21: v },
          });
        }
      }
      for (const cam of ["*", CAM1]) {
        // Hour 22 is still running: not part of the window.
        insertDay(DAY, cam, 0, {
          listeningMs: DAY_MS,
          barkHours: { 19: 180_000, 20: 180_000, 21: 180_000, 22: 3_000_000 },
        });
      }
      expect(await alerts.barkWatch()).toBe(2);
      expect(await alerts.barkWatch()).toBe(0);
      expect(rows(db).map((r) => [r.kind, r.cameraId, r.title, r.body, r.dedupeKey])).toEqual([
        [
          "stats_anomaly",
          null,
          "Barking 3.0x usual tonight",
          "All cameras: 9 min of barking since 19:00 (usual 3 min, 28-day median).",
          `anomaly:bark:*:${DAY}:tonight`,
        ],
        [
          "stats_anomaly",
          CAM1,
          "Barking 3.0x usual tonight",
          "Fake 1: 9 min of barking since 19:00 (usual 3 min, 28-day median).",
          `anomaly:bark:${CAM1}:${DAY}:tonight`,
        ],
      ]);
    });

    it("reads a stored row with NULL hourly as a quiet day, not a missing one", async () => {
      expect(parseHourlyBark(null)).toEqual(zeros());
      expect(parseHourlyBark("not json")).toBeNull();
      expect(parseHourlyBark(JSON.stringify({ barkMs: [1, 2] }))).toBeNull();

      // 02:30: tonight is 19:00-24:00 of DAY plus 00:00-02:00 of the next day, whose row has
      // no hourly arrays yet (nothing happened after midnight).
      const next = addDays(DAY, 1);
      core.clock.set(at(next, "02:30"));
      for (let k = 1; k <= 28; k++) {
        insertDay(addDays(DAY, -k), "*", 0, { listeningMs: DAY_MS, barkHours: { 20: 60_000 } });
      }
      insertDay(DAY, "*", 0, {
        listeningMs: DAY_MS,
        barkHours: { 19: 600_000, 20: 600_000, 21: 600_000 },
      });
      insertDay(next, "*", 0, { listeningMs: DAY_MS, hourly: null });
      expect(await alerts.barkWatch()).toBe(1);
      expect(rows(db).map((r) => r.dedupeKey)).toEqual([`anomaly:bark:*:${DAY}:tonight`]);
    });

    it("needs enough valid history and a fresh row", async () => {
      core.clock.set(at(DAY, "22:30"));
      const refreshed: DayKey[][] = [];
      const watched = createAlerts({
        db: handle,
        notify: core.notify,
        settings: core.settings,
        clock: core.clock,
        log: core.log,
        timezone: TZ,
        refreshDays: (days) => refreshed.push(days),
      });
      for (let k = 1; k <= 28; k++) {
        // Poor listening coverage: none of these nights is a valid baseline day.
        insertDay(addDays(DAY, -k), "*", 0, { listeningMs: DAY_MS / 2, barkHours: { 20: 60_000 } });
      }
      insertDay(DAY, "*", 0, { listeningMs: DAY_MS, barkHours: { 20: 3_000_000 } });
      expect(await watched.barkWatch()).toBe(0);
      expect(refreshed).toEqual([]);
      core.clock.advance(11 * MINUTE_MS);
      await watched.barkWatch();
      expect(refreshed).toEqual([[DAY]]);
      expect(rows(db)).toHaveLength(0);
    });

    describe("day summary", () => {
      const YESTERDAY = addDays(DAY, -1);
      const seedHistory = (yesterdayAnalysed: number) => {
        for (let k = 1; k <= 28; k++) {
          const d = addDays(YESTERDAY, -k);
          const odd = k % 2 === 1;
          insertDay(d, "*", 0, { analysedMs: DAY_MS, togetherMs: 30 * MINUTE_MS });
          insertDay(d, "*", dogA, {
            activeMs: (odd ? 29 : 31) * MINUTE_MS,
            visibleMs: 60 * MINUTE_MS,
          });
          insertDay(d, "*", dogB, {
            activeMs: 20 * MINUTE_MS,
            restingMs: (odd ? 238 : 242) * MINUTE_MS,
            visibleMs: 300 * MINUTE_MS,
          });
        }
        insertDay(YESTERDAY, "*", 0, {
          analysedMs: yesterdayAnalysed,
          togetherMs: 30 * MINUTE_MS,
        });
        insertDay(YESTERDAY, "*", dogA, { activeMs: 120 * MINUTE_MS, visibleMs: 180 * MINUTE_MS });
        insertDay(YESTERDAY, "*", dogB, {
          activeMs: 20 * MINUTE_MS,
          restingMs: 60 * MINUTE_MS,
          visibleMs: 300 * MINUTE_MS,
        });
      };

      it("lists every flagged metric of the day in one notification", async () => {
        core.clock.set(at(DAY, "03:00"));
        seedHistory(DAY_MS);
        expect(await alerts.evaluateDay(YESTERDAY)).toBe(true);
        expect(await alerts.evaluateDay(YESTERDAY)).toBe(false);
        expect(rows(db).map((r) => [r.kind, r.title, r.body, r.dedupeKey])).toEqual([
          [
            "stats_anomaly",
            "Unusual day",
            "Yesterday: Dog A active 4.0x usual (2 h); Dog B rested 25% of usual (1 h).",
            `anomaly:day:${YESTERDAY}`,
          ],
        ]);
      });

      it("does not call a camera outage a lazy dog", async () => {
        core.clock.set(at(DAY, "03:00"));
        seedHistory(DAY_MS / 2);
        expect(await alerts.evaluateDay(YESTERDAY)).toBe(true);
        expect(rows(db)[0]?.body).toBe("Yesterday: Dog A active 4.0x usual (2 h).");
      });
    });

    it("counts the alerts sent in the last 24 h", () => {
      const now = core.clock.now();
      const add = (kind: string, sentMs: number | null) =>
        db
          .insert(notifications)
          .values({ tsMs: now, kind, title: "t", body: "b", sentMs, attempts: 1 })
          .run();
      add("long_bark", now - 1000);
      add("unknown_animal", now - 2 * DAY_MS);
      add("stats_anomaly", null);
      add("camera_offline", now - 1000);
      expect(alerts.sent24h()).toBe(1);
    });
  });
});

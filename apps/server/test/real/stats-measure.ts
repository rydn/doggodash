// Phase 5 T15: rollup rebuild timings and rollup sizes on SYNTHETIC data only (no camera, no
// recording, nobody's dogs: "Dog A" and "Dog B" of the stats test fixture).
//
//   STATS_MEASURE_DAYS=7 pnpm --filter @doggodash/server exec tsx test/real/stats-measure.ts
//
// Seeds a busy synthetic day on two cameras (fake-1, fake-2) for N days into an in-memory
// database migrated like production: 07:00-22:00 a 5-minute dog track every 10 minutes per camera
// (walk 2 min, rest 2 min, run 1 min; 1 Hz samples), a 3-minute person track every 30 minutes, a
// 30-second bark episode every 20 minutes, analytics and audio coverage and stream health all
// day. That is far busier than a real day of two dogs, so the timings are an upper bound. Then it
// times rebuildMinutes (per camera-day), rebuildDay and rebuildHeat for every day, and reports
// rows and bytes per day of rollup_minute, rollup_day and heat_grid (dbstat, tables plus their
// indexes).
import { DOG_KEY_HOUSEHOLD } from "@doggodash/db";
import { rebuildDay } from "../../src/stats/day.js";
import { rebuildHeat } from "../../src/stats/heat.js";
import { rebuildMinutes } from "../../src/stats/minute.js";
import { OPEN_HORIZONS } from "../../src/stats/sources.js";
import { addDays, DEFAULT_NIGHT, dayBounds, daysBetween } from "../../src/stats/time.js";
import type { StatsContext } from "../../src/stats/types.js";
import {
  addCoverage,
  addDogTrack,
  addEpisode,
  addHealth,
  addOtherTrack,
  addPreset,
  at,
  CAMERAS,
  insertDogs,
  statsDb,
  TZ,
} from "../stats/fixture.js";

const N = Number(process.env["STATS_MEASURE_DAYS"] ?? 7);
const FIRST = "2026-06-01";
const MIN = 60_000;

const handle = statsDb();
const { db, sqlite } = handle;
const days = daysBetween(FIRST, addDays(FIRST, N - 1));

const seedStart = performance.now();
handle.sqlite.transaction(() => {
  const { dogA, dogB } = insertDogs(db);
  const presets = Object.fromEntries(CAMERAS.map((c) => [c, addPreset(db, c, "home")]));
  for (const day of days) {
    const { startMs, endMs } = dayBounds(day, TZ);
    for (const cam of CAMERAS) {
      addHealth(handle, cam, startMs, endMs, "online", ["main", "sub"]);
      addCoverage(db, "analytics", { cameraId: cam, startMs, endMs, state: "analysing" });
      addCoverage(db, "audio", { cameraId: cam, startMs, endMs, state: "listening" });
      let i = 0;
      for (let t = at(day, "07:00"); t < at(day, "22:00"); t += 10 * MIN, i++) {
        const dog = i % 2 === 0 ? dogA : dogB;
        const trackId = addDogTrack(db, {
          cameraId: cam,
          startMs: t,
          endMs: t + 5 * MIN,
          presetId: presets[cam] ?? null,
          auto: { status: "dog", dogId: dog },
          embeddings: 6,
          sampleStepMs: 1000,
          box: { x: 0.1 + (i % 7) * 0.1, y: 0.4, w: 0.1, h: 0.2 },
          segments: [
            { state: "walking", startMs: t, endMs: t + 2 * MIN, meanSpeed: 0.5 },
            { state: "stationary", startMs: t + 2 * MIN, endMs: t + 4 * MIN, meanSpeed: 0 },
            { state: "running", startMs: t + 4 * MIN, endMs: t + 5 * MIN, meanSpeed: 2 },
          ],
        });
        if (i % 2 === 0) {
          addEpisode(db, {
            cameraId: cam,
            startMs: t + 30_000,
            endMs: t + 60_000,
            barkCount: 6,
            attribution: "visible",
            trackId,
          });
        }
        if (i % 3 === 0) {
          addOtherTrack(db, {
            cameraId: cam,
            class: "person",
            startMs: t + MIN,
            endMs: t + 4 * MIN,
            presetId: presets[cam] ?? null,
            sampleStepMs: 1000,
          });
        }
      }
    }
  }
})();
const seedMs = performance.now() - seedStart;

const ctx = (): StatsContext => ({
  timezone: TZ,
  nowMs: dayBounds(addDays(days[days.length - 1] ?? FIRST, 1), TZ).endMs,
  horizons: OPEN_HORIZONS,
  night: DEFAULT_NIGHT,
});

const timings: Array<{ day: string; minutesMs: number; dayMs: number; heatMs: number }> = [];
for (const day of days) {
  const { startMs, endMs } = dayBounds(day, TZ);
  let t0 = performance.now();
  for (const cam of CAMERAS) rebuildMinutes(db, cam, startMs, endMs, ctx());
  const minutesMs = performance.now() - t0;
  t0 = performance.now();
  rebuildDay(db, day, ctx());
  const dayMs = performance.now() - t0;
  t0 = performance.now();
  rebuildHeat(db, day, ctx());
  const heatMs = performance.now() - t0;
  timings.push({ day, minutesMs, dayMs, heatMs });
}
// A second pass over the same days: what a nightly re-run or a "Rebuild statistics" costs.
const again = performance.now();
for (const day of days) {
  const { startMs, endMs } = dayBounds(day, TZ);
  for (const cam of CAMERAS) rebuildMinutes(db, cam, startMs, endMs, ctx());
  rebuildDay(db, day, ctx());
  rebuildHeat(db, day, ctx());
}
const againMs = performance.now() - again;

const count = (table: string, where = "") =>
  (sqlite.prepare(`SELECT count(*) AS n FROM ${table} ${where}`).get() as { n: number }).n;
const bytes = (names: string[]) =>
  (
    sqlite
      .prepare(
        `SELECT coalesce(sum(pgsize), 0) AS b FROM dbstat WHERE name IN (${names.map(() => "?").join(",")})`,
      )
      .get(...names) as { b: number }
  ).b;
const indexesOf = (table: string) =>
  (
    sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
      .all(table) as Array<{ name: string }>
  ).map((r) => r.name);

const sizes = ["rollup_minute", "rollup_day", "heat_grid"].map((table) => {
  const rows = count(table);
  const b = bytes([table, ...indexesOf(table)]);
  return { table, rowsPerDay: rows / N, bytesPerDay: b / N, mbPerYear: ((b / N) * 365) / 1e6 };
});
const cameraRows = count("rollup_minute", `WHERE dog_key = ${DOG_KEY_HOUSEHOLD}`);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

console.log(
  JSON.stringify(
    {
      days: N,
      seed: {
        ms: Math.round(seedMs),
        tracks: count("tracks"),
        samples: count("track_samples"),
        segments: count("activity_segments"),
        episodes: count("bark_episodes"),
      },
      rebuildMedianMs: {
        minutesPerCameraDay: Number(
          (median(timings.map((t) => t.minutesMs)) / CAMERAS.length).toFixed(1),
        ),
        day: Number(median(timings.map((t) => t.dayMs)).toFixed(1)),
        heat: Number(median(timings.map((t) => t.heatMs)).toFixed(1)),
      },
      rebuildAllDaysAgainMs: Math.round(againMs),
      perDay: timings.map((t) => ({
        day: t.day,
        minutes: Math.round(t.minutesMs),
        dayRollup: Math.round(t.dayMs),
        heat: Math.round(t.heatMs),
      })),
      sizes: sizes.map((s) => ({
        ...s,
        rowsPerDay: Math.round(s.rowsPerDay),
        bytesPerDay: Math.round(s.bytesPerDay),
        mbPerYear: Number(s.mbPerYear.toFixed(1)),
      })),
      cameraMinuteRowsPerDay: Math.round(cameraRows / N),
    },
    null,
    2,
  ),
);

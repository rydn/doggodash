// Round-trip fixtures of the statistics API schemas (src/api/stats.ts). api.test.ts merges them
// into its table, which requires one entry per exported schema; api-stats.test.ts reuses the
// values. Synthetic data only.
import type { Sample } from "./api-audio-fixtures.js";

export const T0 = 1_764_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const same = (...values: unknown[]): Sample[] => values.map((v) => ({ in: v }));
const zeros24 = () => Array.from({ length: 24 }, () => 0);
const hours24 = (at: number, value: number) => zeros24().map((v, i) => (i === at ? value : v));

export const statsSettings = {
  night: { startHour: 19, endHour: 7 },
  anomaly: { k: 3.5, minRatio: 2, minCoverage: 0.8, minDays7: 5, minDays28: 14 },
  alerts: {
    longBarkMinS: 120,
    unknownAnimalKinds: ["not_ours", "cat"],
    unknownAnimalMinS: 10,
    maxPerHour: 6,
    quietHours: null,
  },
  digestHour: 20,
};

export const quality = {
  uptime: 0.99,
  analysed: 0.97,
  listening: 0.95,
  identified: 0.8,
  tracks: 40,
  unknown: 6,
  hidden: 2,
  corrections: 3,
  grade: "good",
  partial: false,
};

const noQuality = {
  uptime: null,
  analysed: null,
  listening: null,
  identified: null,
  tracks: 0,
  unknown: 0,
  hidden: 0,
  corrections: 0,
  grade: "none",
  partial: false,
};

export const flag7 = {
  window: 7,
  state: "normal",
  median: 3_600_000,
  mad: 600_000,
  z: 0.4,
  ratio: 1.1,
  validDays: 7,
};
export const flag28 = {
  window: 28,
  state: "insufficient",
  median: 3_000_000,
  mad: 500_000,
  z: null,
  ratio: null,
  validDays: 9,
};
const highFlag = {
  window: 28,
  state: "high",
  median: 270_000,
  mad: 60_000,
  z: 4.2,
  ratio: 3,
  validDays: 28,
};
export const metricFlags = { w7: flag7, w28: flag28, headline: flag7 };

const kinds = { bark: 120_000, howl: 0, whine: 5_000, growl: 0 };
const noKinds = { bark: 0, howl: 0, whine: 0, growl: 0 };
const bout = { episodeId: 7, cameraId: "garden-1", startMs: T0 + 21 * HOUR, durationMs: 180_000 };
const prunedBout = { episodeId: null, cameraId: "garden-2", startMs: T0, durationMs: 60_000 };

const hourly = {
  visibleMs: hours24(9, 1_800_000),
  activeMs: hours24(9, 600_000),
  restingMs: hours24(9, 1_200_000),
  barkMs: hours24(21, 120_000),
  barkEpisodes: hours24(21, 4),
};

export const dogDay = {
  visibleMs: 7_200_000,
  activeMs: 2_400_000,
  runningMs: 300_000,
  restingMs: 4_800_000,
  restActiveRatio: 2,
  longestRestMs: 3_000_000,
  longestRestStartMs: T0 + 13 * HOUR,
  firstActiveMs: T0 + 7 * HOUR,
  lastActiveMs: T0 + 22 * HOUR,
  distanceBl: 812.5,
  barkMs: 120_000,
  barkEpisodes: 4,
  longestBout: bout,
  kinds,
};

const quietDay = {
  visibleMs: 0,
  activeMs: 0,
  runningMs: 0,
  restingMs: 0,
  restActiveRatio: null,
  longestRestMs: 0,
  longestRestStartMs: null,
  firstActiveMs: null,
  lastActiveMs: null,
  distanceBl: 0,
  barkMs: 0,
  barkEpisodes: 0,
  longestBout: null,
  kinds: noKinds,
};

const dogFlags = {
  activeMs: metricFlags,
  restingMs: metricFlags,
  visibleMs: metricFlags,
  barkMs: { w7: flag7, w28: highFlag, headline: highFlag },
};

export const overview = {
  day: "2025-11-24",
  timezone: "Europe/London",
  builtMs: T0 + DAY,
  dogs: [
    { dogKey: 1, day: dogDay, flags: dogFlags },
    { dogKey: 2, day: quietDay, flags: dogFlags },
    { dogKey: -1, day: quietDay, flags: dogFlags },
    { dogKey: -2, day: quietDay, flags: dogFlags },
  ],
  household: {
    togetherMs: 900_000,
    pairs: { "1-2": 900_000 },
    dogPersonMs: 1_200_000,
    personMs: 3_600_000,
    otherAnimalMs: 30_000,
    barkMs: 150_000,
    barkEpisodes: 5,
    barkCount: 31,
    longestBout: bout,
    kinds,
    flags: { barkMs: metricFlags, barkEpisodes: metricFlags, togetherMs: metricFlags },
  },
  quality,
  cameras: [
    { cameraId: "garden-1", quality },
    { cameraId: "garden-2", quality: { ...quality, grade: "partial", partial: true } },
  ],
};

export const statsDay = {
  day: "2025-11-24",
  ...dogDay,
  barkCount: 25,
  personMs: 0,
  otherAnimalMs: 0,
  dogPersonMs: 0,
  togetherMs: 0,
  hourly,
  quality,
};

export const barkCalendar = {
  days: [
    {
      day: "2025-11-24",
      barkMs: 150_000,
      barkEpisodes: 5,
      hours: { barkMs: hours24(21, 150_000), barkEpisodes: hours24(21, 5) },
      listening: 0.95,
    },
    {
      day: "2025-11-25",
      barkMs: 0,
      barkEpisodes: 0,
      hours: { barkMs: zeros24(), barkEpisodes: zeros24() },
      listening: null,
    },
  ],
  longest: [bout, prunedBout],
  kinds,
  attribution: [
    { dogKey: 1, barkMs: 120_000 },
    { dogKey: -2, barkMs: 10_000 },
  ],
};

export const series = {
  t: [T0 / 1000, T0 / 1000 + 60, T0 / 1000 + 120],
  series: {
    visibleMs: [60_000, 30_000, 0],
    activeMs: [20_000, 0, 0],
    restingMs: [40_000, 30_000, 0],
    barkMs: [0, 2_500, 0],
    analysedMs: [60_000, 60_000, 60_000],
    onlineMs: [60_000, 60_000, 60_000],
  },
  step: 60,
};

export const heatCells = (): number[] => {
  const cells = Array.from({ length: 64 * 36 }, () => 0);
  cells[0] = 3;
  cells[64 * 20 + 31] = 540;
  return cells;
};

export const heat = {
  cols: 64,
  rows: 36,
  cells: heatCells(),
  maxCell: 540,
  samples: 543,
  days: 2,
  presets: [
    { presetKey: 3, name: "Lawn", days: 2 },
    { presetKey: 0, name: null, days: 1 },
  ],
};

export const zones = {
  zones: [
    {
      zoneId: 2,
      name: "Lawn",
      cameraId: "garden-1",
      deleted: false,
      dwellMs: 1_800_000,
      visits: 4,
      meanDwellMs: 450_000,
    },
    {
      zoneId: 5,
      name: "Bed",
      cameraId: "garden-2",
      deleted: true,
      dwellMs: 100,
      visits: 3,
      meanDwellMs: 33.333,
    },
  ],
  transitions: [{ fromZoneId: 2, toZoneId: 5, count: 3 }],
};

export const statsStatus = {
  lastMinutePassMs: T0,
  lastNightlyMs: T0 - HOUR,
  lastNightlyDurationMs: 2_400,
  dirtyDays: 2,
  oldestDirtyDay: "2025-11-20",
  queueMinutes: 12,
  lagMs: 95_000,
  lastError: null,
  timezone: "Europe/London",
  alertsSent24h: 1,
};

const freshStatus = {
  lastMinutePassMs: null,
  lastNightlyMs: null,
  lastNightlyDurationMs: null,
  dirtyDays: 0,
  oldestDirtyDay: null,
  queueMinutes: 0,
  lagMs: null,
  lastError: "rollup build failed",
  timezone: "UTC",
  alertsSent24h: 0,
};

export const STATS_FIXTURES: Record<string, Sample[]> = {
  dogKeySchema: same(1, 0, -1, -2, -3, -4, 42),
  cameraKeySchema: same("*", "garden-1"),
  unknownAnimalKindSchema: same("not_ours", "cat", "unknown", "bird"),
  hourWindowSchema: same({ startHour: 19, endHour: 7 }, { startHour: 0, endHour: 23 }),
  statsSettingsSchema: same(statsSettings, {
    ...statsSettings,
    alerts: {
      ...statsSettings.alerts,
      unknownAnimalKinds: [],
      quietHours: { startHour: 22, endHour: 6 },
    },
    digestHour: 0,
  }),
  statsSettingsPatchSchema: same(
    { digestHour: 23 },
    { night: { startHour: 20 } },
    { anomaly: { k: 4, minDays28: 21 } },
    { alerts: { quietHours: { startHour: 22, endHour: 6 }, unknownAnimalKinds: ["bird"] } },
    { alerts: { quietHours: null } },
  ),
  qualityGradeSchema: same("good", "partial", "poor", "none"),
  qualitySchema: same(quality, noQuality),
  flagStateSchema: same("insufficient", "normal", "high", "low"),
  flagWindowSchema: same(7, 28),
  flagSchema: same(flag7, flag28, highFlag, { ...flag7, state: "low", z: -3.9, ratio: 0.2 }),
  metricFlagsSchema: same(metricFlags),
  statsMetricSchema: same(
    "activeMs",
    "restingMs",
    "visibleMs",
    "barkMs",
    "barkEpisodes",
    "togetherMs",
  ),
  barkKindsMsSchema: same(kinds, noKinds),
  boutSchema: same(bout, prunedBout),
  hourlySchema: same(hourly),
  dogDaySchema: same(dogDay, quietDay),
  dogPairsSchema: same({}, { "1-2": 600_000, "1-3": 0 }),
  // 1 overview
  statsOverviewQuerySchema: same({}, { day: "2025-11-24" }),
  statsOverviewSchema: same(overview, {
    ...overview,
    builtMs: null,
    dogs: [],
    cameras: [],
    quality: noQuality,
  }),
  // 2 days
  statsDaysQuerySchema: [
    {
      in: { from: "2025-01-01", to: "2025-12-31" },
      out: { from: "2025-01-01", to: "2025-12-31", dogKey: 0, camera: "*" },
    },
    {
      in: { from: "2025-11-24", to: "2025-11-24", dogKey: "-2", camera: "garden-1", x: "1" },
      out: { from: "2025-11-24", to: "2025-11-24", dogKey: -2, camera: "garden-1" },
    },
  ],
  statsDaySchema: same(statsDay),
  statsDayListSchema: same([], [statsDay]),
  // 3 barks calendar
  statsBarkCalendarQuerySchema: [
    {
      in: { from: "2025-11-01", to: "2025-11-30", dogKey: "1" },
      out: { from: "2025-11-01", to: "2025-11-30", dogKey: 1 },
    },
    {
      in: { from: "2024-02-29", to: "2024-02-29" },
      out: { from: "2024-02-29", to: "2024-02-29", dogKey: 0 },
    },
  ],
  statsBarkCalendarSchema: same(barkCalendar, {
    days: [],
    longest: [],
    kinds: noKinds,
    attribution: [],
  }),
  // 4 minute series
  statsSeriesStepSchema: same(60, 300, 900, 3600),
  statsSeriesQuerySchema: [
    {
      in: { from: String(T0), to: String(T0 + DAY) },
      out: { from: T0, to: T0 + DAY, camera: "*" },
    },
    {
      in: {
        from: String(T0),
        to: String(T0 + HOUR),
        step: "900",
        camera: "garden-2",
        dogKey: "-1",
      },
      out: { from: T0, to: T0 + HOUR, step: 900, camera: "garden-2", dogKey: -1 },
    },
  ],
  statsSeriesSchema: same(series, {
    t: [],
    series: {
      visibleMs: [],
      activeMs: [],
      restingMs: [],
      barkMs: [],
      analysedMs: [],
      onlineMs: [],
    },
    step: 3600,
  }),
  // 5 heatmap, 6 snapshot
  heatPeriodSchema: same("day", "night", "all"),
  statsHeatQuerySchema: [
    {
      in: { camera: "garden-1", preset: "0", from: "2025-11-01", to: "2025-11-30" },
      out: {
        camera: "garden-1",
        preset: 0,
        from: "2025-11-01",
        to: "2025-11-30",
        period: "all",
        dogKey: 0,
      },
    },
    {
      in: {
        camera: "garden-1",
        preset: "3",
        from: "2025-11-24",
        to: "2025-11-24",
        period: "night",
        dogKey: "-4",
      },
      out: {
        camera: "garden-1",
        preset: 3,
        from: "2025-11-24",
        to: "2025-11-24",
        period: "night",
        dogKey: -4,
      },
    },
  ],
  statsHeatSchema: same(heat, {
    ...heat,
    cells: Array.from({ length: 64 * 36 }, () => 0),
    maxCell: 0,
    samples: 0,
    days: 0,
    presets: [],
  }),
  statsHeatSnapshotQuerySchema: [
    { in: { camera: "garden-1", preset: "3" }, out: { camera: "garden-1", preset: 3 } },
  ],
  // 7 zones
  statsZonesQuerySchema: [
    {
      in: { from: "2025-11-01", to: "2025-11-07" },
      out: { from: "2025-11-01", to: "2025-11-07", dogKey: 0 },
    },
  ],
  statsZonesSchema: same(zones, { zones: [], transitions: [] }),
  // 8 baselines
  statsBaselinesQuerySchema: [
    { in: {}, out: { dogKey: 0 } },
    { in: { day: "2025-11-24", dogKey: "2" }, out: { day: "2025-11-24", dogKey: 2 } },
  ],
  statsBaselinesSchema: same(
    { metrics: [] },
    {
      metrics: [
        { metric: "activeMs", value: 2_400_000, ...metricFlags },
        { metric: "barkEpisodes", value: 12, w7: flag7, w28: highFlag, headline: highFlag },
      ],
    },
  ),
  // 9 status, 10 rebuild
  statsStatusSchema: same(statsStatus, freshStatus),
  statsRebuildRequestSchema: same(
    { from: "2025-11-01", to: "2025-11-30" },
    { from: "2025-11-24", to: "2025-11-24" },
  ),
  statsRebuildResponseSchema: same({ days: 30 }, { days: 0 }),
};

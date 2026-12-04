// Fixtures of the statistics page, parsed with the shared schemas so they cannot drift from the
// contracts. Synthetic data only; dog names come from crop-fixtures ("Dog A", "Dog B").
import {
  type DogDay,
  type Flag,
  type MetricFlags,
  type Quality,
  type StatsDay,
  type StatsOverview,
  type StatsSeries,
  type StatsStatus,
  statsDaySchema,
  statsOverviewSchema,
  statsSeriesSchema,
  statsStatusSchema,
} from "@doggodash/shared/api";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Local midnight of 2026-11-24 in the test process's zone. */
export const STATS_DAY = "2026-11-24";
export const STATS_T0 = new Date(2026, 10, 24, 0, 0, 0).getTime();

/**
 * A stats zone (fixed offset, no DST) whose offset differs from the test process's zone, so a
 * test that passes does not depend on the browser zone happening to equal the stats zone.
 */
export const STATS_TZ =
  -new Date(2026, 10, 24).getTimezoneOffset() === 14 * 60
    ? "Pacific/Pago_Pago"
    : "Pacific/Kiritimati";
const STATS_TZ_OFFSET = (STATS_TZ === "Pacific/Kiritimati" ? 14 : -11) * HOUR;

/** The first instant of local day `day` in STATS_TZ. */
export function statsDayStart(day: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d) - STATS_TZ_OFFSET;
}

export function statsStatusFixture(timezone: string = STATS_TZ): StatsStatus {
  return statsStatusSchema.parse({
    lastMinutePassMs: null,
    lastNightlyMs: null,
    lastNightlyDurationMs: null,
    dirtyDays: 0,
    oldestDirtyDay: null,
    queueMinutes: 0,
    lagMs: null,
    lastError: null,
    timezone,
    alertsSent24h: 0,
  });
}

export const zeros24 = (): number[] => Array.from({ length: 24 }, () => 0);
const at = (hour: number, value: number) => zeros24().map((v, i) => (i === hour ? value : v));

export function qualityFixture(overrides: Partial<Quality> = {}): Quality {
  return {
    uptime: 0.99,
    analysed: 0.97,
    listening: 0.96,
    identified: 0.8,
    tracks: 40,
    unknown: 6,
    hidden: 2,
    corrections: 3,
    grade: "good",
    partial: false,
    ...overrides,
  };
}

export function flagFixture(overrides: Partial<Flag> = {}): Flag {
  return {
    window: 7,
    state: "normal",
    median: HOUR,
    mad: 10 * MIN,
    z: 0.4,
    ratio: 1.1,
    validDays: 7,
    ...overrides,
  };
}

export const NORMAL_FLAGS: MetricFlags = {
  w7: flagFixture(),
  w28: flagFixture({ window: 28, validDays: 26 }),
  headline: flagFixture({ window: 28, validDays: 26 }),
};

const highBark = flagFixture({
  window: 28,
  state: "high",
  median: 2 * MIN,
  mad: 30_000,
  z: 5.1,
  ratio: 3,
  validDays: 28,
});
export const HIGH_BARK_FLAGS: MetricFlags = {
  w7: flagFixture(),
  w28: highBark,
  headline: highBark,
};

export const LEARNING_FLAGS: MetricFlags = {
  w7: flagFixture({ state: "insufficient", z: null, ratio: null, validDays: 3 }),
  w28: flagFixture({ window: 28, state: "insufficient", z: null, ratio: null, validDays: 3 }),
  headline: flagFixture({ state: "insufficient", z: null, ratio: null, validDays: 3 }),
};

export function dogDayFixture(overrides: Partial<DogDay> = {}): DogDay {
  return {
    visibleMs: 2 * HOUR,
    activeMs: 40 * MIN,
    runningMs: 5 * MIN,
    restingMs: 80 * MIN,
    restActiveRatio: 2,
    longestRestMs: 50 * MIN,
    longestRestStartMs: STATS_T0 + 13 * HOUR,
    firstActiveMs: STATS_T0 + 7 * HOUR,
    lastActiveMs: STATS_T0 + 22 * HOUR,
    distanceBl: 812.4,
    barkMs: 6 * MIN,
    barkEpisodes: 4,
    longestBout: {
      episodeId: 7,
      cameraId: "fake-1",
      startMs: STATS_T0 + 21 * HOUR,
      durationMs: 3 * MIN,
    },
    kinds: { bark: 5 * MIN, howl: 0, whine: MIN, growl: 0 },
    ...overrides,
  };
}

export const QUIET_DAY: DogDay = dogDayFixture({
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
  kinds: { bark: 0, howl: 0, whine: 0, growl: 0 },
});

const dogFlags = (barkMs: MetricFlags = NORMAL_FLAGS) => ({
  activeMs: NORMAL_FLAGS,
  restingMs: NORMAL_FLAGS,
  visibleMs: NORMAL_FLAGS,
  barkMs,
});

export function overviewFixture(overrides: Partial<StatsOverview> = {}): StatsOverview {
  return statsOverviewSchema.parse({
    day: STATS_DAY,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    builtMs: STATS_T0 + 24 * HOUR,
    dogs: [
      // Dog B first on purpose: the page orders by the user's dog order.
      {
        dogKey: 2,
        day: dogDayFixture({ activeMs: 20 * MIN, longestBout: null }),
        flags: dogFlags(),
      },
      { dogKey: 1, day: dogDayFixture(), flags: dogFlags(HIGH_BARK_FLAGS) },
      {
        dogKey: -1,
        day: dogDayFixture({ visibleMs: 5 * MIN, longestBout: null }),
        flags: dogFlags(LEARNING_FLAGS),
      },
      { dogKey: -2, day: QUIET_DAY, flags: dogFlags() },
    ],
    household: {
      togetherMs: 15 * MIN,
      pairs: { "1-2": 15 * MIN },
      dogPersonMs: 20 * MIN,
      personMs: HOUR,
      otherAnimalMs: 30_000,
      barkMs: 7 * MIN,
      barkEpisodes: 5,
      barkCount: 31,
      longestBout: {
        episodeId: null,
        cameraId: "fake-1",
        startMs: STATS_T0 + 21 * HOUR,
        durationMs: 3 * MIN,
      },
      kinds: { bark: 6 * MIN, howl: 0, whine: MIN, growl: 0 },
      flags: { barkMs: NORMAL_FLAGS, barkEpisodes: NORMAL_FLAGS, togetherMs: NORMAL_FLAGS },
    },
    quality: qualityFixture(),
    cameras: [{ cameraId: "fake-1", quality: qualityFixture() }],
    ...overrides,
  });
}

export function statsDayFixture(day: string, overrides: Partial<StatsDay> = {}): StatsDay {
  return statsDaySchema.parse({
    day,
    ...dogDayFixture(),
    barkCount: 25,
    personMs: 0,
    otherAnimalMs: 0,
    dogPersonMs: 0,
    togetherMs: 0,
    hourly: {
      visibleMs: at(9, 2 * HOUR),
      activeMs: at(9, 40 * MIN),
      restingMs: at(9, 80 * MIN),
      barkMs: at(21, 6 * MIN),
      barkEpisodes: at(21, 4),
    },
    quality: qualityFixture(),
    ...overrides,
  });
}

/** A series of `n` buckets of `step` seconds from `fromS`. */
export function seriesFixture(
  fromS: number,
  step: 60 | 300 | 900 | 3600,
  columns: Partial<Record<keyof StatsSeries["series"], number[]>>,
  n = columns.activeMs?.length ?? 3,
): StatsSeries {
  const col = (name: keyof StatsSeries["series"]) =>
    columns[name] ?? Array.from({ length: n }, () => 0);
  return statsSeriesSchema.parse({
    t: Array.from({ length: n }, (_, i) => fromS + i * step),
    series: {
      visibleMs: col("visibleMs"),
      activeMs: col("activeMs"),
      restingMs: col("restingMs"),
      barkMs: col("barkMs"),
      analysedMs: col("analysedMs"),
      onlineMs: col("onlineMs"),
    },
    step,
  });
}

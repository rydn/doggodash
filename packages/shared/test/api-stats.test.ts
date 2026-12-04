// Statistics contracts (phase 5): the rules beyond the round-trip fixtures.
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  apiPath,
  apiRoutes,
  autoSeriesStep,
  cameraKeySchema,
  dayOrdinal,
  defaultAnalyticsSettings,
  defaultStatsSettings,
  dogKeySchema,
  flagSchema,
  HEAT_COLS,
  HEAT_ROWS,
  mergeStatsSettings,
  qualitySchema,
  STATS_DOG_KEYS,
  STATS_MAX_DAYS,
  STATS_PLACES_MAX_DAYS,
  STATS_REBUILD_MAX_DAYS,
  STATS_SERIES_MAX_SPAN_MS,
  settingsPatchSchema,
  settingsSchema,
  statsBarkCalendarQuerySchema,
  statsBaselinesQuerySchema,
  statsDaysQuerySchema,
  statsHeatQuerySchema,
  statsHeatSchema,
  statsOverviewQuerySchema,
  statsRebuildRequestSchema,
  statsRoutes,
  statsSeriesQuerySchema,
  statsSeriesSchema,
  statsSettingsPatchSchema,
  statsSettingsSchema,
  statsZonesQuerySchema,
} from "../src/api/index.js";
import { flag7, heat, quality, series, statsSettings, T0 } from "./api-stats-fixtures.js";

const DAY = 24 * 3_600_000;
const ok = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

/** The day `n` days after 2025-01-01. */
function dayAfter(n: number): string {
  return new Date(Date.UTC(2025, 0, 1) + n * DAY).toISOString().slice(0, 10);
}

describe("dog and camera keys", () => {
  it("mirror the rollup sentinels", () => {
    expect(STATS_DOG_KEYS).toEqual({
      household: 0,
      unknown: -1,
      hidden: -2,
      other: -3,
      person: -4,
    });
  });

  it("accept dog ids and the sentinels only", () => {
    for (const key of [0, -1, -2, -3, -4, 1, 9999])
      expect(ok(dogKeySchema, key), String(key)).toBe(true);
    for (const key of [-5, 1.5, "1", Number.NaN])
      expect(ok(dogKeySchema, key), String(key)).toBe(false);
    // Queries carry them as text.
    const q = statsDaysQuerySchema.parse({ from: "2025-11-24", to: "2025-11-24", dogKey: "-3" });
    expect(q.dogKey).toBe(-3);
    expect(ok(statsDaysQuerySchema, { from: "2025-11-24", to: "2025-11-24", dogKey: "-5" })).toBe(
      false,
    );
    expect(ok(statsDaysQuerySchema, { from: "2025-11-24", to: "2025-11-24", dogKey: "x" })).toBe(
      false,
    );
  });

  it("camera keys are a camera id or *", () => {
    expect(ok(cameraKeySchema, "*")).toBe(true);
    expect(ok(cameraKeySchema, "garden-1")).toBe(true);
    for (const bad of ["**", "Garden", "", "*a"]) expect(ok(cameraKeySchema, bad), bad).toBe(false);
  });
});

describe("day ranges", () => {
  it("dayOrdinal counts days and rejects impossible dates", () => {
    expect(dayOrdinal("1970-01-01")).toBe(0);
    expect(dayOrdinal("2024-02-29")).toBe(19_782);
    expect(dayOrdinal("2024-03-01")).toBe(19_783);
    expect(dayOrdinal("2025-03-01")).toBe(20_148);
    for (const bad of ["2025-02-29", "2025-02-30", "2025-13-01", "2025-00-10", "2025-1-1", "x"]) {
      expect(dayOrdinal(bad), bad).toBeNull();
    }
  });

  it.each([
    ["days", statsDaysQuerySchema, STATS_MAX_DAYS],
    ["barks calendar", statsBarkCalendarQuerySchema, STATS_MAX_DAYS],
    ["heat", statsHeatQuerySchema, STATS_PLACES_MAX_DAYS],
    ["zones", statsZonesQuerySchema, STATS_PLACES_MAX_DAYS],
    ["rebuild", statsRebuildRequestSchema, STATS_REBUILD_MAX_DAYS],
  ] as const)("%s covers at most its days, inclusive", (_name, schema, maxDays) => {
    const extra = schema === statsHeatQuerySchema ? { camera: "garden-1", preset: "0" } : {};
    const range = (from: string, to: string) => ok(schema, { ...extra, from, to });
    expect(range(dayAfter(0), dayAfter(0))).toBe(true);
    expect(range(dayAfter(0), dayAfter(maxDays - 1))).toBe(true);
    expect(range(dayAfter(0), dayAfter(maxDays))).toBe(false);
    expect(range(dayAfter(1), dayAfter(0))).toBe(false);
    expect(range("2025-02-30", "2025-03-01")).toBe(false);
    expect(range("2025-02-01", "2025-02-31")).toBe(false);
    const r = schema.safeParse({ ...extra, from: dayAfter(0), to: dayAfter(maxDays) });
    expect(r.error?.issues[0]?.message).toBe(`range must be at most ${maxDays} days`);
  });

  it("single-day queries reject impossible days and default the dog key", () => {
    expect(ok(statsOverviewQuerySchema, { day: "2025-02-29" })).toBe(false);
    expect(ok(statsBaselinesQuerySchema, { day: "2025-13-01" })).toBe(false);
    expect(statsBaselinesQuerySchema.parse({ day: "2024-02-29" })).toEqual({
      day: "2024-02-29",
      dogKey: STATS_DOG_KEYS.household,
    });
  });

  it("the rebuild body rejects unknown keys", () => {
    expect(ok(statsRebuildRequestSchema, { from: "2025-11-24", to: "2025-11-24", all: true })).toBe(
      false,
    );
  });
});

describe("minute series", () => {
  it("bounds the span and the step", () => {
    const q = (extra: Record<string, unknown>) => ok(statsSeriesQuerySchema, extra);
    expect(q({ from: T0, to: T0 + STATS_SERIES_MAX_SPAN_MS })).toBe(true);
    expect(q({ from: T0, to: T0 + STATS_SERIES_MAX_SPAN_MS + 1 })).toBe(false);
    expect(q({ from: T0, to: T0 })).toBe(false);
    expect(q({ from: T0, to: T0 + DAY, step: "120" })).toBe(false);
    expect(q({ from: T0, to: T0 + DAY, step: "3600" })).toBe(true);
  });

  it("picks the automatic step by span", () => {
    expect(autoSeriesStep(T0, T0 + 2 * DAY)).toBe(60);
    expect(autoSeriesStep(T0, T0 + 2 * DAY + 1)).toBe(300);
    expect(autoSeriesStep(T0, T0 + 8 * DAY)).toBe(300);
    expect(autoSeriesStep(T0, T0 + 8 * DAY + 1)).toBe(3600);
  });

  it("requires every column as long as t", () => {
    const short = { ...series, series: { ...series.series, barkMs: [0, 1] } };
    expect(ok(statsSeriesSchema, short)).toBe(false);
    expect(ok(statsSeriesSchema, { ...series, step: 120 })).toBe(false);
  });
});

describe("heatmap", () => {
  it("is a 64 x 36 grid whose maxCell is its largest cell", () => {
    expect(HEAT_COLS * HEAT_ROWS).toBe(2304);
    expect(ok(statsHeatSchema, { ...heat, cells: heat.cells.slice(1) })).toBe(false);
    expect(ok(statsHeatSchema, { ...heat, maxCell: 541 })).toBe(false);
    expect(ok(statsHeatSchema, { ...heat, cols: 32 })).toBe(false);
    expect(ok(statsHeatSchema, { ...heat, cells: heat.cells.map((c) => c + 0.5) })).toBe(false);
  });

  it("needs a camera and a preset; preset 0 is the unsaved pose", () => {
    const base = { from: "2025-11-24", to: "2025-11-24" };
    expect(ok(statsHeatQuerySchema, { ...base, camera: "garden-1" })).toBe(false);
    expect(ok(statsHeatQuerySchema, { ...base, preset: "0" })).toBe(false);
    expect(ok(statsHeatQuerySchema, { ...base, camera: "*", preset: "0" })).toBe(false);
    expect(ok(statsHeatQuerySchema, { ...base, camera: "garden-1", preset: "-1" })).toBe(false);
    expect(
      ok(statsHeatQuerySchema, { ...base, camera: "garden-1", preset: "0", period: "dusk" }),
    ).toBe(false);
  });
});

describe("quality and flags", () => {
  it("bounds shares to [0, 1]", () => {
    expect(ok(qualitySchema, { ...quality, uptime: 1.01 })).toBe(false);
    expect(ok(qualitySchema, { ...quality, identified: -0.1 })).toBe(false);
    expect(ok(qualitySchema, { ...quality, grade: "great" })).toBe(false);
  });

  it("flags have a 7- or 28-day window", () => {
    expect(ok(flagSchema, { ...flag7, window: 14 })).toBe(false);
    expect(ok(flagSchema, { ...flag7, state: "anomalous" })).toBe(false);
    expect(ok(flagSchema, { ...flag7, z: -12.5 })).toBe(true);
  });
});

describe("stats settings", () => {
  it("defaults are the design's values, fresh each call", () => {
    const a = defaultStatsSettings();
    expect(a).toEqual(statsSettings);
    expect(statsSettingsSchema.parse(a)).toEqual(a);
    a.alerts.unknownAnimalKinds.push("bird");
    a.night.startHour = 0;
    expect(defaultStatsSettings()).toEqual(statsSettings);
  });

  it("bounds every value", () => {
    const bad = (patch: unknown) => expect(ok(statsSettingsPatchSchema, patch)).toBe(false);
    bad({});
    bad({ night: { startHour: 24 } });
    bad({ night: { startHour: 1.5 } });
    bad({ anomaly: { k: 1.9 } });
    bad({ anomaly: { minRatio: 11 } });
    bad({ anomaly: { minCoverage: 1.1 } });
    bad({ anomaly: { minDays7: 8 } });
    bad({ anomaly: { minDays28: 6 } });
    bad({ alerts: { longBarkMinS: 29 } });
    bad({ alerts: { unknownAnimalKinds: ["cat", "cat"] } });
    bad({ alerts: { unknownAnimalKinds: ["horse"] } });
    bad({ alerts: { unknownAnimalMinS: 0 } });
    bad({ alerts: { maxPerHour: 61 } });
    bad({ alerts: { quietHours: { startHour: 22, endHour: 22 } } });
    bad({ alerts: { quietHours: { startHour: 22 } } });
    bad({ alerts: { everything: true } });
    bad({ timezone: "UTC" });
    const full = (s: unknown) => expect(ok(statsSettingsSchema, s)).toBe(false);
    full({ ...statsSettings, night: { startHour: 7, endHour: 7 } });
    // Through the settings patch, unknown keys are rejected too.
    expect(ok(settingsPatchSchema, { stats: { night: { start: 20 } } })).toBe(false);
    expect(ok(settingsPatchSchema, { notify: { anomalies: "yes" } })).toBe(false);
  });

  it("merges a patch group by group, key by key, without touching the current value", () => {
    const current = defaultStatsSettings();
    const next = mergeStatsSettings(
      current,
      statsSettingsPatchSchema.parse({
        night: { startHour: 21 },
        alerts: { quietHours: { startHour: 23, endHour: 6 }, maxPerHour: 2 },
      }),
    );
    expect(next).toEqual({
      ...statsSettings,
      night: { startHour: 21, endHour: 7 },
      alerts: { ...statsSettings.alerts, quietHours: { startHour: 23, endHour: 6 }, maxPerHour: 2 },
    });
    expect(current).toEqual(statsSettings);
    next.alerts.unknownAnimalKinds.push("bird");
    expect(current.alerts.unknownAnimalKinds).toEqual(["not_ours", "cat"]);
    // quietHours goes back to null.
    expect(mergeStatsSettings(next, { alerts: { quietHours: null } }).alerts.quietHours).toBeNull();
    // A merge can produce an invalid value; the caller validates it.
    const same = mergeStatsSettings(current, { night: { startHour: 7 } });
    expect(ok(statsSettingsSchema, same)).toBe(false);
  });

  it("settings stored before phase 5 parse with the stats defaults and alert toggles on", () => {
    const parsed = settingsSchema.parse({
      retentionDays: 14,
      minFreeGib: 100,
      minFreePercent: 10,
      notify: { cameraOffline: true, diskLow: true, recorderDegraded: true },
      analytics: defaultAnalyticsSettings(),
    });
    expect(parsed.stats).toEqual(statsSettings);
    expect(parsed.notify).toMatchObject({ anomalies: true, longBark: true, unknownAnimal: true });
  });
});

describe("stats routes", () => {
  it("are all under /api/stats and need a session", () => {
    expect(apiRoutes.stats).toBe(statsRoutes);
    for (const [name, route] of Object.entries(statsRoutes)) {
      expect(route.path, name).toMatch(/^\/api\/stats\//);
      expect("public" in route, name).toBe(false);
    }
    expect(Object.keys(statsRoutes)).toEqual([
      "overview",
      "days",
      "barkCalendar",
      "series",
      "heat",
      "heatSnapshot",
      "zones",
      "baselines",
      "status",
      "rebuild",
    ]);
  });

  it("only rebuild writes; it answers 202", () => {
    const writes = Object.entries(statsRoutes).filter(([, r]) => r.method !== "GET");
    expect(writes.map(([name]) => name)).toEqual(["rebuild"]);
    expect(statsRoutes.rebuild.status).toBe(202);
    expect(statsRoutes.heatSnapshot.contentType).toBe("image/jpeg");
  });

  it("builds query strings the schemas parse back", () => {
    const path = apiPath(
      statsRoutes.days.path,
      {},
      { from: "2025-11-01", to: "2025-11-30", dogKey: -2 },
    );
    expect(path).toBe("/api/stats/days?from=2025-11-01&to=2025-11-30&dogKey=-2");
    const query = Object.fromEntries(new URLSearchParams(path.split("?")[1]));
    expect(statsDaysQuerySchema.parse(query)).toEqual({
      from: "2025-11-01",
      to: "2025-11-30",
      dogKey: -2,
      camera: "*",
    });
  });
});

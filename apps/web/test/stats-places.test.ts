// Places tab math (pages/stats/places-math.ts): heat grid over the snapshot, preset picking,
// zone rows and transitions, together time and pairs, and every link parsed back by the
// target route.
import {
  HEAT_COLS,
  HEAT_ROWS,
  STATS_DOG_KEYS,
  type StatsHeat,
  type StatsZones,
  statsHeatSchema,
  statsZonesSchema,
} from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import { parseEventsSearch } from "../src/pages/events/filters.js";
import { type StatsLink, statsLinkHref } from "../src/pages/stats/links.js";
import {
  heatCells,
  heatDogKey,
  heatNotice,
  heatOption,
  heatPointLink,
  heatSnapshotUrl,
  pairRows,
  pickPreset,
  presetOptions,
  togetherLink,
  togetherOption,
  togetherPointLink,
  togetherPoints,
  togetherTotals,
  transitionLink,
  transitionMatrix,
  transitionsOption,
  zoneRows,
} from "../src/pages/stats/places-math.js";
import { DOG_A, DOG_B } from "./crop-fixtures.js";
import { statsDayFixture } from "./stats-fixtures.js";

const MIN = 60_000;
const COLORS = { low: "#2266aa", high: "#cc2222" };
const FROM = "2026-11-01";
const TO = "2026-11-24";

function heatFixture(overrides: Partial<StatsHeat> = {}): StatsHeat {
  const cells = Array.from({ length: HEAT_COLS * HEAT_ROWS }, () => 0);
  cells[0] = 30; // top left
  cells[HEAT_COLS * 35 + 63] = 120; // bottom right
  cells[HEAT_COLS * 10 + 5] = 60;
  return statsHeatSchema.parse({
    cols: HEAT_COLS,
    rows: HEAT_ROWS,
    cells,
    maxCell: 120,
    samples: 210,
    days: 3,
    presets: [
      { presetKey: 0, name: null, days: 1 },
      { presetKey: 4, name: "Porch", days: 3 },
    ],
    ...overrides,
  });
}

function zonesFixture(): StatsZones {
  return statsZonesSchema.parse({
    zones: [
      {
        zoneId: 1,
        name: "Sofa",
        cameraId: "fake-1",
        deleted: false,
        dwellMs: 40 * MIN,
        visits: 4,
        meanDwellMs: 10 * MIN,
      },
      {
        zoneId: 2,
        name: "Door",
        cameraId: "fake-1",
        deleted: true,
        dwellMs: 5 * MIN,
        visits: 5,
        meanDwellMs: MIN,
      },
      {
        zoneId: 3,
        name: "Bed",
        cameraId: "fake-2",
        deleted: false,
        dwellMs: 90 * MIN,
        visits: 2,
        meanDwellMs: 45 * MIN,
      },
    ],
    transitions: [
      { fromZoneId: 1, toZoneId: 2, count: 3 },
      { fromZoneId: 2, toZoneId: 1, count: 2 },
      { fromZoneId: 1, toZoneId: 3, count: 1 },
      { fromZoneId: 1, toZoneId: 99, count: 7 },
    ],
  });
}

/** The link survives its target route's own search parser unchanged. */
function roundTrips(link: StatsLink): boolean {
  if (link.kind !== "events") return Number.isSafeInteger(link.t) && link.t > 0;
  const parsed: Record<string, unknown> = { ...parseEventsSearch({ ...link.search }) };
  const sent: Record<string, unknown> = { ...link.search };
  const keys = new Set([...Object.keys(parsed), ...Object.keys(sent)]);
  return [...keys].every((k) => parsed[k] === sent[k]);
}

function tooltipText(option: { tooltip?: unknown }, params: unknown): string {
  const tooltip = option.tooltip as { formatter: (p: unknown, t: string) => HTMLElement | string };
  const out = tooltip.formatter(params, "t");
  return typeof out === "string" ? out : (out.textContent ?? "");
}

describe("heat grid", () => {
  const heat = heatFixture();

  it("keeps the non-empty cells at their column and row (row 0 at the top)", () => {
    expect(heatCells(heat).map((c) => c.value)).toEqual([
      [0, 0, 30],
      [5, 10, 60],
      [63, 35, 120],
    ]);
  });

  it("fills the box edge to edge so it lines up with the snapshot", () => {
    const option = heatOption(heat, COLORS, true, heat.days);
    expect(option.grid).toMatchObject({ left: 0, right: 0, top: 0, bottom: 0 });
    const y = option.yAxis as { inverse: boolean; data: number[]; show: boolean };
    const x = option.xAxis as { data: number[]; show: boolean };
    expect([x.data.length, y.data.length, y.inverse, x.show, y.show]).toEqual([
      HEAT_COLS,
      HEAT_ROWS,
      true,
      false,
      false,
    ]);
    expect((option.visualMap as { max: number }).max).toBe(120);
    const series = (option.series as { itemStyle: { opacity: number } }[])[0];
    expect(series?.itemStyle.opacity).toBeLessThan(1);
    const plain = (
      heatOption(heat, COLORS, false, 3).series as { itemStyle: { opacity: number } }[]
    )[0];
    expect(plain?.itemStyle.opacity).toBe(1);
  });

  it("explains a cell in a CSP-safe tooltip", () => {
    const option = heatOption(heat, COLORS, true, heat.days);
    const cell = heatCells(heat)[1];
    const text = tooltipText(option, { data: cell });
    expect(text).toContain("Cell 6, 11");
    expect(text).toContain("1 min");
    expect(text).toContain("50%");
    expect(text).toContain("3 days");
  });

  it("asks the snapshot route for the camera and preset", () => {
    expect(heatSnapshotUrl("fake-1", 4)).toBe("/api/stats/heat/snapshot?camera=fake-1&preset=4");
  });

  it("overlays a notice without data", () => {
    expect(heatNotice(heat)).toBeNull();
    expect(heatNotice({ days: 0, samples: 0 })).toBe("No data for this period");
  });

  it("uses the all-dogs grid for unknown and held-out tracks", () => {
    expect(heatDogKey(1)).toEqual({ dogKey: 1, note: null });
    expect(heatDogKey(STATS_DOG_KEYS.other).dogKey).toBe(STATS_DOG_KEYS.other);
    expect(heatDogKey(STATS_DOG_KEYS.hidden).dogKey).toBe(STATS_DOG_KEYS.household);
    expect(heatDogKey(STATS_DOG_KEYS.unknown).note).toContain("showing all dogs");
  });
});

describe("presets", () => {
  const presets = heatFixture().presets;

  it("keeps the URL's preset, else the one with the most days", () => {
    expect(pickPreset(0, presets)).toBe(0);
    expect(pickPreset(undefined, presets)).toBe(4);
    expect(pickPreset(undefined, [])).toBe(0);
    expect(
      pickPreset(undefined, [
        { presetKey: 9, name: "B", days: 2 },
        { presetKey: 3, name: "A", days: 2 },
      ]),
    ).toBe(3);
  });

  it("labels presets and keeps the current one in the picker", () => {
    expect(presetOptions(presets, 4)).toEqual([
      { value: 0, label: "Unsaved pose (1 day)" },
      { value: 4, label: "Porch (3 days)" },
    ]);
    expect(presetOptions([], 7)).toEqual([{ value: 7, label: "Preset #7 (deleted) (0 days)" }]);
  });
});

describe("zones", () => {
  const zones = zonesFixture();

  it("lists zones most time first, marking deleted ones", () => {
    const rows = zoneRows(zones.zones, undefined, FROM, TO);
    expect(rows.map((r) => r.label)).toEqual(["Bed", "Sofa", "Door (deleted)"]);
    expect(zoneRows(zones.zones, "fake-1", FROM, TO).map((r) => r.zoneId)).toEqual([1, 2]);
  });

  it("links each zone to its own camera's tracks in that zone", () => {
    const bed = zoneRows(zones.zones, undefined, FROM, TO)[0];
    expect(statsLinkHref(bed?.link as StatsLink)).toBe(
      `/events?camera=fake-2&zone=3&from=${FROM}&to=${TO}`,
    );
  });

  it("builds the transitions matrix of known zones (from = y, to = x)", () => {
    const all = transitionMatrix(zones, undefined);
    expect(all.labels).toEqual(["Door (deleted)", "Sofa", "Bed"]);
    expect(all.cells.map((c) => c.value)).toEqual([
      [0, 1, 3],
      [1, 0, 2],
      [2, 1, 1],
    ]);
    const one = transitionMatrix(zones, "fake-1");
    expect(one.labels).toEqual(["Door (deleted)", "Sofa"]);
    expect(one.cells).toHaveLength(2);
    const cell = all.cells[2];
    if (!cell) throw new Error("fixture");
    expect(statsLinkHref(transitionLink(cell, FROM, TO))).toBe(
      `/events?camera=fake-2&zone=3&from=${FROM}&to=${TO}`,
    );
    const option = transitionsOption(all, COLORS);
    expect(tooltipText(option, { data: all.cells[0] })).toContain("Sofa → Door (deleted)");
  });
});

describe("together", () => {
  const days = [
    statsDayFixture("2026-11-22", {
      togetherMs: 10 * MIN,
      dogPersonMs: 5 * MIN,
      personMs: 30 * MIN,
    }),
    statsDayFixture("2026-11-24", { togetherMs: 20 * MIN, dogPersonMs: 0, personMs: 0 }),
  ];

  it("fills every day of the range and sums it", () => {
    const points = togetherPoints(days, "2026-11-22", "2026-11-24");
    expect(points.map((p) => p.togetherMs)).toEqual([10 * MIN, null, 20 * MIN]);
    expect(togetherTotals(points)).toEqual({
      togetherMs: 30 * MIN,
      dogPersonMs: 5 * MIN,
      personMs: 30 * MIN,
    });
  });

  it("draws together and dog-with-person bars whose items open the day", () => {
    const points = togetherPoints(days, "2026-11-22", "2026-11-24");
    const option = togetherOption(points, { togetherMs: "#111111", dogPersonMs: "#222222" });
    const series = option.series as {
      data: { value: number | null; day: string; metric: string }[];
    }[];
    expect(series.map((s) => s.data.map((d) => d.value))).toEqual([
      [10, null, 20],
      [5, null, 0],
    ]);
    const item = series[1]?.data[0];
    expect(statsLinkHref(togetherPointLink(item) as StatsLink)).toBe(
      "/events?class=person&from=2026-11-22&to=2026-11-22",
    );
    expect(statsLinkHref(togetherPointLink(series[0]?.data[2]) as StatsLink)).toBe(
      "/events?class=dog&from=2026-11-24&to=2026-11-24",
    );
    expect(togetherPointLink({ day: "2026-11-24", metric: "x" })).toBeNull();
    const text = tooltipText(option, [{ data: series[0]?.data[0] }, { data: series[1]?.data[0] }]);
    expect(text).toContain("Dogs together");
    expect(text).toContain("10 min");
  });

  it("names pairs from the dog list, most time first", () => {
    const rows = pairRows({ "1-2": 15 * MIN, "2-7": 20 * MIN, "1-3": 0 }, [DOG_A, DOG_B], TO);
    expect(rows.map((r) => [r.label, r.ms])).toEqual([
      ["Dog B + Dog #7", 20 * MIN],
      ["Dog A + Dog B", 15 * MIN],
    ]);
    expect(rows[1]?.colors).toEqual([DOG_A.color, DOG_B.color]);
    expect(statsLinkHref(rows[1]?.link as StatsLink)).toBe(`/events?dog=1&from=${TO}&to=${TO}`);
  });
});

describe("links", () => {
  it("round-trips every link through the events parser", () => {
    const zones = zonesFixture();
    const links: StatsLink[] = [
      heatPointLink("fake-1", FROM, TO),
      ...zoneRows(zones.zones, undefined, FROM, TO).map((r) => r.link),
      ...transitionMatrix(zones, undefined).cells.map((c) => transitionLink(c, FROM, TO)),
      togetherLink("togetherMs", TO),
      togetherLink("dogPersonMs", TO),
      ...pairRows({ "1-2": MIN }, [DOG_A, DOG_B], TO).map((r) => r.link),
    ];
    for (const link of links) expect(roundTrips(link), statsLinkHref(link)).toBe(true);
    expect(statsLinkHref(heatPointLink("fake-1", FROM, TO))).toBe(
      `/events?camera=fake-1&from=${FROM}&to=${TO}`,
    );
  });
});

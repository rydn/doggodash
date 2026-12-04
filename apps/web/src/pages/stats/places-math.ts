// Places tab: the heat grid (drawn over the preset's snapshot when the server has one), the
// preset picker, zone rows, the zone transitions matrix and the household's together time
// (design-8, design-4 4.2/4.4/4.5). Pure: no React, no chart runtime; Places.tsx renders the
// models, test/stats-places.test.ts checks them.
import {
  apiPath,
  apiRoutes,
  type Dog,
  type DogPairs,
  STATS_DOG_KEYS,
  type StatsDay,
  type StatsHeat,
  type StatsZones,
} from "@doggodash/shared/api";
import type { ChartOption } from "../../components/charts/echarts-setup.js";
import { cspTooltip, type TooltipPoint } from "../../components/charts/tooltip.js";
import { dogDaysLink, heatCellLink, type StatsLink, zoneLink } from "./links.js";
import { formatDuration } from "./overview-math.js";
import { addDays } from "./stats-search.js";

const MIN = 60_000;

// ---------------------------------------------------------------------------------------------
// heat grid

/** The preset's background still (404 when the server has none: draw the plain grid). */
export function heatSnapshotUrl(cameraId: string, preset: number): string {
  return apiPath(apiRoutes.stats.heatSnapshot.path, {}, { camera: cameraId, preset });
}

export interface HeatCell {
  value: [number, number, number];
  col: number;
  row: number;
  /** Summed sample-seconds of the cell. */
  seconds: number;
}

/** The cells with any time (row-major input; row 0 is the top of the frame). */
export function heatCells(heat: Pick<StatsHeat, "cols" | "rows" | "cells">): HeatCell[] {
  const out: HeatCell[] = [];
  for (let row = 0; row < heat.rows; row++) {
    for (let col = 0; col < heat.cols; col++) {
      const seconds = heat.cells[row * heat.cols + col] ?? 0;
      if (seconds > 0) out.push({ value: [col, row, seconds], col, row, seconds });
    }
  }
  return out;
}

/**
 * The heat grid's dog key for the tab's dog filter. The server keeps grids for all dogs (0),
 * each dog and other animals only: unknown and held-out tracks count in the all-dogs grid (a
 * hidden grid of its own would sit beside the guess the blind review hides), so those filters
 * show the all-dogs grid with a note.
 */
export function heatDogKey(dogKey: number): { dogKey: number; note: string | null } {
  if (dogKey === STATS_DOG_KEYS.unknown || dogKey === STATS_DOG_KEYS.hidden) {
    return {
      dogKey: STATS_DOG_KEYS.household,
      note: "Unknown and held-out tracks have no heat map of their own: showing all dogs.",
    };
  }
  return { dogKey, note: null };
}

/** The overlay text over a heat grid without data (null: it has some). */
export function heatNotice(heat: Pick<StatsHeat, "days" | "samples">): string | null {
  if (heat.days === 0 || heat.samples === 0) return "No data for this period";
  return null;
}

export interface HeatColors {
  low: string;
  high: string;
}

/**
 * The heat grid as an ECharts heatmap filling the whole box (no margins, hidden axes, row 0 at
 * the top) so it lines up with the snapshot underneath; over a picture the cells are
 * translucent. Empty cells are not drawn.
 */
export function heatOption(
  heat: StatsHeat,
  colors: HeatColors,
  overImage: boolean,
  days: number,
): ChartOption {
  const cells = heatCells(heat);
  return {
    animation: false,
    grid: { left: 0, right: 0, top: 0, bottom: 0, containLabel: false },
    xAxis: {
      type: "category",
      show: false,
      data: Array.from({ length: heat.cols }, (_, i) => i),
    },
    yAxis: {
      type: "category",
      show: false,
      inverse: true,
      data: Array.from({ length: heat.rows }, (_, i) => i),
    },
    visualMap: {
      type: "continuous",
      show: false,
      min: 0,
      max: Math.max(1, heat.maxCell),
      inRange: { color: [colors.low, colors.high] },
    },
    tooltip: cspTooltip<TooltipPoint>(
      (p) => {
        const cell = p.data as HeatCell | undefined;
        if (!cell || typeof cell.seconds !== "number") return null;
        return {
          title: `Cell ${cell.col + 1}, ${cell.row + 1}`,
          rows: [
            { label: "Time here", value: formatDuration(cell.seconds * 1000) },
            {
              label: "Share of the busiest cell",
              value: `${Math.round((cell.seconds / Math.max(1, heat.maxCell)) * 100)}%`,
            },
          ],
          footer: `Over ${days} day${days === 1 ? "" : "s"} with data. Click to open the camera's events`,
        };
      },
      { trigger: "item" },
    ),
    series: [
      {
        type: "heatmap",
        name: "Time",
        data: cells,
        itemStyle: { opacity: overImage ? 0.6 : 1 },
      },
    ],
  };
}

/** A heat cell's link: the camera's events of the range (the grid has no per-track data). */
export function heatPointLink(cameraId: string, from: string, to: string): StatsLink {
  return heatCellLink(cameraId, from, to);
}

// ---------------------------------------------------------------------------------------------
// presets

export type HeatPreset = StatsHeat["presets"][number];

/**
 * The preset to show: the URL's, else the one with the most days of data (0, the unsaved pose,
 * while nothing is known or on a tie).
 */
export function pickPreset(requested: number | undefined, presets: readonly HeatPreset[]): number {
  if (requested !== undefined) return requested;
  let best: HeatPreset | null = null;
  for (const p of presets) {
    if (
      best === null ||
      p.days > best.days ||
      (p.days === best.days && p.presetKey < best.presetKey)
    )
      best = p;
  }
  return best?.presetKey ?? 0;
}

export function presetLabel(p: HeatPreset): string {
  const name = p.name ?? (p.presetKey === 0 ? "Unsaved pose" : `Preset #${p.presetKey} (deleted)`);
  return `${name} (${p.days} day${p.days === 1 ? "" : "s"})`;
}

/** The picker's options: the presets with data, plus the current one when it has none. */
export function presetOptions(
  presets: readonly HeatPreset[],
  current: number,
): { value: number; label: string }[] {
  const list = [...presets];
  if (!list.some((p) => p.presetKey === current)) {
    list.push({ presetKey: current, name: null, days: 0 });
  }
  return list
    .sort((a, b) => a.presetKey - b.presetKey)
    .map((p) => ({ value: p.presetKey, label: presetLabel(p) }));
}

// ---------------------------------------------------------------------------------------------
// zones

type ZoneStat = StatsZones["zones"][number];

export interface ZoneRow {
  zoneId: number;
  label: string;
  cameraId: string;
  dwellMs: number;
  visits: number;
  meanDwellMs: number;
  deleted: boolean;
  link: StatsLink;
}

function zoneLabel(z: ZoneStat): string {
  return z.deleted ? `${z.name} (deleted)` : z.name;
}

/** Zone rows, most time first; with a camera chosen only its zones. */
export function zoneRows(
  zones: readonly ZoneStat[],
  cameraId: string | undefined,
  from: string,
  to: string,
): ZoneRow[] {
  return zones
    .filter((z) => cameraId === undefined || z.cameraId === cameraId)
    .sort((a, b) => b.dwellMs - a.dwellMs || a.zoneId - b.zoneId)
    .map((z) => ({
      zoneId: z.zoneId,
      label: zoneLabel(z),
      cameraId: z.cameraId,
      dwellMs: z.dwellMs,
      visits: z.visits,
      meanDwellMs: z.meanDwellMs,
      deleted: z.deleted,
      link: zoneLink(z.cameraId, z.zoneId, from, to),
    }));
}

export interface TransitionCell {
  value: [number, number, number];
  fromZoneId: number;
  toZoneId: number;
  cameraId: string;
  count: number;
}

/**
 * The transitions matrix: the zones that appear in any transition (of the chosen camera), x =
 * to, y = from; each cell carries the target zone for the click.
 */
export function transitionMatrix(
  zones: StatsZones,
  cameraId: string | undefined,
): { labels: string[]; cells: TransitionCell[] } {
  const byId = new Map(zones.zones.map((z) => [z.zoneId, z]));
  const kept = zones.transitions.filter((t) => {
    const a = byId.get(t.fromZoneId);
    const b = byId.get(t.toZoneId);
    if (!a || !b || t.count <= 0) return false;
    return cameraId === undefined || (a.cameraId === cameraId && b.cameraId === cameraId);
  });
  const ids = [...new Set(kept.flatMap((t) => [t.fromZoneId, t.toZoneId]))].sort((a, b) => {
    const za = byId.get(a) as ZoneStat;
    const zb = byId.get(b) as ZoneStat;
    return za.cameraId.localeCompare(zb.cameraId) || za.name.localeCompare(zb.name) || a - b;
  });
  const index = new Map(ids.map((id, i) => [id, i]));
  return {
    labels: ids.map((id) => zoneLabel(byId.get(id) as ZoneStat)),
    cells: kept.map((t) => ({
      value: [index.get(t.toZoneId) as number, index.get(t.fromZoneId) as number, t.count],
      fromZoneId: t.fromZoneId,
      toZoneId: t.toZoneId,
      cameraId: (byId.get(t.toZoneId) as ZoneStat).cameraId,
      count: t.count,
    })),
  };
}

/** A transitions cell opens the tracks that entered the target zone over the range. */
export function transitionLink(cell: TransitionCell, from: string, to: string): StatsLink {
  return zoneLink(cell.cameraId, cell.toZoneId, from, to);
}

/** The zone transitions as an ECharts heatmap (from on the left, to along the bottom). */
export function transitionsOption(
  matrix: { labels: string[]; cells: TransitionCell[] },
  colors: HeatColors,
): ChartOption {
  const max = Math.max(1, ...matrix.cells.map((c) => c.count));
  return {
    animation: false,
    grid: { left: 120, right: 12, top: 8, bottom: 64 },
    xAxis: {
      type: "category",
      data: matrix.labels,
      name: "to",
      nameLocation: "middle",
      nameGap: 48,
      axisLabel: { rotate: 30, width: 90, overflow: "truncate" },
    },
    yAxis: {
      type: "category",
      data: matrix.labels,
      inverse: true,
      name: "from",
      axisLabel: { width: 110, overflow: "truncate" },
    },
    visualMap: {
      type: "continuous",
      show: false,
      min: 0,
      max,
      inRange: { color: [colors.low, colors.high] },
    },
    tooltip: cspTooltip<TooltipPoint>(
      (p) => {
        const cell = p.data as TransitionCell | undefined;
        if (!cell || typeof cell.count !== "number") return null;
        const [x, y] = cell.value;
        return {
          title: `${matrix.labels[y] ?? ""} → ${matrix.labels[x] ?? ""}`,
          rows: [{ label: "Moves", value: String(cell.count) }],
          footer: "Click to open the tracks that entered the target zone",
        };
      },
      { trigger: "item" },
    ),
    series: [
      {
        type: "heatmap",
        name: "Moves",
        data: matrix.cells,
        label: { show: true },
      },
    ],
  };
}

/** Chart height (px) of the transitions matrix. */
export function transitionsHeight(zones: number): number {
  return Math.max(160, zones * 28 + 80);
}

// ---------------------------------------------------------------------------------------------
// together time (household rows) and pairs

export type TogetherMetric = "togetherMs" | "dogPersonMs";

export const TOGETHER_LABELS: Readonly<Record<TogetherMetric, string>> = {
  togetherMs: "Dogs together",
  dogPersonMs: "Dog with a person",
};

export interface TogetherPoint {
  day: string;
  togetherMs: number | null;
  dogPersonMs: number | null;
  personMs: number | null;
}

/** Every day of the range with the household's together times (null without a rollup row). */
export function togetherPoints(
  days: readonly StatsDay[],
  from: string,
  to: string,
): TogetherPoint[] {
  const byDay = new Map(days.map((d) => [d.day, d]));
  const out: TogetherPoint[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const row = byDay.get(day);
    out.push({
      day,
      togetherMs: row ? row.togetherMs : null,
      dogPersonMs: row ? row.dogPersonMs : null,
      personMs: row ? row.personMs : null,
    });
  }
  return out;
}

/** Range totals of the together points. */
export function togetherTotals(
  points: readonly TogetherPoint[],
): Record<"togetherMs" | "dogPersonMs" | "personMs", number> {
  const sum = (k: "togetherMs" | "dogPersonMs" | "personMs") =>
    points.reduce((s, p) => s + (p[k] ?? 0), 0);
  return {
    togetherMs: sum("togetherMs"),
    dogPersonMs: sum("dogPersonMs"),
    personMs: sum("personMs"),
  };
}

/**
 * Where a together bar opens: dogs together -> every dog track of the day; dog with a person
 * -> the people of that day (the co-occurrence is per camera, the events page has no "both").
 */
export function togetherLink(metric: TogetherMetric, day: string): StatsLink {
  return metric === "togetherMs"
    ? dogDaysLink(STATS_DOG_KEYS.household, day)
    : dogDaysLink(STATS_DOG_KEYS.person, day);
}

export interface TogetherItem {
  value: number | null;
  day: string;
  metric: TogetherMetric;
}

/** The daily together / dog-with-person bars (minutes); items carry day and metric. */
export function togetherOption(
  points: readonly TogetherPoint[],
  colors: Record<TogetherMetric, string>,
): ChartOption {
  const metrics: TogetherMetric[] = ["togetherMs", "dogPersonMs"];
  return {
    animation: false,
    grid: { left: 40, right: 12, top: 28, bottom: 24 },
    legend: { top: 0 },
    xAxis: { type: "category", data: points.map((p) => p.day.slice(5)) },
    yAxis: { type: "value", min: 0, name: "min" },
    tooltip: cspTooltip<TooltipPoint[]>(
      (params) => {
        const list = Array.isArray(params) ? params : [params];
        const first = list[0]?.data as TogetherItem | undefined;
        if (!first) return null;
        return {
          title: first.day,
          rows: list.map((p) => {
            const item = p.data as TogetherItem;
            return {
              label: TOGETHER_LABELS[item.metric],
              value: item.value === null ? "no data" : formatDuration(item.value * MIN),
              color: colors[item.metric],
            };
          }),
          footer: "Click a bar to open the events of that day",
        };
      },
      { trigger: "axis" },
    ),
    series: metrics.map((metric) => ({
      type: "bar",
      name: TOGETHER_LABELS[metric],
      itemStyle: { color: colors[metric] },
      data: points.map((p) => {
        const ms = p[metric];
        return { value: ms === null ? null : ms / MIN, day: p.day, metric };
      }),
    })),
  };
}

/** The link of a clicked together bar (null for anything else). */
export function togetherPointLink(data: unknown): StatsLink | null {
  if (!data || typeof data !== "object") return null;
  const item = data as Partial<TogetherItem>;
  if (typeof item.day !== "string") return null;
  if (item.metric !== "togetherMs" && item.metric !== "dogPersonMs") return null;
  return togetherLink(item.metric, item.day);
}

export interface PairRow {
  key: string;
  label: string;
  ms: number;
  colors: (string | null)[];
  link: StatsLink;
}

/**
 * The household's dog pairs of one day ("<a>-<b>" -> ms), most time first, named from
 * GET /api/dogs. A pair opens the first dog's events of that day.
 */
export function pairRows(pairs: DogPairs, dogs: readonly Dog[], day: string): PairRow[] {
  const byId = new Map(dogs.map((d) => [d.id, d]));
  const rows: PairRow[] = [];
  for (const [key, ms] of Object.entries(pairs)) {
    const m = /^(\d+)-(\d+)$/.exec(key);
    if (!m || ms <= 0) continue;
    const ids = [Number(m[1]), Number(m[2])].sort((x, y) => x - y) as [number, number];
    const names = ids.map((id) => byId.get(id)?.name ?? `Dog #${id}`);
    rows.push({
      key,
      label: names.join(" + "),
      ms,
      colors: ids.map((id) => byId.get(id)?.color ?? null),
      link: dogDaysLink(ids[0], day),
    });
  }
  return rows.sort((a, b) => b.ms - a.ms || a.key.localeCompare(b.key));
}

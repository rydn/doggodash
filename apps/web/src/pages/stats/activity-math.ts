// Activity tab: uPlot columns of the minute series (visible / resting / active stacked, the
// analysed coverage as a shaded band, the usual level as a dashed line) and the ECharts polar
// "active by hour" option. Pure: no React, no chart runtime.
import { STATS_SERIES_MAX_SPAN_MS, type StatsDay, type StatsSeries } from "@doggodash/shared/api";
import type uPlot from "uplot";
import type { ChartOption } from "../../components/charts/echarts-setup.js";
import { cspTooltip, type TooltipPoint } from "../../components/charts/tooltip.js";
import type { UPlotOptions } from "../../components/charts/UPlotChart.js";
import { formatDuration } from "./overview-math.js";
import { addDays } from "./stats-search.js";
import { dayStartMs, localHourIn, zonedDate } from "./stats-time.js";

/** The minute series accepts at most 31 days. */
export const ACTIVITY_MAX_DAYS = 31;
/** History days before the range for the usual level. */
export const BASELINE_DAYS = 28;
/** A history day counts for the usual level when its analysed coverage reaches this share. */
export const BASELINE_MIN_COVERAGE = 0.8;

const MIN = 60_000;

/**
 * [from, to) in ms of the local days `from`..`to` in the stats zone `tz`, capped to the series'
 * longest span.
 */
export function rangeMs(from: string, to: string, tz: string): { fromMs: number; toMs: number } {
  const fromMs = dayStartMs(from, tz);
  const toMs = dayStartMs(addDays(to, 1), tz);
  return { fromMs, toMs: Math.min(toMs, fromMs + STATS_SERIES_MAX_SPAN_MS) };
}

/** The /days request of the tab: the range plus BASELINE_DAYS days of history before it. */
export function daysWindow(from: string, to: string): { from: string; to: string } {
  return { from: addDays(from, -BASELINE_DAYS), to };
}

/** Splits day rows into the history (before `from`) and the range itself. */
export function splitDays(
  days: readonly StatsDay[],
  from: string,
): { history: StatsDay[]; range: StatsDay[] } {
  return {
    history: days.filter((d) => d.day < from),
    range: days.filter((d) => d.day >= from),
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * The usual active ms of each local hour: the median of that hour over the history days with
 * enough coverage (null for every hour without any such day).
 */
export function usualByHour(history: readonly StatsDay[]): (number | null)[] {
  const valid = history.filter(
    (d) => d.quality.analysed !== null && d.quality.analysed >= BASELINE_MIN_COVERAGE,
  );
  return Array.from({ length: 24 }, (_, h) => median(valid.map((d) => d.hourly.activeMs[h] ?? 0)));
}

/** Column order of activityData (after t). */
export const ACTIVITY_SERIES = ["visible", "restingActive", "active", "usual", "coverage"] as const;

/**
 * uPlot columns: t (s), then minutes per bucket stacked so each area shows on top of the next
 * (visible >= resting + active >= active), the usual active level for the bucket's local hour
 * in the stats zone `tz` (the hour the day rows' hourly arrays use), and the analysed share of
 * the expected camera time (0..1).
 */
export function activityData(
  series: StatsSeries,
  usual: readonly (number | null)[],
  cameraCount: number,
  tz: string,
): uPlot.AlignedData {
  const stepMs = series.step * 1000;
  const expected = stepMs * Math.max(1, cameraCount);
  const n = series.t.length;
  const visible: number[] = [];
  const restingActive: number[] = [];
  const active: number[] = [];
  const usualCol: (number | null)[] = [];
  const coverage: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = series.series.activeMs[i] ?? 0;
    const r = series.series.restingMs[i] ?? 0;
    const v = series.series.visibleMs[i] ?? 0;
    active.push(a / MIN);
    restingActive.push((a + r) / MIN);
    visible.push(Math.max(v, a + r) / MIN);
    const hour = localHourIn((series.t[i] ?? 0) * 1000, tz);
    const u = usual[hour] ?? null;
    usualCol.push(u === null ? null : (u * (stepMs / 3_600_000)) / MIN);
    coverage.push(Math.min(1, (series.series.analysedMs[i] ?? 0) / expected));
  }
  return [series.t, visible, restingActive, active, usualCol, coverage];
}

export interface ActivityColors {
  visible: string;
  resting: string;
  active: string;
  usual: string;
  coverage: string;
}

/** Translucent fill of a hex or named colour (CSS color-mix is not available to canvas). */
export function withAlpha(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!hex) return color;
  const n = Number.parseInt(hex[1] as string, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function minutesValue(_u: uPlot, v: number | null): string {
  return v === null ? "–" : formatDuration(v * MIN);
}

/** The uPlot options of the activity chart; the time axis and legend read in the stats zone. */
export function activityPlotOptions(colors: ActivityColors, tz: string): UPlotOptions {
  return {
    tzDate: (ts) => zonedDate(ts * 1000, tz),
    scales: { x: { time: true }, min: { auto: true }, cov: { range: [0, 1] } },
    series: [
      {},
      {
        label: "Visible",
        scale: "min",
        stroke: colors.visible,
        fill: withAlpha(colors.visible, 0.25),
        width: 1,
        value: minutesValue,
      },
      {
        label: "Resting",
        scale: "min",
        stroke: colors.resting,
        fill: withAlpha(colors.resting, 0.45),
        width: 1,
        // The column holds resting + active (stacked); the legend shows resting alone.
        value: (u, v, _si, idx) =>
          v === null || idx === null ? "–" : formatDuration(unstackedAt(u.data, idx).restingMs),
      },
      {
        label: "Active",
        scale: "min",
        stroke: colors.active,
        fill: withAlpha(colors.active, 0.6),
        width: 1,
        value: minutesValue,
      },
      {
        label: "Usual active",
        scale: "min",
        stroke: colors.usual,
        dash: [6, 4],
        width: 1.5,
        value: minutesValue,
      },
      {
        label: "Analysed",
        scale: "cov",
        stroke: "transparent",
        fill: withAlpha(colors.coverage, 0.12),
        width: 0,
        value: (_u, v) => (v === null ? "–" : `${Math.round(v * 100)}%`),
      },
    ],
    axes: [
      {},
      { scale: "min", label: "minutes per bucket", size: 50 },
      {
        scale: "cov",
        side: 1,
        grid: { show: false },
        values: (_u, splits) => splits.map((s) => `${Math.round(s * 100)}%`),
        size: 44,
      },
    ],
  };
}

/** The resting and visible columns hold stacked sums; the legend shows them unstacked. */
export function unstackedAt(
  data: uPlot.AlignedData,
  idx: number,
): { visibleMs: number; restingMs: number; activeMs: number } {
  const col = (i: number) => (data[i]?.[idx] as number | null | undefined) ?? 0;
  const active = col(3);
  const restingActive = col(2);
  return {
    activeMs: active * MIN,
    restingMs: (restingActive - active) * MIN,
    visibleMs: col(1) * MIN,
  };
}

/** The bucket start (s) of a click at x (s): the cursor's index when known, else floored. */
export function bucketAt(
  t: readonly number[],
  x: number,
  idx: number | null,
  stepS: number,
): number {
  if (idx !== null && t[idx] !== undefined) return t[idx] as number;
  return Math.floor(x / stepS) * stepS;
}

/** Active ms per local hour summed over the range's days. */
export function activeByHour(days: readonly StatsDay[]): number[] {
  const totals = Array.from({ length: 24 }, () => 0);
  for (const d of days) {
    for (let h = 0; h < 24; h++) totals[h] = (totals[h] ?? 0) + (d.hourly.activeMs[h] ?? 0);
  }
  return totals;
}

const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"));

/** The polar bar of active time by local hour (clock face, midnight at the top). */
export function hourPolarOption(totals: readonly number[], color: string): ChartOption {
  return {
    animation: false,
    polar: { radius: ["12%", "80%"] },
    angleAxis: { type: "category", data: HOUR_LABELS, startAngle: 90, clockwise: true },
    radiusAxis: { type: "value", axisLabel: { show: false }, splitNumber: 3 },
    tooltip: cspTooltip<TooltipPoint>(
      (p) => {
        const hour = typeof p.dataIndex === "number" ? p.dataIndex : null;
        if (hour === null) return null;
        return {
          title: `${HOUR_LABELS[hour]}:00 – ${HOUR_LABELS[(hour + 1) % 24]}:00`,
          rows: [{ label: "Active", value: formatDuration(totals[hour] ?? 0), color }],
          footer: "Click to open the events of the range",
        };
      },
      { trigger: "item" },
    ),
    series: [
      {
        type: "bar",
        coordinateSystem: "polar",
        name: "Active",
        data: totals.map((ms, hour) => ({ value: ms / MIN, hour })),
        itemStyle: { color },
      },
    ],
  };
}

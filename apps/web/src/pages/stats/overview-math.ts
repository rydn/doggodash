// Overview tab: card models and the 28-day sparkline option. Pure (no React, no ECharts
// runtime): Overview.tsx renders the models, tests check them.
import {
  type Bout,
  type Dog,
  type DogDay,
  type MetricFlags,
  STATS_DOG_KEYS,
  type StatsDay,
  type StatsMetric,
  type StatsOverview,
} from "@doggodash/shared/api";
import type { ChartOption } from "../../components/charts/echarts-setup.js";
import { cspTooltip, type TooltipPoint } from "../../components/charts/tooltip.js";
import { barkDayLink, boutLink, dogDaysLink, type StatsLink } from "./links.js";
import type { QualityBasis } from "./QualityChip.js";
import { addDays } from "./stats-search.js";

/** Days in the sparkline, ending on the overview day. */
export const SPARK_DAYS = 28;

/** "45 s", "12 min", "2 h 05 min". */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
}

export function formatCount(n: number): string {
  return String(Math.round(n));
}

/** How a metric's values are written (episodes are counts, everything else ms). */
export function metricFormat(metric: StatsMetric): (value: number) => string {
  return metric === "barkEpisodes" ? formatCount : formatDuration;
}

export const METRIC_LABELS: Readonly<Record<StatsMetric, string>> = {
  visibleMs: "Visible",
  activeMs: "Active",
  restingMs: "Resting",
  barkMs: "Barking",
  barkEpisodes: "Bark episodes",
  togetherMs: "Together",
};

/** HH:MM of `ms` in the stats timezone (the browser's if the zone is unknown to it). */
export function formatClockIn(ms: number, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: false };
  try {
    return new Intl.DateTimeFormat(undefined, { ...options, timeZone }).format(ms);
  } catch {
    return new Intl.DateTimeFormat(undefined, options).format(ms);
  }
}

/** One line of a card: a label, its value, the anomaly chip and where it links. */
export interface CardRow {
  key: string;
  label: string;
  value: string;
  /** Tooltip with how the number is made (e.g. the distance caveat). */
  hint?: string;
  flags?: MetricFlags;
  /** The flagged metric (sparkline choice and value format). */
  metric?: StatsMetric;
  basis: QualityBasis;
  link: StatsLink | null;
}

export interface OverviewCard {
  dogKey: number;
  title: string;
  /** The dog's colour from GET /api/dogs; null for the grey cards and the household. */
  color: string | null;
  grey: boolean;
  rows: CardRow[];
  /** Metrics with a sparkline, the first one shown by default. */
  sparkMetrics: StatsMetric[];
}

const GREY_TITLES: Readonly<Record<number, { title: string; hint: string }>> = {
  [STATS_DOG_KEYS.unknown]: { title: "Unknown dog", hint: "Dog tracks not matched to a dog" },
  [STATS_DOG_KEYS.hidden]: {
    title: "Hidden (blind review)",
    hint: "Tracks held out for the blind review until you label them",
  },
};

function hasAnything(day: DogDay): boolean {
  return day.visibleMs > 0 || day.barkMs > 0 || day.barkEpisodes > 0;
}

function dogRows(
  dogKey: number,
  day: DogDay,
  flags: StatsOverview["dogs"][number]["flags"],
  dayKey: string,
  timeZone: string,
): CardRow[] {
  const link = dogDaysLink(dogKey, dayKey);
  const clock = (ms: number | null) => (ms === null ? "–" : formatClockIn(ms, timeZone));
  const rows: CardRow[] = [
    {
      key: "visibleMs",
      label: "Visible",
      value: formatDuration(day.visibleMs),
      flags: flags.visibleMs,
      metric: "visibleMs",
      basis: "vision",
      link,
    },
    {
      key: "activeMs",
      label: "Active",
      value: formatDuration(day.activeMs),
      hint: `Walking and running; running ${formatDuration(day.runningMs)}`,
      flags: flags.activeMs,
      metric: "activeMs",
      basis: "vision",
      link,
    },
    {
      key: "restingMs",
      label: "Resting",
      value: formatDuration(day.restingMs),
      flags: flags.restingMs,
      metric: "restingMs",
      basis: "vision",
      link,
    },
    {
      key: "ratio",
      label: "Rest : active",
      value: day.restActiveRatio === null ? "–" : `${day.restActiveRatio.toFixed(1)} : 1`,
      basis: "vision",
      link,
    },
    {
      key: "longestRest",
      label: "Longest rest",
      value:
        day.longestRestMs > 0
          ? `${formatDuration(day.longestRestMs)} from ${clock(day.longestRestStartMs)}`
          : "–",
      hint: "Gaps up to 60 s between resting spells are bridged",
      basis: "vision",
      link,
    },
    {
      key: "firstLast",
      label: "First / last active",
      value:
        day.firstActiveMs === null
          ? "–"
          : `${clock(day.firstActiveMs)} – ${clock(day.lastActiveMs)}`,
      basis: "vision",
      link,
    },
    {
      key: "distance",
      label: "Distance (rough)",
      value: `${Math.round(day.distanceBl)} body lengths`,
      hint: "Speed x time while walking or running; under-reads fast back-and-forth play",
      basis: "vision",
      link,
    },
    {
      key: "barkMs",
      label: "Barking",
      value: `${formatDuration(day.barkMs)} in ${day.barkEpisodes} episode${day.barkEpisodes === 1 ? "" : "s"}`,
      flags: flags.barkMs,
      metric: "barkMs",
      basis: "audio",
      link: barkDayLink(dayKey),
    },
  ];
  if (day.longestBout) rows.push(boutRow(day.longestBout, timeZone));
  return rows;
}

function boutRow(bout: Bout, timeZone: string): CardRow {
  return {
    key: "longestBout",
    label: "Longest bout",
    value: `${formatDuration(bout.durationMs)} at ${formatClockIn(bout.startMs, timeZone)}`,
    basis: "audio",
    link: boutLink(bout),
  };
}

function compareDogs(byId: ReadonlyMap<number, Dog>) {
  return (a: number, b: number): number => {
    const da = byId.get(a);
    const db = byId.get(b);
    if (da && db) return da.sortOrder - db.sortOrder || a - b;
    if (da || db) return da ? -1 : 1;
    return a - b;
  };
}

/**
 * The cards of the overview: one per dog in the user's order (names and colours from
 * GET /api/dogs), then grey cards for unknown and hidden tracks when they have any time.
 */
export function overviewCards(overview: StatsOverview, dogs: readonly Dog[]): OverviewCard[] {
  const byId = new Map(dogs.map((d) => [d.id, d]));
  const entries = new Map(overview.dogs.map((d) => [d.dogKey, d]));
  const dogKeys = [...entries.keys()].filter((k) => k > 0).sort(compareDogs(byId));
  const cards: OverviewCard[] = dogKeys.map((dogKey) => {
    const entry = entries.get(dogKey);
    const dog = byId.get(dogKey);
    return {
      dogKey,
      title: dog?.name ?? `Dog #${dogKey}`,
      color: dog?.color ?? null,
      grey: false,
      rows: entry ? dogRows(dogKey, entry.day, entry.flags, overview.day, overview.timezone) : [],
      sparkMetrics: ["activeMs", "restingMs", "visibleMs", "barkMs"],
    };
  });
  for (const key of [STATS_DOG_KEYS.unknown, STATS_DOG_KEYS.hidden]) {
    const entry = entries.get(key);
    const grey = GREY_TITLES[key];
    if (!entry || !grey || !hasAnything(entry.day)) continue;
    cards.push({
      dogKey: key,
      title: grey.title,
      color: null,
      grey: true,
      rows: dogRows(key, entry.day, entry.flags, overview.day, overview.timezone),
      sparkMetrics: ["visibleMs", "barkMs"],
    });
  }
  return cards;
}

/** The household card (dog key 0). */
export function householdCard(overview: StatsOverview): OverviewCard {
  const h = overview.household;
  const day = overview.day;
  const dogsLink = dogDaysLink(STATS_DOG_KEYS.household, day);
  const rows: CardRow[] = [
    {
      key: "togetherMs",
      label: "Dogs together",
      value: formatDuration(h.togetherMs),
      hint: "At least two of your dogs visible at once, on any cameras",
      flags: h.flags.togetherMs,
      metric: "togetherMs",
      basis: "vision",
      link: dogsLink,
    },
    {
      key: "dogPersonMs",
      label: "Dog with a person",
      value: formatDuration(h.dogPersonMs),
      hint: "A dog and a person on the same camera",
      basis: "vision",
      link: dogsLink,
    },
    {
      key: "personMs",
      label: "People",
      value: formatDuration(h.personMs),
      basis: "vision",
      link: dogDaysLink(STATS_DOG_KEYS.person, day),
    },
    {
      key: "otherAnimalMs",
      label: "Other animals",
      value: formatDuration(h.otherAnimalMs),
      basis: "vision",
      link: dogDaysLink(STATS_DOG_KEYS.other, day),
    },
    {
      key: "barkMs",
      label: "Barking",
      value: formatDuration(h.barkMs),
      flags: h.flags.barkMs,
      metric: "barkMs",
      basis: "audio",
      link: barkDayLink(day),
    },
    {
      key: "barkEpisodes",
      label: "Bark episodes",
      value: `${h.barkEpisodes} (${h.barkCount} barks)`,
      flags: h.flags.barkEpisodes,
      metric: "barkEpisodes",
      basis: "audio",
      link: barkDayLink(day),
    },
  ];
  if (h.longestBout) rows.push(boutRow(h.longestBout, overview.timezone));
  return {
    dogKey: STATS_DOG_KEYS.household,
    title: "Household",
    color: null,
    grey: false,
    rows,
    sparkMetrics: ["barkMs", "barkEpisodes", "togetherMs"],
  };
}

/** The sparkline's day range: SPARK_DAYS days ending on `day`. */
export function sparkRange(day: string): { from: string; to: string } {
  return { from: addDays(day, -(SPARK_DAYS - 1)), to: day };
}

/** One sparkline point; `day` is what a click opens. */
export interface SparkPoint {
  value: number | null;
  day: string;
}

/** Every day of the range with the metric's value (null on days without a rollup row). */
export function sparkPoints(
  days: readonly StatsDay[],
  metric: StatsMetric,
  from: string,
  to: string,
): SparkPoint[] {
  const byDay = new Map(days.map((d) => [d.day, d]));
  const out: SparkPoint[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const row = byDay.get(day);
    out.push({ day, value: row ? row[metric] : null });
  }
  return out;
}

/** The "usual" band of a flag: median +- 1.4826 x MAD (the robust sigma), floored at 0. */
export function medianBand(
  flags: MetricFlags | undefined,
): { median: number; lo: number; hi: number } | null {
  const f = flags?.headline;
  if (!f || f.state === "insufficient") return null;
  const sigma = 1.4826 * f.mad;
  return { median: f.median, lo: Math.max(0, f.median - sigma), hi: f.median + sigma };
}

/** A 28-day sparkline with the median band; points carry their day for the click. */
export function sparklineOption(
  points: readonly SparkPoint[],
  metric: StatsMetric,
  color: string,
  flags?: MetricFlags,
): ChartOption {
  const format = metricFormat(metric);
  const band = medianBand(flags);
  const scale = metric === "barkEpisodes" ? 1 : 60_000;
  return {
    animation: false,
    grid: { left: 4, right: 4, top: 6, bottom: 4, containLabel: false },
    xAxis: { type: "category", show: false, data: points.map((p) => p.day), boundaryGap: false },
    yAxis: { type: "value", show: false, min: 0 },
    tooltip: cspTooltip<TooltipPoint | TooltipPoint[]>(
      (params) => {
        const p = Array.isArray(params) ? params[0] : params;
        const point = p?.data as (SparkPoint & { value: number | null }) | undefined;
        if (!point) return null;
        return {
          title: point.day,
          rows: [
            {
              label: METRIC_LABELS[metric],
              value: point.value === null ? "no data" : format(point.value * scale),
              color,
            },
            ...(band ? [{ label: "Usual (median)", value: format(band.median) }] : []),
          ],
          footer: "Click to open the events of that day",
        };
      },
      { trigger: "axis" },
    ),
    series: [
      {
        type: "line",
        name: METRIC_LABELS[metric],
        // Minutes (or counts) keep the axis numbers readable; the tooltip formats the original.
        data: points.map((p) => ({ value: p.value === null ? null : p.value / scale, day: p.day })),
        connectNulls: false,
        showSymbol: false,
        symbolSize: 4,
        lineStyle: { color, width: 1.5 },
        itemStyle: { color },
        ...(band && {
          markArea: {
            silent: true,
            itemStyle: { color, opacity: 0.12 },
            data: [[{ yAxis: band.lo / scale }, { yAxis: band.hi / scale }]],
          },
          markLine: {
            silent: true,
            symbol: "none",
            label: { show: false },
            lineStyle: { color, type: "dashed", opacity: 0.6 },
            data: [{ yAxis: band.median / scale }],
          },
        }),
      },
    ],
  };
}

/** The day a sparkline click opens (from the clicked item's data). */
export function sparkPointDay(data: unknown): string | null {
  if (data && typeof data === "object" && "day" in data && typeof data.day === "string") {
    return data.day;
  }
  return null;
}

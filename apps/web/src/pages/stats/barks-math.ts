// Barks tab: the year calendar, the day x hour heatmap, bout / kind / attribution rows and their
// links (design-8, design-4 4.3). Pure: no React, no chart runtime; Barks.tsx renders the models,
// test/stats-barks.test.ts checks them.
import {
  type BarkKind,
  type BarkKindsMs,
  type Bout,
  type Dog,
  type MetricFlags,
  type QualityGrade,
  STATS_DOG_KEYS,
  type StatsBarkCalendar,
  type StatsOverview,
} from "@doggodash/shared/api";
import type { ChartOption } from "../../components/charts/echarts-setup.js";
import { cspTooltip, type TooltipPoint } from "../../components/charts/tooltip.js";
import { boutLink, dogDaysLink, type StatsLink } from "./links.js";
import { formatDuration } from "./overview-math.js";
import { gradeOf } from "./QualityChip.js";
import { addDays } from "./stats-search.js";

const MIN = 60_000;

type CalendarDay = StatsBarkCalendar["days"][number];

/** Kinds in display order. */
export const BARK_KINDS: readonly BarkKind[] = ["bark", "howl", "whine", "growl"];

export const BARK_KIND_LABELS: Readonly<Record<BarkKind, string>> = {
  bark: "Bark",
  howl: "Howl",
  whine: "Whine",
  growl: "Growl",
};

/** Names of the non-dog keys (the same words as the overview's grey cards). */
const KEY_LABELS: Readonly<Record<number, string>> = {
  [STATS_DOG_KEYS.unknown]: "Unknown dog",
  [STATS_DOG_KEYS.hidden]: "Hidden (blind review)",
  [STATS_DOG_KEYS.other]: "Other animals",
};

/** The label of a dog key: the dog's name from GET /api/dogs, never one written in code. */
export function dogKeyLabel(dogKey: number, dogs: readonly Dog[]): string {
  if (dogKey > 0) return dogs.find((d) => d.id === dogKey)?.name ?? `Dog #${dogKey}`;
  return KEY_LABELS[dogKey] ?? "All dogs";
}

// ---------------------------------------------------------------------------------------------
// links

/** A kind's bark episodes over the range. */
export function barkKindLink(kind: BarkKind, from: string, to: string): StatsLink {
  return { kind: "events", search: { tab: "barks", kind, from, to } };
}

/** The episodes no dog track claimed over the range. */
export function unattributedLink(from: string, to: string): StatsLink {
  return { kind: "events", search: { tab: "barks", attribution: "unattributed", from, to } };
}

/**
 * A bout of the shown dog key. Held-out (hidden) bouts open the clip, never the episode drawer:
 * the drawer lists the candidate tracks, and reaching it from the "hidden" view would tie the
 * held-out tracks to the identity guess the blind review keeps hidden.
 */
export function barkBoutLink(bout: Bout, dogKey: number): StatsLink {
  if (dogKey === STATS_DOG_KEYS.hidden) {
    return { kind: "timeline", cameraId: bout.cameraId, t: bout.startMs };
  }
  return boutLink(bout);
}

/** The day a clicked calendar or heatmap item stands for. */
export function barkPointDay(data: unknown): string | null {
  if (data && typeof data === "object" && "day" in data && typeof data.day === "string") {
    return data.day;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// quality

/**
 * One grade for the range from the listening coverage of its days (bark statistics depend on
 * listening, design-4 4.6): the mean over the days that expected any.
 */
export function barksGrade(days: readonly CalendarDay[]): {
  grade: QualityGrade;
  title: string;
} {
  const shares = days.map((d) => d.listening).filter((s): s is number => s !== null);
  if (shares.length === 0) return { grade: "none", title: "No listening data in the range" };
  const mean = shares.reduce((a, b) => a + b, 0) / shares.length;
  const poorDays = shares.filter((s) => gradeOf(s) === "poor").length;
  return {
    grade: gradeOf(mean),
    title: [
      `Listening ${Math.round(mean * 100)}% on average over ${shares.length} day${shares.length === 1 ? "" : "s"}`,
      `${poorDays} day${poorDays === 1 ? "" : "s"} below 70%`,
    ].join("\n"),
  };
}

// ---------------------------------------------------------------------------------------------
// calendar (year view)

export interface BarkColors {
  low: string;
  high: string;
  text: string;
}

function listeningText(share: number | null): string {
  return share === null ? "n/a" : `${Math.round(share * 100)}%`;
}

/** The calendar heatmap of daily bark time (minutes); items carry their day for the click. */
export function barkCalendarOption(
  days: readonly CalendarDay[],
  from: string,
  to: string,
  colors: BarkColors,
): ChartOption {
  const byDay = new Map(days.map((d) => [d.day, d]));
  const max = Math.max(1, ...days.map((d) => d.barkMs / MIN));
  return {
    animation: false,
    calendar: {
      orient: "horizontal",
      range: [from, to],
      cellSize: ["auto", 14],
      top: 24,
      left: 36,
      right: 12,
      bottom: 8,
      splitLine: { show: false },
      itemStyle: { borderWidth: 1, borderColor: "transparent" },
      yearLabel: { show: false },
      dayLabel: { firstDay: 1, color: colors.text },
      monthLabel: { color: colors.text },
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
        const day = barkPointDay(p.data);
        if (!day) return null;
        const row = byDay.get(day);
        return {
          title: day,
          rows: [
            { label: "Barking", value: formatDuration(row?.barkMs ?? 0) },
            { label: "Episodes", value: String(row?.barkEpisodes ?? 0) },
            { label: "Listening", value: listeningText(row?.listening ?? null) },
          ],
          footer: "Click to open that day's barks",
        };
      },
      { trigger: "item" },
    ),
    series: [
      {
        type: "heatmap",
        coordinateSystem: "calendar",
        data: days.map((d) => ({ value: [d.day, d.barkMs / MIN], day: d.day })),
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// day x hour heatmap

/** Rows of the day x hour heatmap shown at once; longer ranges scroll. */
export const DAY_HOUR_VISIBLE_ROWS = 31;

/** Every day of the range, oldest first (days without a row are empty, not missing). */
export function rangeDays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) out.push(day);
  return out;
}

export interface DayHourCell {
  value: [number, number, number];
  day: string;
  hour: number;
  barkMs: number;
  barkEpisodes: number;
}

/** One item per day and hour with any barking: x = hour, y = day index, value in minutes. */
export function dayHourCells(days: readonly CalendarDay[], rows: readonly string[]): DayHourCell[] {
  const index = new Map(rows.map((d, i) => [d, i]));
  const out: DayHourCell[] = [];
  for (const d of days) {
    const y = index.get(d.day);
    if (y === undefined) continue;
    for (let hour = 0; hour < 24; hour++) {
      const ms = d.hours.barkMs[hour] ?? 0;
      const episodes = d.hours.barkEpisodes[hour] ?? 0;
      if (ms <= 0 && episodes <= 0) continue;
      out.push({
        value: [hour, y, ms / MIN],
        day: d.day,
        hour,
        barkMs: ms,
        barkEpisodes: episodes,
      });
    }
  }
  return out;
}

const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"));

/** Chart height (px) of the day x hour heatmap for `rows` days. */
export function dayHourHeight(rows: number): number {
  return Math.min(DAY_HOUR_VISIBLE_ROWS, Math.max(1, rows)) * 16 + 64;
}

/** The day x hour heatmap of the range; a click opens that day's barks. */
export function dayHourOption(
  days: readonly CalendarDay[],
  from: string,
  to: string,
  colors: BarkColors,
): ChartOption {
  const rows = rangeDays(from, to);
  const cells = dayHourCells(days, rows);
  const max = Math.max(1, ...cells.map((c) => c.value[2]));
  const scroll = rows.length > DAY_HOUR_VISIBLE_ROWS;
  return {
    animation: false,
    grid: { left: 84, right: scroll ? 36 : 12, top: 8, bottom: 28 },
    xAxis: { type: "category", data: HOUR_LABELS, splitArea: { show: false } },
    yAxis: { type: "category", data: rows, inverse: true, splitArea: { show: false } },
    visualMap: {
      type: "continuous",
      show: false,
      min: 0,
      max,
      inRange: { color: [colors.low, colors.high] },
    },
    ...(scroll && {
      dataZoom: [
        {
          type: "slider",
          yAxisIndex: 0,
          right: 4,
          width: 16,
          startValue: rows.length - DAY_HOUR_VISIBLE_ROWS,
          endValue: rows.length - 1,
          showDetail: false,
        },
        { type: "inside", yAxisIndex: 0, zoomOnMouseWheel: false, moveOnMouseWheel: true },
      ],
    }),
    tooltip: cspTooltip<TooltipPoint>(
      (p) => {
        const cell = p.data as DayHourCell | undefined;
        if (!cell || typeof cell.hour !== "number") return null;
        return {
          title: `${cell.day} ${HOUR_LABELS[cell.hour]}:00 – ${HOUR_LABELS[(cell.hour + 1) % 24]}:00`,
          rows: [
            { label: "Barking", value: formatDuration(cell.barkMs) },
            { label: "Episodes", value: String(cell.barkEpisodes) },
          ],
          footer: "Click to open that day's barks",
        };
      },
      { trigger: "item" },
    ),
    series: [{ type: "heatmap", name: "Barking", data: cells }],
  };
}

// ---------------------------------------------------------------------------------------------
// bouts, kinds, attribution

export interface BoutRow {
  key: string;
  durationMs: number;
  startMs: number;
  cameraId: string;
  link: StatsLink;
}

/** The longest bouts, longest first, each with its link. */
export function boutRows(bouts: readonly Bout[], dogKey: number): BoutRow[] {
  return [...bouts]
    .sort((a, b) => b.durationMs - a.durationMs || a.startMs - b.startMs)
    .map((bout) => ({
      key: `${bout.cameraId}-${bout.startMs}`,
      durationMs: bout.durationMs,
      startMs: bout.startMs,
      cameraId: bout.cameraId,
      link: barkBoutLink(bout, dogKey),
    }));
}

export interface ShareRow {
  key: string;
  label: string;
  ms: number;
  /** 0..1 of the rows' total (0 when the total is 0). */
  share: number;
  color: string | null;
  grey: boolean;
  link: StatsLink;
}

function withShares<T extends { ms: number }>(rows: T[]): (T & { share: number })[] {
  const total = rows.reduce((sum, r) => sum + r.ms, 0);
  return rows.map((r) => ({ ...r, share: total > 0 ? r.ms / total : 0 }));
}

/** Bark time per kind over the range (kinds without any time left out). */
export function kindRows(kinds: BarkKindsMs, from: string, to: string): ShareRow[] {
  return withShares(
    BARK_KINDS.filter((k) => kinds[k] > 0).map((kind) => ({
      key: kind,
      label: BARK_KIND_LABELS[kind],
      ms: kinds[kind],
      color: null,
      grey: false,
      link: barkKindLink(kind, from, to),
    })),
  );
}

/**
 * Barking attributed to each dog key (dogs in the user's order, then unknown, hidden, other)
 * plus the unattributed rest of the household total when it is known. Every row links to the
 * events behind it; the hidden row shows every dog track (dogKeyFilter), never a guess.
 */
export function attributionRows(
  attribution: StatsBarkCalendar["attribution"],
  householdMs: number | null,
  dogs: readonly Dog[],
  from: string,
  to: string,
): ShareRow[] {
  const byId = new Map(dogs.map((d) => [d.id, d]));
  const order = (key: number): [number, number, number] => {
    const dog = byId.get(key);
    if (key > 0) return dog ? [0, dog.sortOrder, key] : [1, 0, key];
    return [2, -key, 0];
  };
  const sorted = attribution
    .filter((a) => a.barkMs > 0 && a.dogKey !== STATS_DOG_KEYS.household)
    .sort((a, b) => {
      const [x, y] = [order(a.dogKey), order(b.dogKey)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    });
  const rows = sorted.map((a) => ({
    key: String(a.dogKey),
    label: dogKeyLabel(a.dogKey, dogs),
    ms: a.barkMs,
    color: a.dogKey > 0 ? (byId.get(a.dogKey)?.color ?? null) : null,
    grey: a.dogKey <= 0,
    link: dogDaysLink(a.dogKey, from, to),
  }));
  if (householdMs !== null) {
    const rest = householdMs - rows.reduce((sum, r) => sum + r.ms, 0);
    if (rest > 0) {
      rows.push({
        key: "unattributed",
        label: "Unattributed",
        ms: rest,
        color: null,
        grey: true,
        link: unattributedLink(from, to),
      });
    }
  }
  return withShares(rows);
}

/**
 * The bark time of the range's last day with its anomaly flags (from the overview of that day):
 * the household's for 0, else the dog key's card; null when the overview has no such entry.
 */
export function lastDayBarkFlag(
  overview: StatsOverview,
  dogKey: number,
): { day: string; barkMs: number; flags: MetricFlags } | null {
  if (dogKey === STATS_DOG_KEYS.household) {
    return {
      day: overview.day,
      barkMs: overview.household.barkMs,
      flags: overview.household.flags.barkMs,
    };
  }
  const entry = overview.dogs.find((d) => d.dogKey === dogKey);
  return entry ? { day: overview.day, barkMs: entry.day.barkMs, flags: entry.flags.barkMs } : null;
}

/** The household bark total of the range (the days' sum). */
export function totalBarkMs(days: readonly CalendarDay[]): number {
  return days.reduce((sum, d) => sum + d.barkMs, 0);
}

/** A horizontal 100% bar of share rows (one series per row); items carry the row key. */
export function shareBarOption(
  rows: readonly ShareRow[],
  palette: readonly string[],
  grey: string,
  name: string,
): ChartOption {
  let next = 0;
  const colorOf = (r: ShareRow) =>
    r.color ?? (r.grey ? grey : (palette[next++ % Math.max(1, palette.length)] ?? grey));
  return {
    animation: false,
    grid: { left: 4, right: 4, top: 4, bottom: 4 },
    xAxis: { type: "value", show: false, max: 100 },
    yAxis: { type: "category", show: false, data: [name] },
    tooltip: cspTooltip<TooltipPoint>(
      (p) => {
        const row = rows.find((r) => r.key === (p.data as { key?: string } | undefined)?.key);
        if (!row) return null;
        return {
          title: row.label,
          rows: [
            { label: name, value: formatDuration(row.ms) },
            { label: "Share", value: `${Math.round(row.share * 100)}%` },
          ],
          footer: "Click to open the events behind it",
        };
      },
      { trigger: "item" },
    ),
    series: rows.map((r) => ({
      type: "bar",
      name: r.label,
      stack: "share",
      barWidth: 24,
      itemStyle: { color: colorOf(r) },
      data: [{ value: r.share * 100, key: r.key }],
    })),
  };
}

/** The row a clicked share bar item stands for. */
export function shareRowAt(rows: readonly ShareRow[], data: unknown): ShareRow | null {
  if (data && typeof data === "object" && "key" in data) {
    return rows.find((r) => r.key === data.key) ?? null;
  }
  return null;
}

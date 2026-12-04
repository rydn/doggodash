// Statistics page state: kept in the URL search like the events page (so "back" from a clip
// restores the chart), parsed leniently (a bad value is dropped, never an error page). Pure, no
// DOM and no chart imports: the router imports this file eagerly, the charts load lazily.
import {
  cameraIdSchema,
  dayOrdinal,
  type HeatPeriod,
  heatPeriodSchema,
  STATS_DOG_KEYS,
} from "@doggodash/shared/api";

export const STATS_TABS = ["overview", "activity", "barks", "places"] as const;
export type StatsTab = (typeof STATS_TABS)[number];

export const STATS_TAB_LABELS: Readonly<Record<StatsTab, string>> = {
  overview: "Overview",
  activity: "Activity",
  barks: "Barks",
  places: "Places",
};

export interface StatsSearch {
  /** Overview is the default and never written to the URL. */
  tab?: Exclude<StatsTab, "overview">;
  /** Overview: the local day shown (YYYY-MM-DD); omitted = today in the stats timezone. */
  day?: string;
  /** Range tabs: first and last local day, inclusive (YYYY-MM-DD). */
  from?: string;
  to?: string;
  /** A dog key: a dog id (> 0), or unknown (-1) / hidden (-2) / other animal (-3). */
  dog?: number;
  /** A camera id; omitted = all cameras. */
  camera?: string;
  /** Places: PTZ preset key (0 = unsaved pose). */
  preset?: number;
  /** Places: heat period; omitted = all day. */
  period?: Exclude<HeatPeriod, "all">;
}

export type StatsSearchPatch = { [K in keyof StatsSearch]?: StatsSearch[K] | undefined };

/** Props every tab receives from the page. */
export interface StatsTabProps {
  search: StatsSearch;
  onSearchChange: (next: StatsSearch) => void;
}

/**
 * Props of a tab: the page's plus the stats zone (IANA) that its local days, hours and "today"
 * are in. The overview takes the zone from its own response.
 */
export interface StatsTabZoneProps extends StatsTabProps {
  timeZone: string;
}

/** Days shown by the range tabs when the URL names none (ending today). */
export const DEFAULT_RANGE_DAYS = 7;

const DAY_MS = 86_400_000;

// The router parses numeric-looking values as numbers; camera ids and day keys never are.
function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function int(value: unknown): number | undefined {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isSafeInteger(n) ? n : undefined;
}

/** A real calendar day key (2026-02-30 is not). */
export function isStatsDay(value: unknown): value is string {
  return typeof value === "string" && dayOrdinal(value) !== null;
}

/** The day key `n` days after `day` (calendar arithmetic, no timezone involved). */
export function addDays(day: string, n: number): string {
  const ordinal = dayOrdinal(day);
  if (ordinal === null) throw new Error(`not a day: ${day}`);
  return new Date((ordinal + n) * DAY_MS).toISOString().slice(0, 10);
}

/** Inclusive number of days from `from` to `to` (0 or less when `to` is before `from`). */
export function daySpan(from: string, to: string): number {
  const a = dayOrdinal(from);
  const b = dayOrdinal(to);
  return a === null || b === null ? 0 : b - a + 1;
}

/** Dog keys that can be picked (the household 0 and person -4 are not "a dog"). */
function isDogFilter(key: number): boolean {
  return (
    key > 0 ||
    key === STATS_DOG_KEYS.unknown ||
    key === STATS_DOG_KEYS.hidden ||
    key === STATS_DOG_KEYS.other
  );
}

/** The route's validateSearch: keeps the valid values, drops everything else. */
export function parseStatsSearch(search: Record<string, unknown>): StatsSearch {
  const out: StatsSearch = {};
  const tab = search["tab"];
  if (tab === "activity" || tab === "barks" || tab === "places") out.tab = tab;
  if (isStatsDay(search["day"])) out.day = search["day"];
  if (isStatsDay(search["from"])) out.from = search["from"];
  if (isStatsDay(search["to"])) out.to = search["to"];
  const dog = int(search["dog"]);
  if (dog !== undefined && isDogFilter(dog)) out.dog = dog;
  const camera = text(search["camera"]);
  if (camera !== undefined && cameraIdSchema.safeParse(camera).success) out.camera = camera;
  const preset = int(search["preset"]);
  if (preset !== undefined && preset >= 0) out.preset = preset;
  const period = heatPeriodSchema.safeParse(search["period"]);
  if (period.success && period.data !== "all") out.period = period.data;
  return out;
}

/** Apply a change: undefined clears a value; another camera clears the preset. */
export function patchStatsSearch(search: StatsSearch, patch: StatsSearchPatch): StatsSearch {
  const next: Record<string, unknown> = { ...search, ...patch };
  if ("camera" in patch && patch.camera !== search.camera && !("preset" in patch)) {
    delete next["preset"];
  }
  return parseStatsSearch(next);
}

export function statsTab(search: StatsSearch): StatsTab {
  return search.tab ?? "overview";
}

/** Switch tabs; the filters stay (a tab ignores those it does not use). */
export function switchStatsTab(search: StatsSearch, tab: StatsTab): StatsSearch {
  return patchStatsSearch(search, { tab: tab === "overview" ? undefined : tab });
}

/**
 * The inclusive day range of the range tabs: the URL's, else the last DEFAULT_RANGE_DAYS days
 * ending `today`. A reversed range is swapped; one longer than `maxDays` keeps its end.
 */
export function statsRange(
  search: StatsSearch,
  today: string,
  maxDays: number,
): { from: string; to: string } {
  let to =
    search.to ?? (search.from !== undefined ? addDays(search.from, DEFAULT_RANGE_DAYS - 1) : today);
  let from = search.from ?? addDays(to, -(DEFAULT_RANGE_DAYS - 1));
  if (daySpan(from, to) < 1) [from, to] = [to, from];
  if (daySpan(from, to) > maxDays) from = addDays(to, -(maxDays - 1));
  return { from, to };
}

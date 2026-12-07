// Pure math of the barks hub (/barks, docs/ui-design.md 5.2): the last 7 local days, bark
// episodes per day and per hour, the busiest hours and the split by kind. No DOM.
import {
  BARK_KINDS,
  type BarkKind,
  type Dog,
  STATS_DOG_KEYS,
  type StatsDay,
} from "@doggodash/shared/api";

export const HUB_DAYS = 7;

/** The local day `delta` days from `day` (YYYY-MM-DD; calendar arithmetic, zone free). */
export function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/** The `n` days ending at `day`, oldest first. */
export function lastDays(day: string, n: number = HUB_DAYS): string[] {
  return Array.from({ length: n }, (_, i) => shiftDay(day, i - (n - 1)));
}

/** "Mon" for a YYYY-MM-DD day. */
export function weekdayLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    weekday: "short",
    timeZone: "UTC",
  });
}

/** Bark episodes of each of `days` (days without a rollup row count 0). */
export function episodesPerDay(
  rows: readonly Pick<StatsDay, "day" | "barkEpisodes">[],
  days: readonly string[],
): number[] {
  const byDay = new Map(rows.map((r) => [r.day, r.barkEpisodes]));
  return days.map((d) => byDay.get(d) ?? 0);
}

/** Bark episodes per local hour, summed over the rows. */
export function episodesPerHour(rows: readonly Pick<StatsDay, "hourly">[]): number[] {
  const out = Array.from({ length: 24 }, () => 0);
  for (const row of rows) {
    row.hourly.barkEpisodes.forEach((v, h) => {
      if (h < 24) out[h] = (out[h] ?? 0) + v;
    });
  }
  return out;
}

/** The `n` busiest hours with any episodes, busiest first (earlier hour on ties). */
export function topHours(perHour: readonly number[], n = 3): { hour: number; episodes: number }[] {
  return perHour
    .map((episodes, hour) => ({ hour, episodes }))
    .filter((h) => h.episodes > 0)
    .sort((a, b) => b.episodes - a.episodes || a.hour - b.hour)
    .slice(0, n);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "07:00-08:00". */
export function hourRangeLabel(hour: number): string {
  return `${pad(hour)}:00-${pad((hour + 1) % 24)}:00`;
}

export interface KindShare {
  kind: BarkKind;
  ms: number;
  /** 0..1 of the total (0 when the total is 0). */
  share: number;
}

/** Bark time per kind, in BARK_KINDS order. */
export function kindShares(kinds: Readonly<Record<BarkKind, number>>): KindShare[] {
  const total = BARK_KINDS.reduce((sum, k) => sum + kinds[k], 0);
  return BARK_KINDS.map((kind) => ({
    kind,
    ms: kinds[kind],
    share: total > 0 ? kinds[kind] / total : 0,
  }));
}

export interface DogBarkRow {
  dogKey: number;
  title: string;
  color: string | null;
  grey: boolean;
  todayEpisodes: number;
  todayMs: number;
}

const GREY_TITLES: Readonly<Record<number, string>> = {
  [STATS_DOG_KEYS.unknown]: "Unknown dog",
  [STATS_DOG_KEYS.hidden]: "Hidden (blind review)",
};

/**
 * Per-dog bark rows of the overview: dogs in the user's order (names and colours from
 * /api/dogs), then the grey unknown and hidden rows when they barked. The hidden row is a total
 * only: it never names a dog (blind review).
 */
export function dogBarkRows(
  entries: readonly {
    dogKey: number;
    day: { barkEpisodes: number; barkMs: number };
  }[],
  dogs: readonly Pick<Dog, "id" | "name" | "color" | "sortOrder">[],
): DogBarkRow[] {
  const byId = new Map(dogs.map((d) => [d.id, d]));
  const rows: DogBarkRow[] = entries
    .filter((e) => e.dogKey > 0)
    .sort((a, b) => {
      const da = byId.get(a.dogKey);
      const db = byId.get(b.dogKey);
      if (da && db) return da.sortOrder - db.sortOrder || a.dogKey - b.dogKey;
      if (da || db) return da ? -1 : 1;
      return a.dogKey - b.dogKey;
    })
    .map((e) => {
      const dog = byId.get(e.dogKey);
      return {
        dogKey: e.dogKey,
        title: dog?.name ?? `Dog #${e.dogKey}`,
        color: dog?.color ?? null,
        grey: false,
        todayEpisodes: e.day.barkEpisodes,
        todayMs: e.day.barkMs,
      };
    });
  for (const key of [STATS_DOG_KEYS.unknown, STATS_DOG_KEYS.hidden]) {
    const e = entries.find((x) => x.dogKey === key);
    const title = GREY_TITLES[key];
    if (!e || !title || (e.day.barkEpisodes === 0 && e.day.barkMs === 0)) continue;
    rows.push({
      dogKey: key,
      title,
      color: null,
      grey: true,
      todayEpisodes: e.day.barkEpisodes,
      todayMs: e.day.barkMs,
    });
  }
  return rows;
}

/** Sum of bark episodes over day rows (a dog's 7 days). */
export function sumEpisodes(rows: readonly Pick<StatsDay, "barkEpisodes">[] | undefined): number {
  return (rows ?? []).reduce((sum, r) => sum + r.barkEpisodes, 0);
}

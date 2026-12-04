// Read side of the statistics (design-4/5): the GET /api/stats/* responses built from the rollup
// tables only (rollup_day, rollup_minute, heat_grid). Baseline flags are computed here at read
// time with baselines.ts; nothing is stored. Every number comes with its data quality.
//
// Held-out spans (rule P4, design-9 K2): the builders put uncorrected held-out tracks under the
// hidden key (-2), so a fresh rollup never shows a matcher guess under a dog. A rollup built
// BEFORE a held-out span was created or changed still can, until the day is rebuilt. Such days
// ("stale held-out days") are left out of every per-dog (dog_key > 0) answer, and the household
// numbers that rest on identities (together time, pairs) read 0 for them.
//
// Cost: day routes read at most a year of rollup_day through its primary key (day first); the
// minute series reads at most 31 days of rollup_minute through its primary key (camera_id,
// minute_ms) and aggregates in SQL; heat reads heat_grid through its primary key prefix
// (camera_id, preset_key, day). All values reach SQL as bound parameters.
import {
  CAMERA_KEY_ALL,
  cameraPresets,
  cameras,
  DOG_KEY_HIDDEN,
  DOG_KEY_HOUSEHOLD,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_UNKNOWN,
  dogs,
  heatGrid,
  identitySpans,
  rollupDay,
  rollupMinute,
  zones,
} from "@doggodash/db";
import {
  autoSeriesStep,
  BARK_KINDS,
  type BarkKindsMs,
  type Bout,
  type DogDay,
  type DogPairs,
  type Hourly,
  type MetricFlags,
  type Quality,
  STATS_LONGEST_BOUTS,
  type StatsBarkCalendar,
  type StatsBarkCalendarQuery,
  type StatsBaselines,
  type StatsDay,
  type StatsDaysQuery,
  type StatsHeat,
  type StatsHeatQuery,
  type StatsMetric,
  type StatsOverview,
  type StatsSeries,
  type StatsSeriesQuery,
  type StatsZones,
  type StatsZonesQuery,
} from "@doggodash/shared";
import { and, asc, eq, gt, gte, inArray, isNull, lt, lte, ne, type SQL, sql } from "drizzle-orm";
import {
  type AnomalySettings,
  type BaselineFlags,
  evaluateBaselines,
  FLOOR_ABS,
  type HistoryDay,
} from "./baselines.js";
import { heatRange } from "./heat.js";
import { decodeHeat, HEAT_CELLS, HEAT_COLS, HEAT_ROWS, maxCell, sumHeat } from "./heat-codec.js";
import type { Interval } from "./intervals.js";
import type { Conn } from "./sources.js";
import {
  addDays,
  type DayKey,
  dayBounds,
  daysTouched,
  localDayOf,
  type NightWindow,
} from "./time.js";
import { HORIZON_FLAG } from "./types.js";

export type DayRow = typeof rollupDay.$inferSelect;

/** What every read needs besides the connection. */
export interface ReadContext {
  /** IANA zone of the local stats days. */
  timezone: string;
  nowMs: number;
  anomaly: AnomalySettings;
  /** Night window of the heat periods (settings.stats.night). */
  night: NightWindow;
}

/** Baseline windows: the 28-day one reaches furthest back. */
const HISTORY_DAYS = 28;

/** Coverage behind a statistic: vision numbers rest on analysis, bark numbers on listening. */
export type CoverageKind = "analysed" | "listening";

const METRIC_COVERAGE: Readonly<Record<StatsMetric, CoverageKind>> = {
  activeMs: "analysed",
  restingMs: "analysed",
  visibleMs: "analysed",
  togetherMs: "analysed",
  barkMs: "listening",
  barkEpisodes: "listening",
};

/** horizon_flags bits that make a history day unusable for a metric. */
const METRIC_FLAGS: Readonly<Record<StatsMetric, number>> = {
  activeMs: HORIZON_FLAG.activity | HORIZON_FLAG.coverage,
  restingMs: HORIZON_FLAG.activity | HORIZON_FLAG.coverage,
  visibleMs: HORIZON_FLAG.activity | HORIZON_FLAG.coverage,
  togetherMs: HORIZON_FLAG.activity | HORIZON_FLAG.coverage,
  barkMs: HORIZON_FLAG.barks | HORIZON_FLAG.coverage,
  barkEpisodes: HORIZON_FLAG.barks | HORIZON_FLAG.coverage,
};

/** Metrics flagged per dog key and for the household (design-4 4.8). */
export const DOG_METRICS = ["activeMs", "restingMs", "visibleMs", "barkMs"] as const;
export const HOUSEHOLD_METRICS = ["barkMs", "barkEpisodes", "togetherMs"] as const;

// ---------------------------------------------------------------------------------------------
// Small sanitisers: JSON columns may be NULL or (after a hand edit) anything.

const nonNegInt = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), 2 ** 53 - 1) : 0;

function parseObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function emptyKinds(): BarkKindsMs {
  return { bark: 0, howl: 0, whine: 0, growl: 0 };
}

export function parseKinds(text: string | null): BarkKindsMs {
  const o = parseObject(text);
  const out = emptyKinds();
  if (o) for (const k of BARK_KINDS) out[k] = nonNegInt(o[k]);
  return out;
}

const zeros24 = (): number[] => new Array<number>(24).fill(0);

export function emptyHourly(): Hourly {
  return {
    visibleMs: zeros24(),
    activeMs: zeros24(),
    restingMs: zeros24(),
    barkMs: zeros24(),
    barkEpisodes: zeros24(),
  };
}

export function parseHourly(text: string | null): Hourly {
  const o = parseObject(text);
  const out = emptyHourly();
  if (!o) return out;
  for (const k of Object.keys(out) as (keyof Hourly)[]) {
    const arr = o[k];
    if (Array.isArray(arr) && arr.length === 24) out[k] = arr.map(nonNegInt);
  }
  return out;
}

export function parsePairs(text: string | null): DogPairs {
  const o = parseObject(text);
  const out: DogPairs = {};
  if (!o) return out;
  for (const [k, v] of Object.entries(o)) {
    if (/^\d+-\d+$/.test(k)) out[k] = nonNegInt(v);
  }
  return out;
}

interface ZoneJson {
  visits: number;
  dwellMs: number;
  transitionsFrom: Map<number, number>;
}

const isId = (n: number) => Number.isSafeInteger(n) && n > 0;

export function parseZones(text: string | null): Map<number, ZoneJson> {
  const o = parseObject(text);
  const out = new Map<number, ZoneJson>();
  if (!o) return out;
  for (const [k, v] of Object.entries(o)) {
    const id = Number(k);
    if (!isId(id) || v === null || typeof v !== "object") continue;
    const z = v as { visits?: unknown; dwellMs?: unknown; transitionsFrom?: unknown };
    const from = new Map<number, number>();
    const tf = z.transitionsFrom;
    if (tf !== null && typeof tf === "object" && !Array.isArray(tf)) {
      for (const [fk, n] of Object.entries(tf as Record<string, unknown>)) {
        const fromId = Number(fk);
        const count = nonNegInt(n);
        if (isId(fromId) && count > 0) from.set(fromId, count);
      }
    }
    out.set(id, {
      visits: nonNegInt(z.visits),
      dwellMs: nonNegInt(z.dwellMs),
      transitionsFrom: from,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Quality

const clampUnit = (x: number) => Math.min(1, Math.max(0, x));

/**
 * Expected camera time of a row as far as its build reached: a day built before its end (today)
 * only expected the time up to built_ms, so its shares are of that.
 */
export function expectedSoFar(row: DayRow, timezone: string): number {
  if (row.expectedMs <= 0) return 0;
  const { startMs, endMs, lengthMs } = dayBounds(row.day, timezone);
  if (row.builtMs >= endMs || lengthMs <= 0) return row.expectedMs;
  const elapsed = Math.min(Math.max(row.builtMs - startMs, 0), lengthMs);
  return Math.floor((row.expectedMs * elapsed) / lengthMs);
}

/** A coverage share of a dog_key 0 row (clamped to [0, 1]); null when nothing was expected. */
export function coverageShare(
  row: DayRow | undefined,
  kind: CoverageKind | "online",
  timezone: string,
): number | null {
  if (!row) return null;
  const expected = expectedSoFar(row, timezone);
  if (expected <= 0) return null;
  const v =
    kind === "online" ? row.onlineMs : kind === "analysed" ? row.analysedMs : row.listeningMs;
  return clampUnit(v / expected);
}

export function gradeOf(share: number | null): Quality["grade"] {
  if (share === null) return "none";
  if (share >= 0.95) return "good";
  if (share >= 0.7) return "partial";
  return "poor";
}

/** design-4 4.6: the quality of a dog_key 0 row (camera or '*'), graded on `relevant`. */
export function qualityOf(
  row: DayRow | undefined,
  relevant: CoverageKind,
  timezone: string,
): Quality {
  if (!row) {
    return {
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
  }
  const analysed = coverageShare(row, "analysed", timezone);
  const listening = coverageShare(row, "listening", timezone);
  const known = row.tracks - row.tracksHidden;
  return {
    uptime: coverageShare(row, "online", timezone),
    analysed,
    listening,
    identified: known > 0 ? clampUnit(row.tracksIdentified / known) : null,
    tracks: row.tracks,
    unknown: row.tracksUnknown,
    hidden: row.tracksHidden,
    corrections: row.corrections,
    grade: gradeOf(relevant === "analysed" ? analysed : listening),
    partial: row.horizonFlags !== 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Row mapping

function boutOf(row: DayRow | undefined): Bout | null {
  if (
    !row ||
    row.longestBoutMs <= 0 ||
    row.longestBoutCameraId === null ||
    row.longestBoutStartMs === null ||
    row.longestBoutStartMs < 0
  ) {
    return null;
  }
  const id = row.longestBoutEpisodeId;
  return {
    episodeId: id !== null && isId(id) ? id : null,
    cameraId: row.longestBoutCameraId,
    startMs: row.longestBoutStartMs,
    durationMs: row.longestBoutMs,
  };
}

const msOrNull = (v: number | null) => (v !== null && v >= 0 ? v : null);

/** A row's DogDay (zeros for a missing row). */
export function dogDayOf(row: DayRow | undefined): DogDay {
  if (!row) {
    return {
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
      kinds: emptyKinds(),
    };
  }
  return {
    visibleMs: row.visibleMs,
    activeMs: row.activeMs,
    runningMs: row.runningMs,
    restingMs: row.restingMs,
    restActiveRatio: row.activeMs > 0 ? row.restingMs / row.activeMs : null,
    longestRestMs: row.longestRestMs,
    longestRestStartMs: msOrNull(row.longestRestStartMs),
    firstActiveMs: msOrNull(row.firstActiveMs),
    lastActiveMs: msOrNull(row.lastActiveMs),
    distanceBl: Math.max(0, row.distanceBl),
    barkMs: row.barkMs,
    barkEpisodes: row.barkEpisodes,
    longestBout: boutOf(row),
    kinds: parseKinds(row.kinds),
  };
}

function metricValue(row: DayRow | undefined, metric: StatsMetric): number {
  return row ? row[metric] : 0;
}

// ---------------------------------------------------------------------------------------------
// Held-out guard

/**
 * Days of [from, to] whose rollups may still carry a held-out track under the matcher's dog: a
 * held-out span overlaps the day and the day was not built after the span's last change (or was
 * never built, while minute rows may already exist). With `heatNight` the question is asked of
 * heat_grid: its min(built_ms) says when the grids' identities were read (heat is rebuilt on its
 * own schedule and skipped past the sample horizon, so rollup_day's time says nothing about it),
 * and a day's heat reaches as far as its night does (a wrapping night runs into D+1 until
 * endHour, so a span there touches D's night grid).
 */
export function heldOutStaleDays(
  conn: Conn,
  from: DayKey,
  to: DayKey,
  timezone: string,
  heatNight?: NightWindow,
): Set<DayKey> {
  const stale = new Set<DayKey>();
  if (to < from) return stale;
  const ctx = heatNight === undefined ? null : { timezone, night: heatNight };
  // The instants a day's rollups are read from: the local day, or its heat range.
  const reach = (d: DayKey): Interval => {
    if (ctx !== null) return heatRange(d, ctx).range;
    const b = dayBounds(d, timezone);
    return { start: b.startMs, end: b.endMs };
  };
  const startMs = reach(from).start;
  const endMs = reach(to).end;
  const spans = conn
    .select({
      startMs: identitySpans.startMs,
      endMs: identitySpans.endMs,
      updatedMs: identitySpans.updatedMs,
    })
    .from(identitySpans)
    .where(
      and(
        sql`${identitySpans.heldOut} = 1`,
        lt(identitySpans.startMs, endMs),
        gt(identitySpans.endMs, startMs),
      ),
    )
    .all();
  if (spans.length === 0) return stale;
  const t = ctx === null ? rollupDay : heatGrid;
  const builtAt = new Map(
    conn
      .select({ day: t.day, builtMs: sql<number>`min(${t.builtMs})` })
      .from(t)
      .where(and(gte(t.day, from), lte(t.day, to)))
      .groupBy(t.day)
      .all()
      .map((r) => [r.day, r.builtMs]),
  );
  for (const s of spans) {
    const touched = daysTouched(Math.max(s.startMs, startMs), Math.min(s.endMs, endMs), timezone);
    // A heat day is also touched from the next calendar day (the tail of its night).
    const days = ctx === null ? touched : [addDays(touched[0] as DayKey, -1), ...touched];
    for (const d of days) {
      if (d < from || d > to) continue;
      const r = reach(d);
      if (s.startMs >= r.end || s.endMs <= r.start) continue;
      const b = builtAt.get(d);
      if (b === undefined || s.updatedMs >= b) stale.add(d);
    }
  }
  return stale;
}

// ---------------------------------------------------------------------------------------------
// rollup_day readers

/** '*' rows of [from, to] for the given dog keys (all keys when omitted), by day then dog key. */
function starRows(
  conn: Conn,
  from: DayKey,
  to: DayKey,
  keys?: readonly number[],
): Map<DayKey, Map<number, DayRow>> {
  return byDayKey(
    conn
      .select()
      .from(rollupDay)
      .where(
        and(
          gte(rollupDay.day, from),
          lte(rollupDay.day, to),
          eq(rollupDay.cameraKey, CAMERA_KEY_ALL),
          keys === undefined ? undefined : inArray(rollupDay.dogKey, [...keys]),
        ),
      )
      .all(),
  );
}

function byDayKey(rows: DayRow[]): Map<DayKey, Map<number, DayRow>> {
  const out = new Map<DayKey, Map<number, DayRow>>();
  for (const r of rows) {
    let m = out.get(r.day);
    if (!m) {
      m = new Map();
      out.set(r.day, m);
    }
    m.set(r.dogKey, r);
  }
  return out;
}

/** The "today" of the stats timezone. */
export function today(rc: ReadContext): DayKey {
  return localDayOf(rc.nowMs, rc.timezone);
}

// ---------------------------------------------------------------------------------------------
// Baselines (computed at read time)

/**
 * 7- and 28-day flags of `metric` for `dogKey` on `day`. `history` holds the '*' rows of the 28
 * days before `day` (household rows always included); days without a household row were never
 * built and do not count; a dog without a row on a built day had 0.
 */
export function metricFlags(
  metric: StatsMetric,
  dogKey: number,
  day: DayKey,
  value: number,
  dayHousehold: DayRow | undefined,
  history: Map<DayKey, Map<number, DayRow>>,
  stale: ReadonlySet<DayKey>,
  rc: ReadContext,
): BaselineFlags {
  const kind = METRIC_COVERAGE[metric];
  const bits = METRIC_FLAGS[metric];
  const days: HistoryDay[] = [];
  for (const [d, rows] of history) {
    if (d >= day) continue;
    const household = rows.get(DOG_KEY_HOUSEHOLD);
    if (!household) continue;
    if (dogKey > 0 && stale.has(d)) continue;
    days.push({
      day: d,
      value: metricValue(rows.get(dogKey), metric),
      coverage: coverageShare(household, kind, rc.timezone),
      partial: (household.horizonFlags & bits) !== 0,
    });
  }
  return evaluateBaselines({
    day,
    value,
    coverage: coverageShare(dayHousehold, kind, rc.timezone),
    history: days,
    floorAbs: FLOOR_ABS[metric],
    settings: rc.anomaly,
  });
}

const asMetricFlags = (f: BaselineFlags): MetricFlags => ({
  w7: f.w7,
  w28: f.w28,
  headline: f.headline,
});

// ---------------------------------------------------------------------------------------------
// 1 overview

export function overview(conn: Conn, day: DayKey, rc: ReadContext): StatsOverview {
  const tz = rc.timezone;
  const first = addDays(day, -HISTORY_DAYS);
  const stale = heldOutStaleDays(conn, first, day, tz);
  const dayRows = conn.select().from(rollupDay).where(eq(rollupDay.day, day)).all();
  const star = new Map<number, DayRow>();
  const cameraRows: DayRow[] = [];
  for (const r of dayRows) {
    if (r.cameraKey === CAMERA_KEY_ALL) star.set(r.dogKey, r);
    else if (r.dogKey === DOG_KEY_HOUSEHOLD) cameraRows.push(r);
  }
  const household = star.get(DOG_KEY_HOUSEHOLD);
  const dayStale = stale.has(day);
  const history = starRows(conn, first, addDays(day, -1));

  // Cards: every active dog, any other dog with a row that day, then unknown and hidden.
  const keys = new Set<number>(
    conn
      .select({ id: dogs.id })
      .from(dogs)
      .where(isNull(dogs.archivedMs))
      .all()
      .map((d) => d.id),
  );
  for (const k of star.keys()) if (k > 0) keys.add(k);
  const cards = dayStale ? [] : [...keys].sort((a, b) => a - b);
  for (const k of [DOG_KEY_UNKNOWN, DOG_KEY_HIDDEN]) if (star.has(k)) cards.push(k);

  const flagsOf = (key: number, metric: StatsMetric, row: DayRow | undefined) =>
    asMetricFlags(
      metricFlags(metric, key, day, metricValue(row, metric), household, history, stale, rc),
    );

  const dogCards = cards.map((dogKey) => {
    const row = star.get(dogKey);
    return {
      dogKey,
      day: dogDayOf(row),
      flags: {
        activeMs: flagsOf(dogKey, "activeMs", row),
        restingMs: flagsOf(dogKey, "restingMs", row),
        visibleMs: flagsOf(dogKey, "visibleMs", row),
        barkMs: flagsOf(dogKey, "barkMs", row),
      },
    };
  });

  // together time and pairs rest on identities: 0 while the day may still show guesses.
  const togetherMs = dayStale ? 0 : (household?.togetherMs ?? 0);
  const hh: DayRow | undefined = household && { ...household, togetherMs };
  let builtMs: number | null = null;
  for (const r of dayRows) builtMs = Math.max(builtMs ?? 0, r.builtMs);

  return {
    day,
    timezone: tz,
    builtMs,
    dogs: dogCards,
    household: {
      togetherMs,
      pairs: dayStale ? {} : parsePairs(household?.pairs ?? null),
      dogPersonMs: household?.dogPersonMs ?? 0,
      personMs: household?.personMs ?? 0,
      otherAnimalMs: household?.otherAnimalMs ?? 0,
      barkMs: household?.barkMs ?? 0,
      barkEpisodes: household?.barkEpisodes ?? 0,
      barkCount: household?.barkCount ?? 0,
      longestBout: boutOf(household),
      kinds: parseKinds(household?.kinds ?? null),
      flags: {
        barkMs: flagsOf(DOG_KEY_HOUSEHOLD, "barkMs", hh),
        barkEpisodes: flagsOf(DOG_KEY_HOUSEHOLD, "barkEpisodes", hh),
        togetherMs: flagsOf(DOG_KEY_HOUSEHOLD, "togetherMs", hh),
      },
    },
    quality: qualityOf(household, "analysed", tz),
    cameras: cameraRows
      .sort((a, b) => (a.cameraKey < b.cameraKey ? -1 : a.cameraKey > b.cameraKey ? 1 : 0))
      .map((r) => ({ cameraId: r.cameraKey, quality: qualityOf(r, "analysed", tz) })),
  };
}

// ---------------------------------------------------------------------------------------------
// 2 days

export function dayList(conn: Conn, q: StatsDaysQuery, rc: ReadContext): StatsDay[] {
  const { from, to, dogKey, camera } = q;
  const stale = heldOutStaleDays(conn, from, to, rc.timezone);
  const rows = byDayKey(
    conn
      .select()
      .from(rollupDay)
      .where(
        and(
          gte(rollupDay.day, from),
          lte(rollupDay.day, to),
          eq(rollupDay.cameraKey, camera),
          inArray(rollupDay.dogKey, [DOG_KEY_HOUSEHOLD, dogKey]),
        ),
      )
      .orderBy(asc(rollupDay.day))
      .all(),
  );
  const out: StatsDay[] = [];
  for (const [day, byKey] of rows) {
    const household = byKey.get(DOG_KEY_HOUSEHOLD);
    // A day that was never built has no household row: left out.
    if (!household) continue;
    if (dogKey > 0 && stale.has(day)) continue;
    const row = byKey.get(dogKey);
    const isHousehold = dogKey === DOG_KEY_HOUSEHOLD;
    out.push({
      day,
      ...dogDayOf(row),
      barkCount: row?.barkCount ?? 0,
      personMs: isHousehold ? household.personMs : 0,
      otherAnimalMs: isHousehold ? household.otherAnimalMs : 0,
      dogPersonMs: isHousehold ? household.dogPersonMs : 0,
      togetherMs: isHousehold && !stale.has(day) ? household.togetherMs : 0,
      hourly: parseHourly(row?.hourly ?? null),
      quality: qualityOf(household, "analysed", rc.timezone),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// 3 barks calendar

export function barkCalendar(
  conn: Conn,
  q: StatsBarkCalendarQuery,
  rc: ReadContext,
): StatsBarkCalendar {
  const { from, to, dogKey } = q;
  const stale = heldOutStaleDays(conn, from, to, rc.timezone);
  const all = conn
    .select()
    .from(rollupDay)
    .where(
      and(
        gte(rollupDay.day, from),
        lte(rollupDay.day, to),
        eq(rollupDay.cameraKey, CAMERA_KEY_ALL),
      ),
    )
    .orderBy(asc(rollupDay.day))
    .all();
  const byDay = byDayKey(all);
  const days: StatsBarkCalendar["days"] = [];
  const kinds = emptyKinds();
  const bouts: Bout[] = [];
  for (const [day, byKey] of byDay) {
    const household = byKey.get(DOG_KEY_HOUSEHOLD);
    if (!household) continue;
    if (dogKey > 0 && stale.has(day)) continue;
    const row = byKey.get(dogKey);
    const hourly = parseHourly(row?.hourly ?? null);
    days.push({
      day,
      barkMs: row?.barkMs ?? 0,
      barkEpisodes: row?.barkEpisodes ?? 0,
      hours: { barkMs: hourly.barkMs, barkEpisodes: hourly.barkEpisodes },
      listening: coverageShare(household, "listening", rc.timezone),
    });
    const k = parseKinds(row?.kinds ?? null);
    for (const kind of BARK_KINDS) kinds[kind] += k[kind];
    const bout = boutOf(row);
    if (bout) bouts.push(bout);
  }
  bouts.sort((a, b) => b.durationMs - a.durationMs || a.startMs - b.startMs);

  // Attribution: barking per dog key over the range (stale days never under a dog).
  const attributed = new Map<number, number>();
  for (const r of all) {
    if (r.dogKey === DOG_KEY_HOUSEHOLD || r.barkMs <= 0) continue;
    if (r.dogKey > 0 && stale.has(r.day)) continue;
    attributed.set(r.dogKey, (attributed.get(r.dogKey) ?? 0) + r.barkMs);
  }
  const order = (k: number) => (k > 0 ? k : Number.MAX_SAFE_INTEGER + k);
  return {
    days,
    longest: bouts.slice(0, STATS_LONGEST_BOUTS),
    kinds,
    attribution: [...attributed]
      .sort(([a], [b]) => order(a) - order(b))
      .map(([key, barkMs]) => ({ dogKey: key, barkMs })),
  };
}

// ---------------------------------------------------------------------------------------------
// 4 minute series

/** Dog-group keys summed when no dog is asked for: dogs, unknown and hidden (not other animals). */
const DOG_GROUP_SQL = (col: SQL | typeof rollupMinute.dogKey) =>
  sql`(${col} > 0 OR ${col} IN (${DOG_KEY_UNKNOWN}, ${DOG_KEY_HIDDEN}))`;

/** The series bucket size and the bucket-aligned range [fromMs, toMs). */
export function seriesRange(q: StatsSeriesQuery) {
  const step = q.step ?? autoSeriesStep(q.from, q.to);
  const stepMs = step * 1000;
  return { step, stepMs, fromMs: Math.floor(q.from / stepMs) * stepMs, toMs: q.to };
}

/**
 * The aggregate over rollup_minute behind the series (not run yet, so tests can EXPLAIN it). It
 * reads the primary key (camera_id, minute_ms) range of each camera and groups by bucket in SQL.
 */
export function seriesSelect(conn: Conn, q: StatsSeriesQuery, rc: ReadContext) {
  const { stepMs, fromMs, toMs } = seriesRange(q);
  const m = rollupMinute;
  const dogKey = q.dogKey === undefined || q.dogKey === DOG_KEY_HOUSEHOLD ? null : q.dogKey;
  const dogSel = dogKey === null ? DOG_GROUP_SQL(m.dogKey) : sql`${m.dogKey} = ${dogKey}`;
  // Household barking comes from the camera row (every counted episode, attributed or not).
  const barkSel = dogKey === null ? sql`${m.dogKey} = ${DOG_KEY_HOUSEHOLD}` : dogSel;
  const cameraSel =
    q.camera === CAMERA_KEY_ALL
      ? sql`${m.cameraId} IN (SELECT ${cameras.id} FROM ${cameras})`
      : sql`${m.cameraId} = ${q.camera}`;
  const keySel =
    dogKey === null
      ? sql`${m.dogKey} <> ${DOG_KEY_OTHER_ANIMAL}`
      : sql`${m.dogKey} IN (${DOG_KEY_HOUSEHOLD}, ${dogKey})`;
  // Stale held-out days never answer for a dog.
  const hide: SQL[] = [];
  if (dogKey !== null && dogKey > 0) {
    const days = daysTouched(fromMs, toMs, rc.timezone);
    const stale = days.length
      ? heldOutStaleDays(conn, days[0] as DayKey, days[days.length - 1] as DayKey, rc.timezone)
      : new Set<DayKey>();
    for (const d of stale) {
      const b = dayBounds(d, rc.timezone);
      hide.push(
        sql`NOT (${m.dogKey} > 0 AND ${m.minuteMs} >= ${b.startMs} AND ${m.minuteMs} < ${b.endMs})`,
      );
    }
  }
  const stepSql = sql`CAST(${stepMs} AS INTEGER)`;
  const bucket = sql<number>`(${m.minuteMs} / ${stepSql}) * ${stepSql}`;
  const sumIf = (cond: SQL, col: typeof m.visibleMs) =>
    sql<number>`coalesce(sum(CASE WHEN ${cond} THEN ${col} ELSE 0 END), 0)`;
  const household = sql`${m.dogKey} = ${DOG_KEY_HOUSEHOLD}`;
  return conn
    .select({
      b: bucket,
      visibleMs: sumIf(dogSel, m.visibleMs),
      activeMs: sumIf(dogSel, m.activeMs),
      restingMs: sumIf(dogSel, m.restingMs),
      barkMs: sumIf(barkSel, m.barkMs),
      analysedMs: sumIf(household, m.analysedMs),
      onlineMs: sumIf(household, m.onlineMs),
    })
    .from(m)
    .where(and(cameraSel, gte(m.minuteMs, fromMs), lt(m.minuteMs, toMs), keySel, ...hide))
    .groupBy(bucket);
}

export function series(conn: Conn, q: StatsSeriesQuery, rc: ReadContext): StatsSeries {
  const { step, stepMs, fromMs, toMs } = seriesRange(q);
  const rows = seriesSelect(conn, q, rc).all();
  const n = Math.max(0, Math.ceil((toMs - fromMs) / stepMs));
  const t = new Array<number>(n);
  const cols = {
    visibleMs: new Array<number>(n).fill(0),
    activeMs: new Array<number>(n).fill(0),
    restingMs: new Array<number>(n).fill(0),
    barkMs: new Array<number>(n).fill(0),
    analysedMs: new Array<number>(n).fill(0),
    onlineMs: new Array<number>(n).fill(0),
  };
  for (let i = 0; i < n; i++) t[i] = (fromMs + i * stepMs) / 1000;
  for (const r of rows) {
    const i = Math.round((Number(r.b) - fromMs) / stepMs);
    if (i < 0 || i >= n) continue;
    for (const k of Object.keys(cols) as (keyof typeof cols)[]) {
      cols[k][i] = Math.max(0, Number(r[k]) || 0);
    }
  }
  return { t, series: cols, step };
}

// ---------------------------------------------------------------------------------------------
// 5 heat

export function heat(conn: Conn, q: StatsHeatQuery, rc: ReadContext): StatsHeat {
  const stale =
    q.dogKey > 0 ? heldOutStaleDays(conn, q.from, q.to, rc.timezone, rc.night) : new Set();
  const h = heatGrid;
  const range = and(
    eq(h.cameraId, q.camera),
    gte(h.day, q.from),
    lte(h.day, q.to),
    eq(h.dogKey, q.dogKey),
  );
  const rows = conn
    .select({ day: h.day, cols: h.cols, rows: h.rows, samples: h.samples, cells: h.cells })
    .from(h)
    .where(
      and(
        range,
        eq(h.presetKey, q.preset),
        q.period === "all" ? undefined : eq(h.period, q.period),
      ),
    )
    .all();
  const grids: Uint32Array[] = [];
  const days = new Set<DayKey>();
  let samples = 0;
  for (const r of rows) {
    if (stale.has(r.day) || r.cols !== HEAT_COLS || r.rows !== HEAT_ROWS) continue;
    try {
      grids.push(decodeHeat(r.cells, HEAT_COLS, HEAT_ROWS));
    } catch {
      continue; // a corrupt blob: skipped, the rest still answers
    }
    samples += Math.max(0, r.samples);
    days.add(r.day);
  }
  const cells = sumHeat(grids, HEAT_CELLS);

  // The picker: every preset of the camera with data for this dog key in the range.
  const perPreset = conn
    .select({ presetKey: h.presetKey, day: h.day })
    .from(h)
    .where(range)
    .groupBy(h.presetKey, h.day)
    .all();
  const presetDays = new Map<number, number>();
  for (const p of perPreset) {
    if (stale.has(p.day)) continue;
    presetDays.set(p.presetKey, (presetDays.get(p.presetKey) ?? 0) + 1);
  }
  const ids = [...presetDays.keys()].filter((k) => k > 0);
  const names = new Map(
    ids.length === 0
      ? []
      : conn
          .select({
            id: cameraPresets.id,
            name: cameraPresets.name,
            deletedMs: cameraPresets.deletedMs,
          })
          .from(cameraPresets)
          .where(and(eq(cameraPresets.cameraId, q.camera), inArray(cameraPresets.id, ids)))
          .all()
          .filter((p) => p.deletedMs === null)
          .map((p) => [p.id, p.name]),
  );
  return {
    cols: HEAT_COLS,
    rows: HEAT_ROWS,
    cells,
    maxCell: maxCell(cells),
    samples,
    days: days.size,
    presets: [...presetDays]
      .sort(([a], [b]) => a - b)
      .map(([presetKey, n]) => ({ presetKey, name: names.get(presetKey) ?? null, days: n })),
  };
}

// ---------------------------------------------------------------------------------------------
// 7 zones

export function zoneStats(conn: Conn, q: StatsZonesQuery, rc: ReadContext): StatsZones {
  const stale = q.dogKey > 0 ? heldOutStaleDays(conn, q.from, q.to, rc.timezone) : new Set();
  // Per-camera rows only: zones belong to one camera, so the '*' row would count them twice.
  const rows = conn
    .select({ day: rollupDay.day, zones: rollupDay.zones })
    .from(rollupDay)
    .where(
      and(
        gte(rollupDay.day, q.from),
        lte(rollupDay.day, q.to),
        ne(rollupDay.cameraKey, CAMERA_KEY_ALL),
        eq(rollupDay.dogKey, q.dogKey),
      ),
    )
    .all();
  const totals = new Map<number, { visits: number; dwellMs: number }>();
  const moves = new Map<string, { fromZoneId: number; toZoneId: number; count: number }>();
  for (const r of rows) {
    if (stale.has(r.day)) continue;
    for (const [zoneId, z] of parseZones(r.zones)) {
      const t = totals.get(zoneId) ?? { visits: 0, dwellMs: 0 };
      t.visits += z.visits;
      t.dwellMs += z.dwellMs;
      totals.set(zoneId, t);
      for (const [fromZoneId, count] of z.transitionsFrom) {
        const key = `${fromZoneId}>${zoneId}`;
        const mv = moves.get(key) ?? { fromZoneId, toZoneId: zoneId, count: 0 };
        mv.count += count;
        moves.set(key, mv);
      }
    }
  }
  const ids = [...totals.keys()];
  const known = new Map(
    ids.length === 0
      ? []
      : conn
          .select({
            id: zones.id,
            name: zones.name,
            cameraId: zones.cameraId,
            deletedMs: zones.deletedMs,
          })
          .from(zones)
          .where(inArray(zones.id, ids))
          .all()
          .map((z) => [z.id, z]),
  );
  const list: StatsZones["zones"] = [];
  for (const [zoneId, t] of totals) {
    const z = known.get(zoneId);
    if (!z) continue;
    list.push({
      zoneId,
      name: z.name,
      cameraId: z.cameraId,
      deleted: z.deletedMs !== null,
      dwellMs: t.dwellMs,
      visits: t.visits,
      meanDwellMs: t.visits > 0 ? t.dwellMs / t.visits : 0,
    });
  }
  list.sort((a, b) => b.dwellMs - a.dwellMs || a.zoneId - b.zoneId);
  return {
    zones: list,
    transitions: [...moves.values()]
      .filter((mv) => known.has(mv.fromZoneId) && known.has(mv.toZoneId))
      .sort((a, b) => b.count - a.count || a.fromZoneId - b.fromZoneId || a.toZoneId - b.toZoneId),
  };
}

// ---------------------------------------------------------------------------------------------
// 8 baselines

export function baselines(
  conn: Conn,
  day: DayKey,
  dogKey: number,
  rc: ReadContext,
): StatsBaselines {
  const first = addDays(day, -HISTORY_DAYS);
  const stale = heldOutStaleDays(conn, first, day, rc.timezone);
  if (dogKey > 0 && stale.has(day)) return { metrics: [] };
  const keys = dogKey === DOG_KEY_HOUSEHOLD ? [DOG_KEY_HOUSEHOLD] : [DOG_KEY_HOUSEHOLD, dogKey];
  const rows = starRows(conn, first, day, keys);
  const own = rows.get(day);
  rows.delete(day);
  const household = own?.get(DOG_KEY_HOUSEHOLD);
  let row = own?.get(dogKey);
  if (dogKey === DOG_KEY_HOUSEHOLD && row && stale.has(day)) row = { ...row, togetherMs: 0 };
  const metrics = dogKey === DOG_KEY_HOUSEHOLD ? HOUSEHOLD_METRICS : DOG_METRICS;
  return {
    metrics: metrics.map((metric) => {
      const value = metricValue(row, metric);
      const f = metricFlags(metric, dogKey, day, value, household, rows, stale, rc);
      return { metric, value, ...asMetricFlags(f) };
    }),
  };
}

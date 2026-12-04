// rollup_minute builder (design-2 s1, design-3 s3.1/3.4): recomputes the minutes [from, to) of one
// camera from the source tables in ONE transaction. Idempotent: running it twice gives the same
// rows. Rule P3: each column group is written only for the minutes at or after its source's
// horizon; older minutes keep their stored values (UPSERT of the rebuildable columns only, never
// a DELETE of whole rows that still hold kept values).
import { DOG_KEY_HOUSEHOLD, DOG_KEY_OTHER_ANIMAL, rollupMinute } from "@doggodash/db";
import { and, eq, gte, lt, ne, type SQL, sql } from "drizzle-orm";
import { atLeast, clip, type Interval, intersect, union } from "./intervals.js";
import {
  analysedIn,
  type Conn,
  episodesIn,
  listeningIn,
  onlineIn,
  segmentsIn,
  trackSpansIn,
} from "./sources.js";
import { ceilMinute, floorMinute, HOUR_MS, MINUTE_MS } from "./time.js";
import type { HorizonSource, StatsContext } from "./types.js";

/** The minute pass splits longer ranges into chunks of this size (yielding in between). */
export const MINUTE_CHUNK_MS = 6 * HOUR_MS;

/** Rows per INSERT statement (19 columns each, well under SQLite's variable limit). */
const INSERT_ROWS = 200;

type ValueKey =
  | "visibleMs"
  | "activeMs"
  | "runningMs"
  | "restingMs"
  | "distanceBl"
  | "barkMs"
  | "barkEpisodes"
  | "barkCount"
  | "onlineMs"
  | "analysedMs"
  | "listeningMs"
  | "personMs"
  | "otherAnimalMs"
  | "dogPersonMs"
  | "togetherMs";

/** The column groups of rollup_minute, each rebuilt from one source. */
type MinuteSource = Extract<
  HorizonSource,
  "activity" | "barks" | "health" | "analysed" | "listening"
>;
export const MINUTE_SOURCES: readonly MinuteSource[] = [
  "activity",
  "barks",
  "health",
  "analysed",
  "listening",
];

const GROUP_COLUMNS: Readonly<Record<MinuteSource, { dog: ValueKey[]; camera: ValueKey[] }>> = {
  activity: {
    dog: ["visibleMs", "activeMs", "runningMs", "restingMs", "distanceBl"],
    camera: ["personMs", "otherAnimalMs", "dogPersonMs", "togetherMs"],
  },
  barks: {
    dog: ["barkMs", "barkEpisodes", "barkCount"],
    camera: ["barkMs", "barkEpisodes", "barkCount"],
  },
  health: { dog: [], camera: ["onlineMs"] },
  analysed: { dog: [], camera: ["analysedMs"] },
  listening: { dog: [], camera: ["listeningMs"] },
};

const VALUE_KEYS: readonly ValueKey[] = [
  "visibleMs",
  "activeMs",
  "runningMs",
  "restingMs",
  "distanceBl",
  "barkMs",
  "barkEpisodes",
  "barkCount",
  "onlineMs",
  "analysedMs",
  "listeningMs",
  "personMs",
  "otherAnimalMs",
  "dogPersonMs",
  "togetherMs",
];

type Values = Record<ValueKey, number>;

function zeroValues(): Values {
  const v = {} as Values;
  for (const k of VALUE_KEYS) v[k] = 0;
  return v;
}

export interface MinuteRebuild {
  /** Minutes in the (minute-aligned) range. */
  minutes: number;
  /** Camera rows written (minutes where at least one group was rebuildable). */
  cameraRows: number;
  /** Dog rows written (non-zero after the rebuild). */
  dogRows: number;
  /** Sources whose stored values were kept for some minute of the range (horizon). */
  kept: MinuteSource[];
}

/** First minute of [from, to) at or after the horizon (to when none, from when all). */
function firstRebuildable(horizon: number, from: number, to: number): number {
  if (Number.isNaN(horizon)) return to;
  if (horizon <= from) return from;
  if (horizon >= to) return to;
  return ceilMinute(horizon);
}

/** Adds the length of every normalized interval's part in each minute of [from, to) to `out`. */
function addPerMinute(
  list: readonly Interval[],
  from: number,
  out: Float64Array,
  to: number,
): void {
  for (const iv of clip(list, from, to))
    spread(iv.start, iv.end, from, (i, ms) => {
      out[i] = (out[i] as number) + ms;
    });
}

function spread(
  start: number,
  end: number,
  from: number,
  add: (index: number, ms: number) => void,
): void {
  let t = start;
  while (t < end) {
    const m = floorMinute(t);
    const e = Math.min(end, m + MINUTE_MS);
    add((m - from) / MINUTE_MS, e - t);
    t = e;
  }
}

interface KeyBuffers {
  visible: Interval[];
  active: Interval[];
  running: Interval[];
  resting: Interval[];
  distance: Float64Array;
  bark: Interval[];
  barkEpisodes: Float64Array;
  barkCount: Float64Array;
}

function keyBuffers(n: number): KeyBuffers {
  return {
    visible: [],
    active: [],
    running: [],
    resting: [],
    distance: new Float64Array(n),
    bark: [],
    barkEpisodes: new Float64Array(n),
    barkCount: new Float64Array(n),
  };
}

/** Minute values of one camera over [from, to): dog rows by dog_key and the camera row. */
interface Computed {
  dogs: Map<number, Values[]>;
  camera: Values[];
}

function compute(
  conn: Conn,
  cameraId: string,
  from: number,
  to: number,
  active: ReadonlySet<MinuteSource>,
): Computed {
  const n = (to - from) / MINUTE_MS;
  const byKey = new Map<number, KeyBuffers>();
  const buf = (key: number) => {
    let b = byKey.get(key);
    if (b === undefined) {
      b = keyBuffers(n);
      byKey.set(key, b);
    }
    return b;
  };
  const camera: Values[] = Array.from({ length: n }, zeroValues);
  const setCamera = (key: ValueKey, list: readonly Interval[]) => {
    const acc = new Float64Array(n);
    addPerMinute(list, from, acc, to);
    for (let i = 0; i < n; i++) (camera[i] as Values)[key] = acc[i] as number;
  };

  if (active.has("activity")) {
    const segments = segmentsIn(conn, cameraId, from, to);
    const dogGroup: Interval[] = [];
    const known = new Map<number, Interval[]>();
    const other: Interval[] = [];
    for (const s of segments) {
      const iv = { start: s.startMs, end: s.endMs };
      const b = buf(s.dogKey);
      b.visible.push(iv);
      if (s.state === "stationary") b.resting.push(iv);
      else {
        b.active.push(iv);
        if (s.state === "running") b.running.push(iv);
        // Distance is a sum over segments (not a union): mean speed x seconds inside each minute.
        const lo = Math.max(s.startMs, from);
        const hi = Math.min(s.endMs, to);
        if (hi > lo) {
          spread(lo, hi, from, (i, ms) => {
            b.distance[i] = (b.distance[i] as number) + (s.meanSpeed * ms) / 1000;
          });
        }
      }
      dogGroup.push(iv);
      if (s.dogKey > 0) {
        const list = known.get(s.dogKey);
        if (list === undefined) known.set(s.dogKey, [iv]);
        else list.push(iv);
      }
      if (s.dogKey === DOG_KEY_OTHER_ANIMAL) other.push(iv);
    }
    const spans = trackSpansIn(conn, cameraId, ["person", "bird"], from, to);
    const persons = spans
      .filter((t) => t.class === "person")
      .map((t) => ({ start: t.startMs, end: t.endMs }));
    const birds = spans
      .filter((t) => t.class === "bird")
      .map((t) => ({ start: t.startMs, end: t.endMs }));
    setCamera("personMs", union(persons));
    setCamera("otherAnimalMs", union(other, birds));
    setCamera("dogPersonMs", intersect(union(dogGroup), union(persons)));
    setCamera("togetherMs", atLeast([...known.values()], 2));
  }

  if (active.has("barks")) {
    const all: Interval[] = [];
    for (const e of episodesIn(conn, cameraId, from, to)) {
      // A duplicate is the same sound as another camera's episode: counted there only.
      if (e.duplicateOfId !== null) continue;
      const iv = { start: e.startMs, end: e.endMs };
      all.push(iv);
      const startIndex =
        e.startMs >= from && e.startMs < to ? (floorMinute(e.startMs) - from) / MINUTE_MS : -1;
      if (startIndex >= 0) {
        const c = camera[startIndex] as Values;
        c.barkEpisodes += 1;
        c.barkCount += e.barkCount;
      }
      if (e.dogKey !== null) {
        const b = buf(e.dogKey);
        b.bark.push(iv);
        if (startIndex >= 0) {
          b.barkEpisodes[startIndex] = (b.barkEpisodes[startIndex] as number) + 1;
          b.barkCount[startIndex] = (b.barkCount[startIndex] as number) + e.barkCount;
        }
      }
    }
    setCamera("barkMs", all);
  }

  if (active.has("health")) setCamera("onlineMs", onlineIn(conn, cameraId, from, to));
  if (active.has("analysed")) setCamera("analysedMs", analysedIn(conn, cameraId, from, to));
  if (active.has("listening")) setCamera("listeningMs", listeningIn(conn, cameraId, from, to));

  const dogs = new Map<number, Values[]>();
  for (const [key, b] of byKey) {
    const rows: Values[] = Array.from({ length: n }, zeroValues);
    const put = (k: ValueKey, list: readonly Interval[]) => {
      const acc = new Float64Array(n);
      addPerMinute(list, from, acc, to);
      for (let i = 0; i < n; i++) (rows[i] as Values)[k] = acc[i] as number;
    };
    put("visibleMs", b.visible);
    put("activeMs", b.active);
    put("runningMs", b.running);
    put("restingMs", b.resting);
    put("barkMs", b.bark);
    for (let i = 0; i < n; i++) {
      const r = rows[i] as Values;
      r.distanceBl = b.distance[i] as number;
      r.barkEpisodes = b.barkEpisodes[i] as number;
      r.barkCount = b.barkCount[i] as number;
    }
    dogs.set(key, rows);
  }
  return { dogs, camera };
}

function column(key: ValueKey) {
  return rollupMinute[key];
}

/** Row values for the insert: integers except distance; columns of inactive groups are 0. */
function rowValues(v: Values, columns: ReadonlySet<ValueKey>): Values {
  const out = zeroValues();
  for (const k of columns) {
    const x = v[k];
    out[k] = k === "distanceBl" ? Math.max(0, x) : Math.min(MINUTE_MS, Math.max(0, Math.round(x)));
  }
  // Counts are not ms: no 60 s cap.
  if (columns.has("barkEpisodes")) out.barkEpisodes = Math.max(0, Math.round(v.barkEpisodes));
  if (columns.has("barkCount")) out.barkCount = Math.max(0, Math.round(v.barkCount));
  return out;
}

function upsert(
  conn: Conn,
  rows: Array<{ minuteMs: number; dogKey: number; values: Values }>,
  cameraId: string,
  columns: ReadonlySet<ValueKey>,
): void {
  if (rows.length === 0) return;
  const set: Partial<Record<ValueKey, SQL>> = {};
  for (const k of columns) set[k] = sql`excluded.${sql.identifier(column(k).name)}`;
  for (let i = 0; i < rows.length; i += INSERT_ROWS) {
    conn
      .insert(rollupMinute)
      .values(
        rows.slice(i, i + INSERT_ROWS).map((r) => ({
          cameraId,
          minuteMs: r.minuteMs,
          dogKey: r.dogKey,
          ...rowValues(r.values, columns),
        })),
      )
      .onConflictDoUpdate({
        target: [rollupMinute.cameraId, rollupMinute.minuteMs, rollupMinute.dogKey],
        set,
      })
      .run();
  }
}

/**
 * Rebuilds rollup_minute of one camera for the minutes touching [fromMs, toMs) (floored and
 * ceiled to whole minutes) in one transaction. Call it for closed minutes only: the camera row of
 * every rebuilt minute is written, so a minute still in progress would be stored half-built until
 * the next pass. `conn` may be a transaction: the rebuild then runs in a savepoint.
 */
export function rebuildMinutes(
  conn: Conn,
  cameraId: string,
  fromMs: number,
  toMs: number,
  ctx: StatsContext,
): MinuteRebuild {
  const from = floorMinute(fromMs);
  const to = ceilMinute(toMs);
  const minutes = toMs > fromMs ? (to - from) / MINUTE_MS : 0;
  const empty: MinuteRebuild = { minutes, cameraRows: 0, dogRows: 0, kept: [] };
  if (minutes === 0) return empty;

  const starts = new Map<MinuteSource, number>();
  for (const s of MINUTE_SOURCES) starts.set(s, firstRebuildable(ctx.horizons[s], from, to));
  const active = new Set(MINUTE_SOURCES.filter((s) => (starts.get(s) as number) < to));
  const kept = MINUTE_SOURCES.filter((s) => (starts.get(s) as number) > from);
  if (active.size === 0) return { ...empty, kept };

  return conn.transaction((tx) => {
    const computed = compute(tx, cameraId, from, to, active);

    // Zero the rebuildable dog-row columns first: a dog_key that no longer applies (identity
    // changed) must lose them, while its kept columns stay.
    for (const s of active) {
      const cols = GROUP_COLUMNS[s].dog;
      if (cols.length === 0) continue;
      const zero: Partial<Record<ValueKey, number>> = {};
      for (const k of cols) zero[k] = 0;
      tx.update(rollupMinute)
        .set(zero)
        .where(
          and(
            eq(rollupMinute.cameraId, cameraId),
            gte(rollupMinute.minuteMs, starts.get(s) as number),
            lt(rollupMinute.minuteMs, to),
            ne(rollupMinute.dogKey, DOG_KEY_HOUSEHOLD),
          ),
        )
        .run();
    }

    // Group rows by the set of groups rebuildable at their minute (it only changes at horizons).
    const sourcesAt = (minuteMs: number) =>
      [...active].filter((s) => minuteMs >= (starts.get(s) as number));
    const batches = new Map<
      string,
      {
        dog: Set<ValueKey>;
        camera: Set<ValueKey>;
        dogRows: Array<{ minuteMs: number; dogKey: number; values: Values }>;
        cameraRows: Array<{ minuteMs: number; dogKey: number; values: Values }>;
      }
    >();
    const batchFor = (minuteMs: number) => {
      const sources = sourcesAt(minuteMs);
      if (sources.length === 0) return null;
      const id = sources.join(",");
      let b = batches.get(id);
      if (b === undefined) {
        b = {
          dog: new Set(sources.flatMap((s) => GROUP_COLUMNS[s].dog)),
          camera: new Set(sources.flatMap((s) => GROUP_COLUMNS[s].camera)),
          dogRows: [],
          cameraRows: [],
        };
        batches.set(id, b);
      }
      return b;
    };

    let cameraRows = 0;
    let dogRows = 0;
    for (let i = 0; i < minutes; i++) {
      const minuteMs = from + i * MINUTE_MS;
      const b = batchFor(minuteMs);
      if (b === null) continue;
      b.cameraRows.push({
        minuteMs,
        dogKey: DOG_KEY_HOUSEHOLD,
        values: computed.camera[i] as Values,
      });
      cameraRows++;
      for (const [dogKey, rows] of computed.dogs) {
        const values = rows[i] as Values;
        const rounded = rowValues(values, b.dog);
        if (![...b.dog].some((k) => rounded[k] > 0)) continue;
        b.dogRows.push({ minuteMs, dogKey, values });
        dogRows++;
      }
    }
    for (const b of batches.values()) {
      upsert(tx, b.cameraRows, cameraId, b.camera);
      upsert(tx, b.dogRows, cameraId, b.dog);
    }

    // Dog rows exist only while non-zero.
    tx.delete(rollupMinute)
      .where(
        and(
          eq(rollupMinute.cameraId, cameraId),
          gte(rollupMinute.minuteMs, from),
          lt(rollupMinute.minuteMs, to),
          ne(rollupMinute.dogKey, DOG_KEY_HOUSEHOLD),
          sql.join(
            VALUE_KEYS.map((k) => sql`${column(k)} = 0`),
            sql` AND `,
          ),
        ),
      )
      .run();

    return { minutes, cameraRows, dogRows, kept };
  });
}

/** [from, to) split into MINUTE_CHUNK_MS pieces on minute boundaries, oldest first. */
export function minuteChunks(fromMs: number, toMs: number, chunkMs = MINUTE_CHUNK_MS): Interval[] {
  const from = floorMinute(fromMs);
  const to = ceilMinute(toMs);
  const out: Interval[] = [];
  for (let start = from; start < to; start += chunkMs) {
    out.push({ start, end: Math.min(to, start + chunkMs) });
  }
  return out;
}

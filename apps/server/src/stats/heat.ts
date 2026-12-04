// heat_grid builder (design-2 s3, design-4 s4.5): where things were, per camera x preset x
// period (day / night) x dog_key for one local day, from track_samples. One transaction: DELETE
// the day's grids + INSERT. Rule P3: a day whose sample range starts before the sample horizon is
// skipped entirely and its stored grids are kept (samples are pruned after sampleRetentionDays).
//
// dog_key of a grid: 0 = our dog-group tracks (known dogs, unidentified and hidden ones; other
// animals have their own grid), > 0 = that dog (blind rule: a held-out uncorrected track never
// lands under a dog), -3 = other animals (cats, not-ours dogs, birds), -4 = persons.
import {
  DOG_KEY_HIDDEN,
  DOG_KEY_HOUSEHOLD,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_PERSON,
  DOG_KEY_UNKNOWN,
  heatGrid,
  identitySpans,
  trackIdentities,
  trackSamples,
  tracks,
} from "@doggodash/db";
import { and, asc, eq, gt, gte, inArray, lt, min, sql } from "drizzle-orm";
import { DOG_GROUP } from "../identity/queries.js";
import { accumulateHeat, createHeatGrid, encodeHeat, HEAT_COLS, HEAT_ROWS } from "./heat-codec.js";
import type { Interval } from "./intervals.js";
import { type Conn, dogKeySql, SOURCE_LOOKBACK_MS } from "./sources.js";
import { type DayKey, type Period, periodBounds } from "./time.js";
import type { StatsContext } from "./types.js";

/** Rows per INSERT statement. */
const INSERT_ROWS = 100;

export interface HeatRebuild {
  day: DayKey;
  /** True when the day was left alone (its samples are past the horizon). */
  skipped: boolean;
  /** heat_grid rows written. */
  rows: number;
  /** Samples placed (summed over the per-track grids, not the dog_key 0 copies). */
  samples: number;
  /** [start, end) of the samples the day reads: day period from endHour, night until D+1 endHour. */
  range: Interval;
}

/** The instants attributed to a day's periods, and their overall [start, end). */
export function heatRange(
  day: DayKey,
  ctx: Pick<StatsContext, "timezone" | "night">,
): { periods: Array<{ period: Period; iv: Interval }>; range: Interval } {
  const b = periodBounds(day, ctx.timezone, ctx.night);
  const periods = [
    ...b.day.map((iv) => ({ period: "day" as const, iv })),
    ...b.night.map((iv) => ({ period: "night" as const, iv })),
  ];
  const range = {
    start: Math.min(...periods.map((p) => p.iv.start)),
    end: Math.max(...periods.map((p) => p.iv.end)),
  };
  return { periods, range };
}

/** True when the samples of `day` are still complete (the heat and track horizons). */
export function heatRebuildable(day: DayKey, ctx: StatsContext): boolean {
  const { range } = heatRange(day, ctx);
  return range.start >= ctx.horizons.heat && range.start >= ctx.horizons.activity;
}

/** The heat_grid dog_keys a track's samples are added to. */
function gridKeys(cls: string, dogKey: number | null): number[] {
  if (cls === "person") return [DOG_KEY_PERSON];
  if (cls === "bird") return [DOG_KEY_OTHER_ANIMAL];
  if (dogKey === null || dogKey === DOG_KEY_OTHER_ANIMAL) return [DOG_KEY_OTHER_ANIMAL];
  if (dogKey === DOG_KEY_UNKNOWN || dogKey === DOG_KEY_HIDDEN) return [DOG_KEY_HOUSEHOLD];
  return [DOG_KEY_HOUSEHOLD, dogKey];
}

/**
 * A skipped day keeps its grids, but its per-dog grids may hold a track that a held-out span
 * changed after they were built (the matcher's guess, which the blind rule would now keep out).
 * Those grids cannot be rebuilt without the samples, so they are dropped; the household, other
 * animal and person grids do not depend on identities and stay.
 */
function dropHeldOutDogGrids(conn: Conn, day: DayKey, range: Interval): void {
  const dogGrids = and(eq(heatGrid.day, day), gt(heatGrid.dogKey, 0));
  const built = conn
    .select({ ms: min(heatGrid.builtMs) })
    .from(heatGrid)
    .where(dogGrids)
    .get();
  if (built?.ms == null) return;
  const span = conn
    .select({ id: identitySpans.id })
    .from(identitySpans)
    .where(
      and(
        sql`${identitySpans.heldOut} = 1`,
        lt(identitySpans.startMs, range.end),
        gt(identitySpans.endMs, range.start),
        gte(identitySpans.updatedMs, built.ms),
      ),
    )
    .limit(1)
    .get();
  if (span !== undefined) conn.delete(heatGrid).where(dogGrids).run();
}

/**
 * Rebuilds the heat_grid rows of a local day (every camera) in one transaction (a savepoint when
 * `conn` is a transaction). A day reads [D endHour, D+1 endHour) when the night wraps past
 * midnight (design-4 s4.7). Skipped, with its stored grids kept, when that range starts before
 * the sample horizon (except per-dog grids a later held-out span overlaps, which are dropped).
 */
export function rebuildHeat(conn: Conn, day: DayKey, ctx: StatsContext): HeatRebuild {
  const { periods, range } = heatRange(day, ctx);
  if (!heatRebuildable(day, ctx)) {
    dropHeldOutDogGrids(conn, day, range);
    return { day, skipped: true, rows: 0, samples: 0, range };
  }

  return conn.transaction((tx) => {
    const trackRows = tx
      .select({
        id: tracks.id,
        cameraId: tracks.cameraId,
        class: tracks.class,
        presetId: tracks.presetId,
        dogKey: sql<number | null>`(CASE WHEN ${inArray(tracks.class, DOG_GROUP)}
          THEN ${dogKeySql()} END)`,
      })
      .from(tracks)
      .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
      .where(
        and(
          gte(tracks.startMs, range.start - SOURCE_LOOKBACK_MS),
          lt(tracks.startMs, range.end),
          gt(sql`coalesce(${tracks.endMs}, ${tracks.lastSeenMs})`, range.start),
        ),
      )
      .orderBy(asc(tracks.id))
      .all();

    const grids = new Map<
      string,
      {
        cameraId: string;
        presetKey: number;
        period: Period;
        dogKey: number;
        grid: Uint32Array;
        samples: number;
      }
    >();
    const gridFor = (cameraId: string, presetKey: number, period: Period, dogKey: number) => {
      const k = `${cameraId}\u0000${presetKey}\u0000${period}\u0000${dogKey}`;
      let g = grids.get(k);
      if (g === undefined) {
        g = { cameraId, presetKey, period, dogKey, grid: createHeatGrid(), samples: 0 };
        grids.set(k, g);
      }
      return g;
    };
    const periodAt = (ts: number): Period | null => {
      for (const p of periods) if (ts >= p.iv.start && ts < p.iv.end) return p.period;
      return null;
    };

    let placed = 0;
    for (const t of trackRows) {
      const keys = gridKeys(t.class, t.dogKey === null ? null : Number(t.dogKey));
      const presetKey = t.presetId ?? 0;
      const samples = tx
        .select({
          ts: trackSamples.tsMs,
          x: trackSamples.x,
          y: trackSamples.y,
          w: trackSamples.w,
          h: trackSamples.h,
        })
        .from(trackSamples)
        .where(
          and(
            eq(trackSamples.trackId, t.id),
            gte(trackSamples.tsMs, range.start),
            lt(trackSamples.tsMs, range.end),
          ),
        )
        .all();
      for (const s of samples) {
        const period = periodAt(s.ts);
        if (period === null) continue;
        let counted = false;
        for (const dogKey of keys) {
          const g = gridFor(t.cameraId, presetKey, period, dogKey);
          if (accumulateHeat(g.grid, s)) {
            g.samples += 1;
            counted = true;
          }
        }
        if (counted) placed += 1;
      }
    }

    tx.delete(heatGrid).where(eq(heatGrid.day, day)).run();
    const rows = [...grids.values()]
      .filter((g) => g.samples > 0)
      .map((g) => ({
        cameraId: g.cameraId,
        presetKey: g.presetKey,
        day,
        period: g.period,
        dogKey: g.dogKey,
        cols: HEAT_COLS,
        rows: HEAT_ROWS,
        samples: g.samples,
        cells: encodeHeat(g.grid),
        builtMs: ctx.nowMs,
      }));
    for (let i = 0; i < rows.length; i += INSERT_ROWS) {
      tx.insert(heatGrid)
        .values(rows.slice(i, i + INSERT_ROWS))
        .run();
    }
    return { day, skipped: false, rows: rows.length, samples: placed, range };
  });
}

// Rollup guard for the analytics and audio prune (phase 5 design-7 C3, rule P3): raw rows of a
// local day that still waits in rollup_dirty for its statistics rebuild are not pruned, so the
// rebuild reads complete data. The prune cutoffs are clamped to the start of the oldest dirty
// day; once the stats runner has rebuilt it (and deleted its row) the next prune catches up.
import { type Db, rollupDirty, settings } from "@doggodash/db";
import { asc, eq, lt } from "drizzle-orm";
import type { Conn } from "../activity/derive.js";
import { type DayKey, isDayKey } from "../stats/time.js";

/** The prune cutoff after the hold-back: never later than the oldest dirty day's start. */
export function holdBackCutoff(cutoffMs: number, oldestDirtyDayStartMs: number | null): number {
  return oldestDirtyDayStartMs === null ? cutoffMs : Math.min(cutoffMs, oldestDirtyDayStartMs);
}

export interface StatsHoldBack {
  /** The oldest local day waiting for a rebuild. */
  day: DayKey;
  /** Its first instant in the stats time zone. */
  startMs: number;
}

/**
 * A dirty day waits at most this long for its rebuild before the prune stops holding back for it
 * (review F8): a day whose build keeps failing would otherwise keep every sample and track after
 * its start forever. The stats runner rebuilds dirty days within minutes and nightly.
 */
export const HOLD_BACK_MAX_AGE_MS = 48 * 60 * 60_000;

/** Bounds the hold-back: rows first marked before `nowMs - maxAgeMs` are stale, not waited for. */
export interface HoldBackBound {
  nowMs: number;
  /** Default HOLD_BACK_MAX_AGE_MS. */
  maxAgeMs?: number;
}

/**
 * The oldest valid day in rollup_dirty with its local start (`dayStart` converts a day in the
 * stats time zone), or null when nothing waits for a rebuild. With `bound`, a day first marked
 * longer ago than the bound is skipped (staleDirtyDays lists those).
 */
export function statsHoldBack(
  db: Db,
  dayStart: (day: DayKey) => number,
  bound?: HoldBackBound,
): StatsHoldBack | null {
  const rows = db
    .select({ day: rollupDirty.day, firstMarkedMs: rollupDirty.firstMarkedMs })
    .from(rollupDirty)
    .orderBy(asc(rollupDirty.day))
    .all();
  const staleBefore = bound ? bound.nowMs - (bound.maxAgeMs ?? HOLD_BACK_MAX_AGE_MS) : null;
  // The CHECK only guards the shape (a GLOB): skip a day that is not a real calendar day.
  for (const { day, firstMarkedMs } of rows) {
    if (staleBefore !== null && firstMarkedMs < staleBefore) continue;
    if (isDayKey(day)) return { day, startMs: dayStart(day) };
  }
  return null;
}

/** Valid dirty days first marked longer than the bound ago (oldest day first). */
export function staleDirtyDays(db: Db, bound: HoldBackBound): DayKey[] {
  const staleBefore = bound.nowMs - (bound.maxAgeMs ?? HOLD_BACK_MAX_AGE_MS);
  return db
    .select({ day: rollupDirty.day })
    .from(rollupDirty)
    .where(lt(rollupDirty.firstMarkedMs, staleBefore))
    .orderBy(asc(rollupDirty.day))
    .all()
    .map((r) => r.day)
    .filter((day): day is DayKey => isDayKey(day));
}

// ---------------------------------------------------------------------------------------------
// Pruned-through watermark (review F1): what the prune actually deleted, per statistics source.

/** settings row (outside the settings leaves, like identity.galleryRev) holding the watermark. */
export const PRUNED_THROUGH_KEY = "stats.prunedThrough";

/**
 * Per source, the latest cutoff a prune has applied (ms): rows that ended before it may be gone,
 * so nothing before it is complete. A source the prune never cut is missing. Only ever moves
 * later (max with the stored value), also when retention is raised afterwards: what was deleted
 * stays deleted.
 */
export interface PrunedThrough {
  /** tracks (activity, quality; their samples and segments cascade). */
  tracks?: number;
  /** track_samples (heat). */
  samples?: number;
  /** analytics_coverage. */
  analysed?: number;
  /** bark_episodes. */
  barks?: number;
  /** audio_coverage. */
  listening?: number;
}

const PRUNED_SOURCES = ["tracks", "samples", "analysed", "barks", "listening"] as const;

/** The stored watermark; a missing or malformed row (or field) reads as "never pruned". */
export function readPrunedThrough(db: Conn): PrunedThrough {
  const row = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, PRUNED_THROUGH_KEY))
    .get();
  if (!row) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return {};
  }
  const out: PrunedThrough = {};
  if (parsed === null || typeof parsed !== "object") return out;
  for (const key of PRUNED_SOURCES) {
    const v = (parsed as Record<string, unknown>)[key];
    if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

/**
 * Moves the watermark to the given cutoffs (max with the stored ones) and returns it. Called by
 * the prunes BEFORE they delete: a crash mid-prune then over-states what is gone (the stats
 * carry those days over) instead of under-stating it (a rebuild would erase them).
 */
export function advancePrunedThrough(
  db: Conn,
  cutoffs: PrunedThrough,
  nowMs: number,
): PrunedThrough {
  const current = readPrunedThrough(db);
  const next: PrunedThrough = { ...current };
  let changed = false;
  for (const key of PRUNED_SOURCES) {
    const v = cutoffs[key];
    if (v === undefined || !Number.isFinite(v)) continue;
    if (current[key] === undefined || v > (current[key] as number)) {
      next[key] = v;
      changed = true;
    }
  }
  if (!changed) return current;
  const value = JSON.stringify(next);
  db.insert(settings)
    .values({ key: PRUNED_THROUGH_KEY, value, updatedMs: nowMs })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedMs: nowMs } })
    .run();
  return next;
}

// Recording facts per camera and local day (docs/summaries-design.md 1.2): the storage page's
// "Recording activity" card. Each day is ranked on its own (a dog-span table scoped to the day,
// statements of RANK_CHUNK_MS that yield in between), and a closed day is cached for
// DAYS_CACHE_TTL_MS keyed by (day, camera filter, the settings the rank depends on); today is
// never cached.
import type { DbHandle } from "@doggodash/db";
import {
  type RecordingActivityDay,
  type RecordingActivityDays,
  resolveRetentionSettings,
  type Settings,
} from "@doggodash/shared";
import { tierName } from "../retention/tiers.js";
import { addDays, type DayKey, dayBounds, localDayOf } from "../stats/time.js";
import { classTotals, forEachRankedSegment } from "./recording.js";

export const DAYS_CACHE_TTL_MS = 10 * 60_000;
/** Cached closed days at most (31 days x a few camera filters). */
const DAYS_CACHE_MAX = 512;

interface CacheEntry {
  atMs: number;
  rows: RecordingActivityDay[];
}

/** Closed days already computed, per (day, camera filter, rank settings). */
export class RecordingDaysCache {
  private readonly entries = new Map<string, CacheEntry>();

  get(key: string, nowMs: number): RecordingActivityDay[] | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (nowMs < entry.atMs || nowMs - entry.atMs >= DAYS_CACHE_TTL_MS) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.rows;
  }

  set(key: string, nowMs: number, rows: RecordingActivityDay[]): void {
    this.entries.delete(key);
    // Insertion order is age order: drop the oldest entries.
    for (const k of this.entries.keys()) {
      if (this.entries.size < DAYS_CACHE_MAX) break;
      this.entries.delete(k);
    }
    this.entries.set(key, { atMs: nowMs, rows });
  }

  get size(): number {
    return this.entries.size;
  }
}

/** What a segment's rank depends on besides its rows (rankParams without the clock). */
function settingsKey(settings: Settings): string {
  const { analytics } = settings;
  return JSON.stringify([
    resolveRetentionSettings(settings),
    analytics.protectedClasses,
    analytics.eventRetentionDays,
    analytics.audio.protectBarkFootage,
  ]);
}

const emptyDay = (day: DayKey, cameraId: string): RecordingActivityDay => ({
  day,
  cameraId,
  recordedMs: 0,
  analysedMs: 0,
  motionMs: 0,
  dogMs: 0,
  personMs: 0,
  barkMs: 0,
  unsummarisedMs: 0,
  tierMs: { quiet: 0, motion: 0, active: 0, dog: 0, pinned: 0 },
});

/** One local day: a row per camera with segments starting in it, by camera id. */
async function oneDay(
  handle: DbHandle,
  settings: Settings,
  nowMs: number,
  day: DayKey,
  tz: string,
  cameraId: string | null,
): Promise<RecordingActivityDay[]> {
  const { startMs, endMs } = dayBounds(day, tz);
  const byCamera = new Map<string, RecordingActivityDay>();
  await forEachRankedSegment(
    handle,
    settings,
    nowMs,
    { cameraId, fromMs: startMs, toMs: endMs },
    (rows) => {
      for (const row of rows) {
        if (row.startMs < startMs) continue; // the previous day's
        let out = byCamera.get(row.cameraId);
        if (out === undefined) {
          out = emptyDay(day, row.cameraId);
          byCamera.set(row.cameraId, out);
        }
        const ms = row.endMs - row.startMs;
        const totals = classTotals(row.classes);
        out.recordedMs += ms;
        out.analysedMs += row.analysedMs;
        out.motionMs += row.motionMs;
        out.dogMs += totals.dogMs;
        out.personMs += totals.personMs;
        out.barkMs += row.barkMs;
        if (!row.summarised) out.unsummarisedMs += ms;
        out.tierMs[tierName(row.rank)] += ms;
      }
    },
  );
  return [...byCamera.values()].sort((a, b) => a.cameraId.localeCompare(b.cameraId));
}

/** GET /api/summaries/recording-days: the last `days` local days up to today, oldest first. */
export async function recordingDays(
  handle: DbHandle,
  settings: Settings,
  nowMs: number,
  q: { days: number; cameraId?: string | undefined },
  tz: string,
  cache?: RecordingDaysCache,
): Promise<RecordingActivityDays> {
  const today = localDayOf(nowMs, tz);
  const cameraId = q.cameraId ?? null;
  const key = settingsKey(settings);
  const out: RecordingActivityDay[] = [];
  for (let i = q.days - 1; i >= 0; i--) {
    const day = addDays(today, -i);
    const closed = dayBounds(day, tz).endMs <= nowMs;
    const cacheKey = `${tz}\u0000${day}\u0000${cameraId ?? "*"}\u0000${key}`;
    let rows = closed ? cache?.get(cacheKey, nowMs) : undefined;
    if (rows === undefined) {
      rows = await oneDay(handle, settings, nowMs, day, tz, cameraId);
      if (closed) cache?.set(cacheKey, nowMs, rows);
    }
    out.push(...rows);
  }
  return { timezone: tz, days: out };
}

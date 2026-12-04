// Storage usage and projection (design-2): bytes per camera per UTC day, GB/day as the mean of
// the last 7 complete UTC days, days of footage the volume holds at that rate, and the free-space
// threshold the guard keeps. The math is pure; the queries read recording_segments only.
import { statfs } from "node:fs/promises";
import { cameras, type Db, recordingSegments } from "@doggodash/db";
import type { Settings } from "@doggodash/shared";
import { and, asc, gte, lt, sql } from "drizzle-orm";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const GIB = 1024 ** 3;
/** gbPerDay7d is in decimal GB, like disk sizes in Finder. */
export const GB = 1e9;
/** Complete UTC days averaged for the daily rate. */
export const RATE_WINDOW_DAYS = 7;

export interface VolumeSpace {
  totalBytes: number;
  /** Bytes available to this (unprivileged) process. */
  freeBytes: number;
}

/** statfs of the volume holding `path`; injectable so tests can fake a nearly full disk. */
export type StatfsFn = (path: string) => Promise<VolumeSpace>;

export const nodeStatfs: StatfsFn = async (path) => {
  const s = await statfs(path);
  return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
};

/** YYYY-MM-DD of a UTC instant. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Start of the UTC day containing `ms`. */
export function utcDayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** The guard keeps at least max(min_free_gib, min_free_percent of the volume) free. */
export function freeThresholdBytes(
  settings: Pick<Settings, "minFreeGib" | "minFreePercent">,
  totalBytes: number | null,
): number {
  const absolute = settings.minFreeGib * GIB;
  const relative = totalBytes === null ? 0 : (settings.minFreePercent / 100) * totalBytes;
  return Math.ceil(Math.max(absolute, relative));
}

/**
 * Mean bytes per day over complete days that have footage. Days without any footage (before the
 * camera was added, or the server was down all day) are left out instead of counted as 0, so a
 * new install or an outage does not understate the rate the volume has to absorb.
 */
export function meanDailyBytes(dayBytes: readonly number[]): number {
  const recorded = dayBytes.filter((b) => b > 0);
  if (recorded.length === 0) return 0;
  return recorded.reduce((sum, b) => sum + b, 0) / recorded.length;
}

/**
 * Days of footage the volume holds at `dailyBytes`: everything above the guard threshold, counting
 * the footage already on it. Null until there is a rate or when the volume cannot be read.
 */
export function projectedDaysLeft(input: {
  usedBytes: number;
  freeBytes: number | null;
  thresholdBytes: number;
  dailyBytes: number;
}): number | null {
  if (input.freeBytes === null || input.dailyBytes <= 0) return null;
  const usable = input.usedBytes + input.freeBytes - input.thresholdBytes;
  return Math.max(0, Math.round((usable / input.dailyBytes) * 10) / 10);
}

/** Footage the volume settles at once retention deletes as fast as the cameras record. */
export function steadyStateBytes(retentionDays: number, dailyBytes: number): number {
  return Math.round(retentionDays * dailyBytes);
}

export interface DailyUsage {
  day: string;
  cameraId: string;
  bytes: number;
}

/** Bytes per camera per UTC day (by segment start) for segments starting in [fromMs, toMs). */
export function dailyUsage(db: Db, fromMs: number, toMs: number): DailyUsage[] {
  const day = sql<string>`strftime('%Y-%m-%d', ${recordingSegments.startMs} / 1000, 'unixepoch')`;
  return db
    .select({
      day,
      cameraId: recordingSegments.cameraId,
      bytes: sql<number>`coalesce(sum(${recordingSegments.bytes}), 0)`,
    })
    .from(recordingSegments)
    .where(and(gte(recordingSegments.startMs, fromMs), lt(recordingSegments.startMs, toMs)))
    .groupBy(day, recordingSegments.cameraId)
    .orderBy(asc(day), asc(recordingSegments.cameraId))
    .all();
}

export interface CameraUsage {
  cameraId: string;
  bytes: number;
  oldestMs: number | null;
  /** Mean of the last 7 complete UTC days, in decimal GB. */
  gbPerDay7d: number;
  /** The same rate in bytes (for the projection). */
  dailyBytes: number;
}

/**
 * Footage per camera: every camera that is not archived, plus archived ones that still have
 * footage, in sort order.
 */
export function cameraUsage(db: Db, nowMs: number): CameraUsage[] {
  const totals = db
    .select({
      cameraId: recordingSegments.cameraId,
      bytes: sql<number>`coalesce(sum(${recordingSegments.bytes}), 0)`,
      oldestMs: sql<number | null>`min(${recordingSegments.startMs})`,
    })
    .from(recordingSegments)
    .groupBy(recordingSegments.cameraId)
    .all();
  const byCamera = new Map(totals.map((t) => [t.cameraId, t]));
  const todayStart = utcDayStart(nowMs);
  const window = dailyUsage(db, todayStart - RATE_WINDOW_DAYS * DAY_MS, todayStart);
  const rows = db
    .select({ id: cameras.id, archivedMs: cameras.archivedMs })
    .from(cameras)
    .orderBy(asc(cameras.sortOrder), asc(cameras.id))
    .all();
  const out: CameraUsage[] = [];
  for (const row of rows) {
    const total = byCamera.get(row.id);
    const bytes = total?.bytes ?? 0;
    if (row.archivedMs !== null && bytes === 0) continue;
    const daily = meanDailyBytes(window.filter((d) => d.cameraId === row.id).map((d) => d.bytes));
    out.push({
      cameraId: row.id,
      bytes,
      oldestMs: total?.oldestMs ?? null,
      gbPerDay7d: Math.round((daily / GB) * 1000) / 1000,
      dailyBytes: daily,
    });
  }
  return out;
}

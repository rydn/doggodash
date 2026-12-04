// Recording index queries for the timeline, the calendar and seeking. Pure over the database:
// no file access here.
import { cameras, type Db, recordingSegments } from "@doggodash/db";
import type { AtResponse, Gap, RecordingDay, Timeline } from "@doggodash/shared";
import { and, asc, desc, eq, gt, gte, lt, lte, sql } from "drizzle-orm";

/** A hole between consecutive segments longer than this is a gap (design-2: splits are exact). */
export const GAP_THRESHOLD_MS = 2000;

/** No segment is longer than this (they are 60 s +/- a keyframe interval). */
export const MAX_SEGMENT_MS = 60 * 60 * 1000;

export interface SegmentRow {
  id: number;
  cameraId: string;
  streamKind: "main" | "sub";
  /** Relative to the recordings dir. */
  path: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  bytes: number;
  hasGap: boolean;
}

const segmentColumns = {
  id: recordingSegments.id,
  cameraId: recordingSegments.cameraId,
  streamKind: recordingSegments.streamKind,
  path: recordingSegments.path,
  startMs: recordingSegments.startMs,
  endMs: recordingSegments.endMs,
  durationMs: recordingSegments.durationMs,
  bytes: recordingSegments.bytes,
  hasGap: recordingSegments.hasGap,
};

/** True when the camera has a row (archived cameras too: their footage stays playable). */
export function cameraExists(db: Db, cameraId: string): boolean {
  return (
    db.select({ id: cameras.id }).from(cameras).where(eq(cameras.id, cameraId)).get() !== undefined
  );
}

/** Segments of a camera that overlap [fromMs, toMs), oldest first. */
export function segmentsInRange(
  db: Db,
  cameraId: string,
  fromMs: number,
  toMs: number,
): SegmentRow[] {
  return db
    .select(segmentColumns)
    .from(recordingSegments)
    .where(
      and(
        eq(recordingSegments.cameraId, cameraId),
        lt(recordingSegments.startMs, toMs),
        gt(recordingSegments.endMs, fromMs),
      ),
    )
    .orderBy(asc(recordingSegments.startMs), asc(recordingSegments.id))
    .all();
}

export function segmentById(db: Db, id: number): SegmentRow | undefined {
  return db
    .select(segmentColumns)
    .from(recordingSegments)
    .where(eq(recordingSegments.id, id))
    .get();
}

/**
 * Gaps in [fromMs, toMs) given the segments overlapping it (sorted by start): holes longer than
 * GAP_THRESHOLD_MS between consecutive segments, plus the edges. The end edge stops at `nowMs`
 * so the future is not reported as missing footage.
 */
export function computeGaps(
  segments: readonly Pick<SegmentRow, "startMs" | "endMs">[],
  fromMs: number,
  toMs: number,
  nowMs: number,
): Gap[] {
  const end = Math.min(toMs, Math.max(nowMs, fromMs));
  const gaps: Gap[] = [];
  let covered = fromMs;
  for (const seg of segments) {
    if (seg.startMs >= end) break;
    if (seg.startMs - covered > GAP_THRESHOLD_MS)
      gaps.push({ startMs: covered, endMs: seg.startMs });
    covered = Math.max(covered, seg.endMs);
  }
  if (end - covered > GAP_THRESHOLD_MS) gaps.push({ startMs: covered, endMs: end });
  return gaps;
}

export function timeline(
  db: Db,
  cameraId: string,
  fromMs: number,
  toMs: number,
  nowMs: number,
): Timeline {
  const rows = segmentsInRange(db, cameraId, fromMs, toMs);
  return {
    segments: rows.map((r) => ({
      id: r.id,
      startMs: r.startMs,
      endMs: r.endMs,
      stream: r.streamKind,
      hasGap: r.hasGap,
    })),
    gaps: computeGaps(rows, fromMs, toMs, nowMs),
  };
}

/** Bytes and recorded time per UTC day (by segment start) for segments starting in [from, to). */
export function recordingDays(
  db: Db,
  cameraId: string,
  fromMs: number,
  toMs: number,
): RecordingDay[] {
  const day = sql<string>`strftime('%Y-%m-%d', ${recordingSegments.startMs} / 1000, 'unixepoch')`;
  return db
    .select({
      day,
      bytes: sql<number>`coalesce(sum(${recordingSegments.bytes}), 0)`,
      recordedMs: sql<number>`coalesce(sum(${recordingSegments.durationMs}), 0)`,
    })
    .from(recordingSegments)
    .where(
      and(
        eq(recordingSegments.cameraId, cameraId),
        gte(recordingSegments.startMs, fromMs),
        lt(recordingSegments.startMs, toMs),
      ),
    )
    .groupBy(day)
    .orderBy(day)
    .all();
}

export type AtResult = { found: AtResponse } | { found: null; nextStartMs: number | null };

/** The segment that contains `t` (the latest-starting one if they overlap), or the next start. */
export function resolveAt(db: Db, cameraId: string, t: number): AtResult {
  const hit = db
    .select({ id: recordingSegments.id, startMs: recordingSegments.startMs })
    .from(recordingSegments)
    .where(
      and(
        eq(recordingSegments.cameraId, cameraId),
        lte(recordingSegments.startMs, t),
        // Bounds the index scan; segments are ~60 s.
        gte(recordingSegments.startMs, t - MAX_SEGMENT_MS),
        gt(recordingSegments.endMs, t),
      ),
    )
    .orderBy(desc(recordingSegments.startMs))
    .limit(1)
    .get();
  if (hit) return { found: { segmentId: hit.id, offsetMs: t - hit.startMs } };
  const next = db
    .select({ startMs: recordingSegments.startMs })
    .from(recordingSegments)
    .where(and(eq(recordingSegments.cameraId, cameraId), gt(recordingSegments.startMs, t)))
    .orderBy(asc(recordingSegments.startMs))
    .limit(1)
    .get();
  return { found: null, nextStartMs: next?.startMs ?? null };
}

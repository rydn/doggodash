// Motion from the daemon (phase 6 design section 1.4): spooled `motion` messages are 10 s buckets
// with activity. Ingest stores them as motion_spans, merging a bucket into the span of the same
// camera it continues (or precedes), up to MOTION_SPAN_MAX_MS per span so lookups by start stay
// bounded. The retention summariser (retention/summarise.ts) reads them; a bucket that arrives
// after its segment was summarised (spool replay) deletes that segment's facts so they are
// computed again (review R9). The analytics prune drops spans with trackRetentionDays.
import { cameras, type DbHandle, motionSpans, segmentActivity } from "@doggodash/db";
import type { MotionStatus } from "@doggodash/shared";
import type { Motion } from "@doggodash/shared/daemon";
import { and, desc, eq, gt, gte, lt } from "drizzle-orm";
import { MAX_SEGMENT_MS } from "../playback/timeline.js";

/** A merged span never grows past this; lookups scan back this far from a window's start. */
export const MOTION_SPAN_MAX_MS = 60 * 60_000;
/** analytics status: no motion bucket in this long while analysing is "no_data". */
export const MOTION_NO_DATA_MS = 60 * 60_000;

type Tx = Parameters<Parameters<DbHandle["db"]["transaction"]>[0]>[0];

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/**
 * Store one motion bucket (inside the ingest transaction). Returns false when it was skipped:
 * unknown camera, an empty or inverted window, or a window an existing span already covers.
 */
export function ingestMotion(tx: Tx, body: Motion): boolean {
  const { cameraId, startMs, endMs } = body;
  if (!(endMs > startMs)) return false;
  const known = tx.select({ id: cameras.id }).from(cameras).where(eq(cameras.id, cameraId)).get();
  if (known === undefined) return false;
  const activeMs = Math.min(Math.max(0, Math.round(body.activeMs)), endMs - startMs);
  const peak = clamp01(body.peak);
  const s = motionSpans;
  // A replayed or overlapping bucket must not count twice.
  const overlapping = tx
    .select({ id: s.id, startMs: s.startMs, endMs: s.endMs })
    .from(s)
    .where(
      and(
        eq(s.cameraId, cameraId),
        gt(s.startMs, startMs - MOTION_SPAN_MAX_MS - 1),
        lt(s.startMs, endMs),
        gt(s.endMs, startMs),
      ),
    )
    .all();
  if (overlapping.length > 0) return false;
  // Facts the summariser already wrote for segments this bucket overlaps are stale now.
  const a = segmentActivity;
  tx.delete(a)
    .where(
      and(
        eq(a.cameraId, cameraId),
        gte(a.startMs, startMs - MAX_SEGMENT_MS),
        lt(a.startMs, endMs),
        gt(a.endMs, startMs),
      ),
    )
    .run();
  const merge = (span: typeof s.$inferSelect, from: number, to: number) => {
    tx.update(s)
      .set({
        startMs: from,
        endMs: to,
        activeMs: Math.min(span.activeMs + activeMs, to - from),
        peak: Math.max(span.peak, peak),
      })
      .where(eq(s.id, span.id))
      .run();
  };
  // Continues a span (the usual case)...
  const before = tx
    .select()
    .from(s)
    .where(and(eq(s.cameraId, cameraId), eq(s.endMs, startMs)))
    .orderBy(desc(s.startMs))
    .get();
  if (before !== undefined && endMs - before.startMs <= MOTION_SPAN_MAX_MS) {
    merge(before, before.startMs, endMs);
    return true;
  }
  // ...or precedes one (a replay out of order).
  const after = tx
    .select()
    .from(s)
    .where(and(eq(s.cameraId, cameraId), eq(s.startMs, endMs)))
    .get();
  if (after !== undefined && after.endMs - startMs <= MOTION_SPAN_MAX_MS) {
    merge(after, startMs, after.endMs);
    return true;
  }
  tx.insert(s).values({ cameraId, startMs, endMs, activeMs, peak }).run();
  return true;
}

/** End of the camera's latest motion span, or null. */
export function lastMotionMs(db: DbHandle, cameraId: string): number | null {
  const row = db.db
    .select({ endMs: motionSpans.endMs })
    .from(motionSpans)
    .where(eq(motionSpans.cameraId, cameraId))
    .orderBy(desc(motionSpans.startMs))
    .get();
  return row?.endMs ?? null;
}

/**
 * The analytics status `motion` entry of a camera: no_data when the daemon has been analysing
 * it for MOTION_NO_DATA_MS (`analysingSinceMs`) without a motion bucket in that time.
 */
export function motionStatus(
  db: DbHandle,
  cameraId: string,
  nowMs: number,
  analysingSinceMs: number | null,
): MotionStatus {
  const last = lastMotionMs(db, cameraId);
  const silent =
    analysingSinceMs !== null &&
    nowMs - analysingSinceMs >= MOTION_NO_DATA_MS &&
    (last === null || nowMs - last >= MOTION_NO_DATA_MS);
  return { state: silent ? "no_data" : "ok", lastMotionMs: last };
}

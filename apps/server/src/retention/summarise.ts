// Retention summariser (phase 6 design section 1.3): raw facts per closed recording segment, once,
// into segment_activity, so the tiers (tiers.ts) still know what happened in a segment after
// track_samples are pruned. Every SUMMARISE_INTERVAL_MS it describes up to a batch of segments,
// oldest first, that ended more than SUMMARISE_DELAY_MS ago, have no row (or a row of an older
// SUMMARISER_VERSION) and that no open track overlaps (tracks are split at 6 h and stale ones are
// closed, so at most that late; an orphaned open track blocks for TRACK_LOOKBACK_MS at most).
//
// Facts: analysed_ms (overlap with analytics_coverage 'analysing' since the camera's first motion
// span: before that the daemon sent no motion at all (pre-phase-6 footage), so "no motion" is
// unknown there, which ranks as motion, never quiet; review R3), motion_ms and motion_peak
// (motion_spans, active time spread evenly over the span), classes {class: {seenMs, movingMs}}
// (tracks overlapping the segment; moving share from its samples in the window with
// stationary = 0, or from the track's moving/stationary totals once the samples are gone; a
// track with neither counts as moving: unknown is safe), bark_ms (bark episodes not rejected).
//
// Late data (review R9): a motion bucket that arrives after its segment was described deletes the
// segment's row at ingest (analytics/motion.ts); a track ingested after the row was computed
// (spool replay, Node was down) deletes the rows it overlaps here, before each batch. Either way
// the segment is described again (and ranks as unknown, i.e. motion, until then).
import type { DbHandle } from "@doggodash/db";
import { MOTION_SPAN_MAX_MS } from "../analytics/motion.js";
import { TRACK_LOOKBACK_MS } from "../analytics/retention-policy.js";
import { MAX_SEGMENT_MS } from "../playback/timeline.js";

/** 2: analysed time counts only since the camera's first motion span (review R3). */
export const SUMMARISER_VERSION = 2;
export const SUMMARISE_INTERVAL_MS = 60_000;
/** A segment is described once it ended this long ago (late spooled messages). */
export const SUMMARISE_DELAY_MS = 2 * 60_000;
export const SUMMARISE_BATCH = 500;

interface SegmentWindow {
  id: number;
  cameraId: string;
  startMs: number;
  endMs: number;
}

export interface SegmentFacts {
  segmentId: number;
  cameraId: string;
  startMs: number;
  endMs: number;
  analysedMs: number;
  motionMs: number;
  motionPeak: number;
  classes: Record<string, { seenMs: number; movingMs: number }>;
  barkMs: number;
}

// recording_segments_end serves the order; segment_activity's PK the join.
const PENDING_SQL = `SELECT s.id AS id, s.camera_id AS cameraId, s.start_ms AS startMs,
       s.end_ms AS endMs
  FROM recording_segments s LEFT JOIN segment_activity a ON a.segment_id = s.id
 WHERE s.end_ms < @closedBefore
   AND (a.segment_id IS NULL OR a.version < @version)
   AND NOT EXISTS (SELECT 1 FROM tracks t
     WHERE t.camera_id = s.camera_id AND t.end_ms IS NULL
       AND t.start_ms <= s.end_ms AND t.start_ms >= s.end_ms - @lookbackMs)
 ORDER BY s.end_ms ASC, s.id ASC
 LIMIT @limit`;

const BACKLOG_SQL = `SELECT count(*) AS n
  FROM recording_segments s LEFT JOIN segment_activity a ON a.segment_id = s.id
 WHERE s.end_ms < @closedBefore AND (a.segment_id IS NULL OR a.version < @version)`;

const overlap = (aStart: number, aEnd: number, bStart: number, bEnd: number) =>
  Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));

/** Segments waiting for facts (the storage summary's summariserBacklog). */
export function summariserBacklog(db: DbHandle, nowMs: number): number {
  const row = db.sqlite
    .prepare(BACKLOG_SQL)
    .get({ closedBefore: nowMs - SUMMARISE_DELAY_MS, version: SUMMARISER_VERSION }) as {
    n: number;
  };
  return row.n;
}

/** The facts of one segment (read-only). */
export function segmentFacts(db: DbHandle, segment: SegmentWindow): SegmentFacts {
  const { sqlite } = db;
  const { id, cameraId, startMs, endMs } = segment;
  const duration = Math.max(0, endMs - startMs);
  const clampMs = (v: number) => Math.min(duration, Math.max(0, Math.round(v)));

  // Motion is measured from the camera's first motion span on (motion_spans_camera_start).
  const { motionSince } = sqlite
    .prepare("SELECT min(start_ms) AS motionSince FROM motion_spans WHERE camera_id = ?")
    .get(cameraId) as { motionSince: number | null };
  const measuredFrom = Math.max(startMs, motionSince ?? endMs);
  const coverage = sqlite
    .prepare(
      `SELECT start_ms AS startMs, end_ms AS endMs FROM analytics_coverage
        WHERE camera_id = ? AND state = 'analysing' AND end_ms > ? AND start_ms < ?`,
    )
    .all(cameraId, measuredFrom, endMs) as { startMs: number; endMs: number }[];
  const analysedMs = clampMs(
    coverage.reduce((sum, c) => sum + overlap(c.startMs, c.endMs, measuredFrom, endMs), 0),
  );

  const spans = sqlite
    .prepare(
      `SELECT start_ms AS startMs, end_ms AS endMs, active_ms AS activeMs, peak FROM motion_spans
        WHERE camera_id = ? AND start_ms >= ? AND start_ms < ? AND end_ms > ?`,
    )
    .all(cameraId, startMs - MOTION_SPAN_MAX_MS, endMs, startMs) as {
    startMs: number;
    endMs: number;
    activeMs: number;
    peak: number;
  }[];
  let motion = 0;
  let motionPeak = 0;
  for (const span of spans) {
    const share = overlap(span.startMs, span.endMs, startMs, endMs) / (span.endMs - span.startMs);
    if (share <= 0) continue;
    motion += span.activeMs * share;
    motionPeak = Math.max(motionPeak, span.peak);
  }
  // Any overlapping activity is at least 1 ms, so a short burst still counts.
  const motionMs = spans.some((s) => s.activeMs > 0) ? Math.max(1, clampMs(motion)) : 0;

  const trackRows = sqlite
    .prepare(
      `SELECT id, class, start_ms AS startMs, coalesce(end_ms, last_seen_ms) AS endMs,
              moving_ms AS movingMs, stationary_ms AS stationaryMs
         FROM tracks
        WHERE camera_id = ? AND start_ms >= ? AND start_ms <= ?
          AND coalesce(end_ms, last_seen_ms) >= ?`,
    )
    .all(cameraId, startMs - TRACK_LOOKBACK_MS, endMs, startMs) as {
    id: number;
    class: string;
    startMs: number;
    endMs: number;
    movingMs: number;
    stationaryMs: number;
  }[];
  const samplesOf = sqlite.prepare(
    `SELECT count(*) AS n, coalesce(sum(stationary = 0), 0) AS moving FROM track_samples
      WHERE track_id = ? AND ts_ms >= ? AND ts_ms <= ?`,
  );
  const classes: SegmentFacts["classes"] = {};
  for (const track of trackRows) {
    // A track seen at one instant inside the segment still counts as 1 ms.
    const seenMs = clampMs(Math.max(1, overlap(track.startMs, track.endMs, startMs, endMs)));
    const samples = samplesOf.get(track.id, startMs, endMs) as { n: number; moving: number };
    let movingMs: number;
    if (samples.n > 0) {
      movingMs = samples.moving > 0 ? Math.max(1, (seenMs * samples.moving) / samples.n) : 0;
    } else if (track.movingMs + track.stationaryMs > 0) {
      const share = track.movingMs / (track.movingMs + track.stationaryMs);
      movingMs = share > 0 ? Math.max(1, seenMs * share) : 0;
    } else {
      movingMs = seenMs;
    }
    const entry = classes[track.class] ?? { seenMs: 0, movingMs: 0 };
    entry.seenMs = clampMs(entry.seenMs + seenMs);
    entry.movingMs = Math.min(entry.seenMs, clampMs(entry.movingMs + movingMs));
    classes[track.class] = entry;
  }

  const barks = sqlite
    .prepare(
      `SELECT start_ms AS startMs, coalesce(end_ms, start_ms) AS endMs FROM bark_episodes
        WHERE camera_id = ? AND start_ms >= ? AND start_ms <= ?
          AND coalesce(end_ms, start_ms) >= ? AND review <> 'rejected'`,
    )
    .all(cameraId, startMs - TRACK_LOOKBACK_MS, endMs, startMs) as {
    startMs: number;
    endMs: number;
  }[];
  const barkMs =
    barks.length === 0
      ? 0
      : clampMs(
          Math.max(
            1,
            barks.reduce((sum, b) => sum + overlap(b.startMs, b.endMs, startMs, endMs), 0),
          ),
        );

  return {
    segmentId: id,
    cameraId,
    startMs,
    endMs,
    analysedMs,
    motionMs,
    motionPeak: Math.min(1, Math.max(0, motionPeak)),
    classes,
    barkMs,
  };
}

export interface SummariseResult {
  summarised: number;
  /** More segments were waiting than one batch. */
  more: boolean;
}

/** Tracks a first re-check looks back over (no watermark yet, e.g. after a restart). */
export const RECHECK_TRACKS = 5000;

/** Where the late-track re-check continues; keep one per database across batches. */
export interface SummariseState {
  /** Tracks up to this id were checked; null: not yet. */
  afterTrackId: number | null;
}

/**
 * Delete the facts of segments a track overlaps that was ingested after they were computed (a
 * spooled track replayed late), so the batch describes them again. Checks tracks newer than
 * `state.afterTrackId` (ids only grow) and moves it on.
 */
function forgetStaleFacts(db: DbHandle, state: SummariseState): number {
  const { sqlite } = db;
  const { maxId } = sqlite.prepare("SELECT max(id) AS maxId FROM tracks").get() as {
    maxId: number | null;
  };
  if (maxId === null) return 0;
  const after = state.afterTrackId ?? maxId - RECHECK_TRACKS;
  state.afterTrackId = maxId;
  if (after >= maxId) return 0;
  // segment_activity_camera_start bounds the join; the PK (id) range the tracks.
  return sqlite
    .prepare(
      `DELETE FROM segment_activity WHERE segment_id IN (
         SELECT a.segment_id FROM tracks t JOIN segment_activity a
             ON a.camera_id = t.camera_id
            AND a.start_ms >= t.start_ms - @maxSegmentMs
            AND a.start_ms <= coalesce(t.end_ms, t.last_seen_ms)
            AND a.end_ms >= t.start_ms
          WHERE t.id > @after AND t.id <= @maxId AND a.computed_ms < t.created_ms)`,
    )
    .run({ after, maxId, maxSegmentMs: MAX_SEGMENT_MS }).changes;
}

/**
 * Describe up to `limit` pending segments in one transaction (after forgetting the facts late
 * tracks made stale; `state` carries the re-check's watermark between calls).
 */
export function summariseSegments(
  db: DbHandle,
  nowMs: number,
  limit: number = SUMMARISE_BATCH,
  state: SummariseState = { afterTrackId: null },
): SummariseResult {
  const { sqlite } = db;
  forgetStaleFacts(db, state);
  const pending = sqlite.prepare(PENDING_SQL).all({
    closedBefore: nowMs - SUMMARISE_DELAY_MS,
    version: SUMMARISER_VERSION,
    lookbackMs: TRACK_LOOKBACK_MS,
    limit,
  }) as SegmentWindow[];
  if (pending.length === 0) return { summarised: 0, more: false };
  const upsert = sqlite.prepare(
    `INSERT INTO segment_activity (segment_id, camera_id, start_ms, end_ms, analysed_ms,
        motion_ms, motion_peak, classes, bark_ms, computed_ms, version)
     VALUES (@segmentId, @cameraId, @startMs, @endMs, @analysedMs, @motionMs, @motionPeak,
        @classes, @barkMs, @computedMs, @version)
     ON CONFLICT (segment_id) DO UPDATE SET camera_id = excluded.camera_id,
        start_ms = excluded.start_ms, end_ms = excluded.end_ms,
        analysed_ms = excluded.analysed_ms, motion_ms = excluded.motion_ms,
        motion_peak = excluded.motion_peak, classes = excluded.classes,
        bark_ms = excluded.bark_ms, computed_ms = excluded.computed_ms,
        version = excluded.version`,
  );
  sqlite.transaction(() => {
    for (const segment of pending) {
      // A segment row with end < start never passes the table's CHECK: describe it as empty.
      const window = { ...segment, endMs: Math.max(segment.endMs, segment.startMs) };
      const facts = segmentFacts(db, window);
      upsert.run({
        ...facts,
        classes: JSON.stringify(facts.classes),
        computedMs: nowMs,
        version: SUMMARISER_VERSION,
      });
    }
  })();
  return { summarised: pending.length, more: pending.length >= limit };
}

// Audio retention policies (design-5), composed with the others through anyPolicy:
// - labelSpanPolicy: a segment overlapping any labelled span of its camera is kept, with no age
//   limit (the evaluation needs its audio); deleting the span releases it.
// - barkPolicy: only while analytics.audio.protectBarkFootage is on, like eventAwarePolicy over
//   bark episodes: kept while an episode (padded by TRACK_SEGMENT_PAD_MS) overlaps it and ended
//   less than eventRetentionDays ago. Episodes reviewed as not a dog protect nothing.
// The free-space guard still ignores protection (retention/pass.ts).
import type { DbHandle } from "@doggodash/db";
import { type AnalyticsSettings, TRACK_SEGMENT_PAD_MS } from "@doggodash/shared";
import { TRACK_LOOKBACK_MS } from "../analytics/retention-policy.js";
import type { RetentionPolicy } from "../retention/pass.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// audio_label_spans_camera_start (camera_id, start_ms); a span is at most a day long.
const SPAN_SQL = `SELECT 1 FROM audio_label_spans
  WHERE camera_id = @cameraId
    AND start_ms >= @fromStart
    AND start_ms < @segEnd
    AND end_ms > @segStart
  LIMIT 1`;

/** Protected while a labelled span of the camera overlaps the segment. */
export function labelSpanPolicy(db: DbHandle): RetentionPolicy {
  let stmt: ReturnType<DbHandle["sqlite"]["prepare"]> | null = null;
  return {
    isProtected(segment) {
      stmt ??= db.sqlite.prepare(SPAN_SQL);
      const row = stmt.get({
        cameraId: segment.cameraId,
        fromStart: segment.startMs - DAY_MS,
        segEnd: segment.endMs,
        segStart: segment.startMs,
      });
      return row !== undefined;
    },
  };
}

export type BarkProtectionSettings = Pick<AnalyticsSettings, "eventRetentionDays"> & {
  audio: Pick<AnalyticsSettings["audio"], "protectBarkFootage">;
};

// bark_episodes_camera_start (camera_id, start_ms) serves every condition but the end.
const BARK_SQL = `SELECT 1 FROM bark_episodes
  WHERE camera_id = @cameraId
    AND start_ms >= @fromStart
    AND start_ms <= @segEnd
    AND coalesce(end_ms, start_ms) >= @segStart
    AND coalesce(end_ms, start_ms) > @keepAfter
    AND review <> 'rejected'
  LIMIT 1`;

/** Protected while a bark episode overlaps the segment (see the file comment). */
export function barkPolicy(db: DbHandle, settings: () => BarkProtectionSettings): RetentionPolicy {
  let stmt: ReturnType<DbHandle["sqlite"]["prepare"]> | null = null;
  return {
    isProtected(segment, nowMs) {
      const { audio, eventRetentionDays } = settings();
      if (!audio.protectBarkFootage) return false;
      stmt ??= db.sqlite.prepare(BARK_SQL);
      const segStart = segment.startMs - TRACK_SEGMENT_PAD_MS;
      const row = stmt.get({
        cameraId: segment.cameraId,
        fromStart: segStart - TRACK_LOOKBACK_MS,
        segEnd: segment.endMs + TRACK_SEGMENT_PAD_MS,
        segStart,
        keepAfter: nowMs - eventRetentionDays * DAY_MS,
      });
      return row !== undefined;
    },
  };
}

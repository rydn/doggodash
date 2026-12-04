// Event-aware retention (design-4 s16): age deletion keeps a segment past retention_days while
// a track of a protected class (dog by default) overlaps it, padded by TRACK_SEGMENT_PAD_MS, and
// that track ended less than eventRetentionDays ago (an open track counts as ending at its last
// sighting, so an orphaned one cannot protect footage after it). It is
// a query, not a flag on the segment, so changing the classes or the days applies retroactively.
// The free-space guard ignores protection (retention/pass.ts).
import type { DbHandle } from "@doggodash/db";
import { type AnalyticsSettings, TRACK_SEGMENT_PAD_MS } from "@doggodash/shared";
import type { RetentionPolicy } from "../retention/pass.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * No stored track is longer than this (the daemon splits tracks at 6 h and Node closes stale ones
 * at their last sighting). It bounds the index range scanned per segment; a track that started
 * earlier than this before a segment is not looked at for it.
 */
export const TRACK_LOOKBACK_MS = DAY_MS;

export type ProtectionSettings = Pick<AnalyticsSettings, "protectedClasses" | "eventRetentionDays">;

// tracks_camera_class_start (camera_id, class, start_ms) serves every condition but the end.
const PROTECTED_SQL = `SELECT 1 FROM tracks
  WHERE camera_id = @cameraId
    AND class IN (SELECT value FROM json_each(@classes))
    AND start_ms >= @fromStart
    AND start_ms <= @segEnd
    AND coalesce(end_ms, last_seen_ms) >= @segStart
    AND coalesce(end_ms, last_seen_ms) > @keepAfter
  LIMIT 1`;

/** Protected while a protected-class track overlaps the segment (see the file comment). */
export function eventAwarePolicy(
  db: DbHandle,
  settings: () => ProtectionSettings,
): RetentionPolicy {
  let stmt: ReturnType<DbHandle["sqlite"]["prepare"]> | null = null;
  return {
    isProtected(segment, nowMs) {
      const { protectedClasses, eventRetentionDays } = settings();
      if (protectedClasses.length === 0) return false;
      stmt ??= db.sqlite.prepare(PROTECTED_SQL);
      const segStart = segment.startMs - TRACK_SEGMENT_PAD_MS;
      const row = stmt.get({
        cameraId: segment.cameraId,
        classes: JSON.stringify(protectedClasses),
        fromStart: segStart - TRACK_LOOKBACK_MS,
        segEnd: segment.endMs + TRACK_SEGMENT_PAD_MS,
        segStart,
        keepAfter: nowMs - eventRetentionDays * DAY_MS,
      });
      return row !== undefined;
    },
  };
}

/** Protected when any of `policies` protects the segment. */
export function anyPolicy(...policies: RetentionPolicy[]): RetentionPolicy {
  return { isProtected: (segment, nowMs) => policies.some((p) => p.isProtected(segment, nowMs)) };
}

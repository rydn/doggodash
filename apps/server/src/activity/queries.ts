// Activity read queries for the routes (design-5/6): segments, zone visits, interactions and
// the compact timeline lanes. Pure over the database: no file access, no HTTP.
import { activitySegments, type Db, interactions, zones, zoneVisits } from "@doggodash/db";
import type {
  ActivityLanes,
  ActivitySegment,
  ActivitySegmentsQuery,
  Interaction,
  InteractionsQuery,
  ZoneVisit,
  ZoneVisitsQuery,
} from "@doggodash/shared";
import { and, asc, type Column, eq, gt, gte, isNull, lt, or, type SQL } from "drizzle-orm";
import { TRACK_LOOKBACK_MS } from "../analytics/retention-policy.js";

const s = activitySegments;
const i = interactions;

/**
 * Rows of a track-bounded table overlapping [from, to): start before `to`, end after `from`.
 * Such rows never start earlier than a track can (TRACK_LOOKBACK_MS), which bounds the index scan.
 */
function overlapping(start: Column, end: Column, from: number, to: number) {
  return and(lt(start, to), gte(start, from - TRACK_LOOKBACK_MS), gt(end, from));
}

const segmentColumns = {
  id: s.id,
  trackId: s.trackId,
  cameraId: s.cameraId,
  dogId: s.dogId,
  startMs: s.startMs,
  endMs: s.endMs,
  state: s.state,
  posture: s.posture,
  meanSpeed: s.meanSpeed,
  headDownRatio: s.headDownRatio,
  poseCoverage: s.poseCoverage,
};

/** Segments of a dog or a camera overlapping [from, to), oldest first. */
export function listSegments(db: Db, q: ActivitySegmentsQuery): ActivitySegment[] {
  return db
    .select(segmentColumns)
    .from(s)
    .where(
      and(
        q.dogId === undefined ? undefined : eq(s.dogId, q.dogId),
        q.cameraId === undefined ? undefined : eq(s.cameraId, q.cameraId),
        overlapping(s.startMs, s.endMs, q.from, q.to),
      ),
    )
    .orderBy(asc(s.startMs), asc(s.id))
    .all();
}

/** Visits of a dog or a zone overlapping [from, to) (open visits included), oldest first. */
export function listZoneVisits(db: Db, q: ZoneVisitsQuery): ZoneVisit[] {
  const v = zoneVisits;
  return db
    .select({
      id: v.id,
      zoneId: v.zoneId,
      zoneName: zones.name,
      cameraId: v.cameraId,
      dogId: v.dogId,
      firstTrackId: v.firstTrackId,
      enterMs: v.enterMs,
      exitMs: v.exitMs,
      dwellMs: v.dwellMs,
      fromZoneId: v.fromZoneId,
      tracks: v.tracks,
    })
    .from(v)
    .innerJoin(zones, eq(zones.id, v.zoneId))
    .where(
      and(
        q.dogId === undefined ? undefined : eq(v.dogId, q.dogId),
        q.zoneId === undefined ? undefined : eq(v.zoneId, q.zoneId),
        lt(v.enterMs, q.to),
        or(isNull(v.exitMs), gt(v.exitMs, q.from)),
      ),
    )
    .orderBy(asc(v.enterMs), asc(v.id))
    .all();
}

function interactionRows(db: Db, where: SQL | undefined) {
  return db
    .select({
      id: i.id,
      kind: i.kind,
      cameraId: i.cameraId,
      trackA: i.trackAId,
      trackB: i.trackBId,
      dogA: i.dogAId,
      dogB: i.dogBId,
      startMs: i.startMs,
      endMs: i.endMs,
      score: i.score,
    })
    .from(i)
    .where(where)
    .orderBy(asc(i.startMs), asc(i.id))
    .all();
}

/** Interactions overlapping [from, to) (of one camera when given), oldest first. */
export function listInteractions(db: Db, q: InteractionsQuery): Interaction[] {
  return interactionRows(
    db,
    and(
      q.cameraId === undefined ? undefined : eq(i.cameraId, q.cameraId),
      overlapping(i.startMs, i.endMs, q.from, q.to),
    ),
  );
}

/** The camera's segments and interactions overlapping [from, to), compact, oldest first. */
export function lanes(db: Db, cameraId: string, from: number, to: number): ActivityLanes {
  const segments = db
    .select({
      trackId: s.trackId,
      dogId: s.dogId,
      startMs: s.startMs,
      endMs: s.endMs,
      state: s.state,
      posture: s.posture,
    })
    .from(s)
    .where(and(eq(s.cameraId, cameraId), overlapping(s.startMs, s.endMs, from, to)))
    .orderBy(asc(s.startMs), asc(s.id))
    .all();
  const pairs = interactionRows(
    db,
    and(eq(i.cameraId, cameraId), overlapping(i.startMs, i.endMs, from, to)),
  ).map(({ id, trackA, trackB, dogA, dogB, startMs, endMs }) => ({
    id,
    trackA,
    trackB,
    dogA,
    dogB,
    startMs,
    endMs,
  }));
  return { segments, interactions: pairs };
}

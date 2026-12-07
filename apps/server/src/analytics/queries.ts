// Analytics read and write queries for the routes (design-4 s18). Pure over the database: no file
// access, no HTTP. Rows map to the shared contracts in @doggodash/shared/api/analytics.
import {
  analyticsCoverage,
  type Db,
  detectionSettings,
  recordingSegments,
  trackIdentities,
  trackSamples,
  tracks,
  trackZones,
  zones,
} from "@doggodash/db";
import {
  analyticsRoutes,
  apiPath,
  type CameraDetection,
  type CameraDetectionPatch,
  type DetectionOverrides,
  detectionOverridesSchema,
  encodeTrackCursor,
  type Markers,
  TRACK_SEGMENT_PAD_MS,
  type TrackDetail,
  type TrackList,
  type TrackSummary,
  type TracksQuery,
  type Zone,
  type ZoneCreateRequest,
  type ZonePatch,
} from "@doggodash/shared";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { trackBehaviourSegments } from "../behaviour/queries.js";
import { MAX_SEGMENT_MS, segmentsInRange } from "../playback/timeline.js";
import { captionSummariesOf } from "../vlm/queries.js";
import { TRACK_LOOKBACK_MS } from "./retention-policy.js";

const summaryColumns = {
  id: tracks.id,
  cameraId: tracks.cameraId,
  class: tracks.class,
  startMs: tracks.startMs,
  endMs: tracks.endMs,
  lastSeenMs: tracks.lastSeenMs,
  endReason: tracks.endReason,
  presetId: tracks.presetId,
  maxScore: tracks.maxScore,
  medianScore: tracks.medianScore,
  stationaryMs: tracks.stationaryMs,
  movingMs: tracks.movingMs,
  thumbState: tracks.thumbState,
  thumbPath: tracks.thumbPath,
  identityStatus: trackIdentities.effectiveStatus,
  identityDogId: trackIdentities.effectiveDogId,
  correction: trackIdentities.correction,
};

/** Track classes that carry an identity (the dog group, design-5). */
const IDENTITY_CLASSES: ReadonlySet<string> = new Set(["dog", "cat"]);

type SummaryRow = Omit<TrackSummary, "thumbnailUrl" | "identity"> & {
  thumbPath: string | null;
  identityStatus: NonNullable<TrackSummary["identity"]>["status"] | null;
  identityDogId: number | null;
  correction: string | null;
};

function toSummary({
  thumbPath,
  identityStatus,
  identityDogId,
  correction,
  ...row
}: SummaryRow): TrackSummary {
  const done = row.thumbState === "done" && thumbPath !== null;
  return {
    ...row,
    thumbnailUrl: done ? apiPath(analyticsRoutes.thumbnail.path, { trackId: row.id }) : null,
    // The effective identity (correction ?? auto); null outside the dog group or without a row.
    identity:
      IDENTITY_CLASSES.has(row.class) && identityStatus !== null
        ? { status: identityStatus, dogId: identityDogId, corrected: correction !== null }
        : null,
  };
}

export type TrackListQuery = Omit<TracksQuery, "cursor"> & {
  /** Decoded cursor: rows strictly older than this (startMs, id). */
  after: { startMs: number; id: number } | null;
};

export interface TrackListOptions {
  /**
   * Embed each track's caption (null without one or in held-out time) in one batched query, so
   * the home feed never asks per row. The list routes always pass true: captions already stored
   * are shown whatever the provider or its state (each names its provider and model). False
   * skips all caption work: caption null.
   */
  captions: boolean;
}

/** Newest first, keyset paged on (start_ms, id); from/to select tracks STARTING in [from, to). */
export function listTracks(
  db: Db,
  q: TrackListQuery,
  opts: TrackListOptions = { captions: false },
): TrackList {
  const t = tracks;
  const where: (SQL | undefined)[] = [
    q.cameraId === undefined ? undefined : eq(t.cameraId, q.cameraId),
    q.class === undefined ? undefined : eq(t.class, q.class),
    q.from === undefined ? undefined : gte(t.startMs, q.from),
    q.to === undefined ? undefined : lt(t.startMs, q.to),
    q.minDurationMs === undefined
      ? undefined
      : sql`coalesce(${t.endMs}, ${t.lastSeenMs}) - ${t.startMs} >= ${q.minDurationMs}`,
    q.dogId === undefined ? undefined : eq(trackIdentities.effectiveDogId, q.dogId),
    q.identity === undefined ? undefined : eq(trackIdentities.effectiveStatus, q.identity),
    q.zoneId === undefined
      ? undefined
      : exists(
          db
            .select({ one: sql`1` })
            .from(trackZones)
            .where(and(eq(trackZones.trackId, t.id), eq(trackZones.zoneId, q.zoneId))),
        ),
    q.after === null
      ? undefined
      : or(
          lt(t.startMs, q.after.startMs),
          and(eq(t.startMs, q.after.startMs), lt(t.id, q.after.id)),
        ),
  ];
  const rows = db
    .select(summaryColumns)
    .from(t)
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, t.id))
    .where(and(...where))
    .orderBy(desc(t.startMs), desc(t.id))
    .limit(q.limit + 1)
    .all();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  const captions = opts.captions
    ? captionSummariesOf(
        db,
        "track",
        page.map((r) => r.id),
      )
    : null;
  return {
    tracks: page.map((row) => ({ ...toSummary(row), caption: captions?.get(row.id) ?? null })),
    nextCursor: rows.length > q.limit && last ? encodeTrackCursor(last) : null,
  };
}

/** One track with its samples, zone visits and the recording segments around it; null: none. */
export function trackDetail(db: Db, trackId: number): TrackDetail | null {
  const row = db
    .select({
      ...summaryColumns,
      uuid: tracks.uuid,
      poseLogId: tracks.poseLogId,
      sampleCount: tracks.sampleCount,
      maxSpeed: tracks.maxSpeed,
      bestTsMs: tracks.bestTsMs,
      bestX: tracks.bestX,
      bestY: tracks.bestY,
      bestW: tracks.bestW,
      bestH: tracks.bestH,
    })
    .from(tracks)
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
    .where(eq(tracks.id, trackId))
    .get();
  if (!row) return null;
  const {
    uuid,
    poseLogId,
    sampleCount,
    maxSpeed,
    bestTsMs,
    bestX,
    bestY,
    bestW,
    bestH,
    ...summary
  } = row;
  const samples = db
    .select()
    .from(trackSamples)
    .where(eq(trackSamples.trackId, trackId))
    .orderBy(asc(trackSamples.tsMs), asc(trackSamples.id))
    .all()
    .map((s) => ({
      tsMs: s.tsMs,
      box: { x: s.x, y: s.y, w: s.w, h: s.h },
      score: s.score,
      stationary: s.stationary,
      speed: s.speed,
    }));
  const visits = db
    .select({
      zoneId: trackZones.zoneId,
      name: zones.name,
      enterMs: trackZones.enterMs,
      exitMs: trackZones.exitMs,
    })
    .from(trackZones)
    .innerJoin(zones, eq(zones.id, trackZones.zoneId))
    .where(eq(trackZones.trackId, trackId))
    .orderBy(asc(trackZones.enterMs), asc(trackZones.zoneId))
    .all();
  const segments = segmentsInRange(
    db,
    row.cameraId,
    row.startMs - TRACK_SEGMENT_PAD_MS,
    (row.endMs ?? row.lastSeenMs) + TRACK_SEGMENT_PAD_MS,
  ).map((s) => ({
    id: s.id,
    startMs: s.startMs,
    endMs: s.endMs,
    stream: s.streamKind,
    hasGap: s.hasGap,
  }));
  return {
    ...toSummary(summary),
    uuid,
    poseLogId,
    sampleCount,
    maxSpeed,
    best: { tsMs: bestTsMs, box: { x: bestX, y: bestY, w: bestW, h: bestH } },
    samples,
    zones: visits,
    segments,
    // Phase 6: none inside a held-out identity span (the evaluation runs there).
    behaviours: trackBehaviourSegments(db, trackId),
  };
}

/** Tracks and coverage rows of a camera overlapping [fromMs, toMs), oldest first. */
export function markers(db: Db, cameraId: string, fromMs: number, toMs: number): Markers {
  const t = tracks;
  const trackRows = db
    .select({ id: t.id, class: t.class, startMs: t.startMs, endMs: t.endMs })
    .from(t)
    .where(
      and(
        eq(t.cameraId, cameraId),
        lt(t.startMs, toMs),
        gte(t.startMs, fromMs - TRACK_LOOKBACK_MS),
        or(isNull(t.endMs), gte(t.endMs, fromMs)),
      ),
    )
    .orderBy(asc(t.startMs), asc(t.id))
    .all();
  const c = analyticsCoverage;
  const coverage = db
    .select({ startMs: c.startMs, endMs: c.endMs, state: c.state })
    .from(c)
    .where(and(eq(c.cameraId, cameraId), gt(c.endMs, fromMs), lt(c.startMs, toMs)))
    .orderBy(asc(c.startMs), asc(c.id))
    .all();
  return { tracks: trackRows, coverage };
}

// ---------------------------------------------------------------------------------------------
// Zones

type ZoneRow = typeof zones.$inferSelect;

function toZone(row: ZoneRow): Zone {
  return {
    id: row.id,
    cameraId: row.cameraId,
    presetId: row.presetId,
    name: row.name,
    kind: row.kind,
    polygon: JSON.parse(row.polygon) as Zone["polygon"],
    inertia: row.inertia,
    classes: row.classes === null ? null : (JSON.parse(row.classes) as Zone["classes"]),
    enabled: row.enabled,
    createdMs: row.createdMs,
    updatedMs: row.updatedMs,
  };
}

/** The camera's zones (not deleted), by preset then id. */
export function listZones(db: Db, cameraId: string): Zone[] {
  return db
    .select()
    .from(zones)
    .where(and(eq(zones.cameraId, cameraId), isNull(zones.deletedMs)))
    .orderBy(asc(zones.presetId), asc(zones.id))
    .all()
    .map(toZone);
}

/** A zone of the camera that is not deleted, or null. */
export function getZone(db: Db, cameraId: string, zoneId: number): Zone | null {
  const row = db
    .select()
    .from(zones)
    .where(and(eq(zones.id, zoneId), eq(zones.cameraId, cameraId), isNull(zones.deletedMs)))
    .get();
  return row ? toZone(row) : null;
}

export function createZone(db: Db, cameraId: string, body: ZoneCreateRequest, nowMs: number): Zone {
  const row = db
    .insert(zones)
    .values({
      cameraId,
      presetId: body.presetId,
      name: body.name,
      kind: body.kind,
      polygon: JSON.stringify(body.polygon),
      inertia: body.inertia,
      classes: body.classes === null ? null : JSON.stringify(body.classes),
      enabled: body.enabled,
      createdMs: nowMs,
      updatedMs: nowMs,
    })
    .returning()
    .get();
  return toZone(row);
}

/** Apply a patch to a live zone of the camera; null when there is none. */
export function patchZone(
  db: Db,
  cameraId: string,
  zoneId: number,
  patch: ZonePatch,
  nowMs: number,
): Zone | null {
  const set: Partial<typeof zones.$inferInsert> = { updatedMs: nowMs };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.kind !== undefined) set.kind = patch.kind;
  if (patch.polygon !== undefined) set.polygon = JSON.stringify(patch.polygon);
  if (patch.inertia !== undefined) set.inertia = patch.inertia;
  if (patch.classes !== undefined) {
    set.classes = patch.classes === null ? null : JSON.stringify(patch.classes);
  }
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  const row = db
    .update(zones)
    .set(set)
    .where(and(eq(zones.id, zoneId), eq(zones.cameraId, cameraId), isNull(zones.deletedMs)))
    .returning()
    .get();
  return row ? toZone(row) : null;
}

/** Soft delete (track visits keep pointing at the row); false when there was no live zone. */
export function deleteZone(db: Db, cameraId: string, zoneId: number, nowMs: number): boolean {
  return (
    db
      .update(zones)
      .set({ deletedMs: nowMs, updatedMs: nowMs })
      .where(and(eq(zones.id, zoneId), eq(zones.cameraId, cameraId), isNull(zones.deletedMs)))
      .run().changes > 0
  );
}

// ---------------------------------------------------------------------------------------------
// Detection settings

function parseOverrides(json: string | null): DetectionOverrides {
  if (json === null) return {};
  try {
    const parsed = detectionOverridesSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The camera's detection settings; the defaults (enabled, no overrides) without a row. */
export function getDetection(db: Db, cameraId: string): CameraDetection {
  const row = db
    .select()
    .from(detectionSettings)
    .where(eq(detectionSettings.cameraId, cameraId))
    .get();
  return {
    cameraId,
    enabled: row?.enabled ?? true,
    overrides: parseOverrides(row?.overrides ?? null),
    updatedMs: row?.updatedMs ?? null,
  };
}

/**
 * Upsert. `overrides` replaces the whole object ({} clears it). Values are stored as given,
 * minArea >= maxArea included: the daemon config falls back to the default area limits then.
 */
export function patchDetection(
  db: Db,
  cameraId: string,
  patch: CameraDetectionPatch,
  nowMs: number,
): CameraDetection {
  const current = getDetection(db, cameraId);
  const enabled = patch.enabled ?? current.enabled;
  const overrides = patch.overrides ?? current.overrides;
  const json = Object.keys(overrides).length === 0 ? null : JSON.stringify(overrides);
  db.insert(detectionSettings)
    .values({ cameraId, enabled, overrides: json, updatedMs: nowMs })
    .onConflictDoUpdate({
      target: detectionSettings.cameraId,
      set: { enabled, overrides: json, updatedMs: nowMs },
    })
    .run();
  return getDetection(db, cameraId);
}

/** The segment of the camera that contains `tsMs`: main before sub, then the latest start. */
export function coveringSegment(db: Db, cameraId: string, tsMs: number) {
  return db
    .select({
      id: recordingSegments.id,
      path: recordingSegments.path,
      startMs: recordingSegments.startMs,
      endMs: recordingSegments.endMs,
      durationMs: recordingSegments.durationMs,
    })
    .from(recordingSegments)
    .where(
      and(
        eq(recordingSegments.cameraId, cameraId),
        lte(recordingSegments.startMs, tsMs),
        gte(recordingSegments.startMs, tsMs - MAX_SEGMENT_MS),
        gt(recordingSegments.endMs, tsMs),
      ),
    )
    .orderBy(sql`${recordingSegments.streamKind} = 'main' DESC`, desc(recordingSegments.startMs))
    .limit(1)
    .get();
}

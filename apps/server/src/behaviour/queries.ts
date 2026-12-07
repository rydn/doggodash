// Behaviour read and write queries (phase 6, docs/phase6-design.md s3.3): samples of a track as
// window input, segments, the user's labels, and the held-out guards. Guesses (segments, scores)
// are never shown inside a held-out identity span: the evaluation runs on those.
import {
  behaviourLabels,
  behaviourSamples,
  behaviourSegments,
  type Db,
  identitySpans,
  trackIdentities,
  tracks,
} from "@doggodash/db";
import type {
  BehaviourLabel,
  BehaviourLabelCreate,
  BehaviourLabelPatch,
  BehaviourLabelsQuery,
  BehaviourSegment,
  BehaviourSegmentsQuery,
} from "@doggodash/shared";
import { BEHAVIOUR_LABEL_MAX_MS } from "@doggodash/shared";
import { and, asc, eq, gt, gte, lt, lte, type SQL, sql } from "drizzle-orm";
import type { Conn } from "../activity/derive.js";
import { TRACK_LOOKBACK_MS } from "../analytics/retention-policy.js";
import { dogKeySql } from "../stats/sources.js";
import { floatsOfHalfBlob, keypointsOfBlob } from "./codec.js";
import type { BehaviourSampleRow } from "./windows.js";

/** A sample row plus the model keys it was made with. */
export interface StoredSample extends BehaviourSampleRow {
  model: string;
  poseModel: string | null;
}

function parsePosture(json: string | null): BehaviourSampleRow["posture"] {
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return null;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

/** The track's behaviour samples in [fromMs, toMs] (default: all), by time. */
export function trackSamplesForWindows(
  conn: Conn,
  trackId: number,
  fromMs = Number.MIN_SAFE_INTEGER,
  toMs = Number.MAX_SAFE_INTEGER,
): StoredSample[] {
  const b = behaviourSamples;
  return conn
    .select({
      tsMs: b.tsMs,
      x: b.x,
      y: b.y,
      w: b.w,
      h: b.h,
      speed: b.speed,
      stationary: b.stationary,
      posture: b.posture,
      vector: b.vector,
      pose: b.pose,
      model: b.model,
      poseModel: b.poseModel,
    })
    .from(b)
    .where(and(eq(b.trackId, trackId), gte(b.tsMs, fromMs), lte(b.tsMs, toMs)))
    .orderBy(asc(b.tsMs), asc(b.id))
    .all()
    .map((r) => ({
      ...r,
      posture: parsePosture(r.posture),
      vector: floatsOfHalfBlob(r.vector),
      pose: keypointsOfBlob(r.pose),
    }));
}

/** SQL: a held-out identity span on `camera` overlaps [start, end). */
export function heldOutOverlapSql(camera: unknown, start: unknown, end: unknown): SQL {
  return sql`EXISTS (SELECT 1 FROM identity_spans hs WHERE hs.held_out = 1
    AND (hs.camera_id IS NULL OR hs.camera_id = ${camera})
    AND hs.start_ms < ${end} AND hs.end_ms > ${start})`;
}

export interface HeldOutSpan {
  id: number;
  cameraId: string | null;
  startMs: number;
  endMs: number;
}

/** Every held-out identity span, by start. */
export function heldOutSpanList(db: Db | Conn): HeldOutSpan[] {
  return db
    .select({
      id: identitySpans.id,
      cameraId: identitySpans.cameraId,
      startMs: identitySpans.startMs,
      endMs: identitySpans.endMs,
    })
    .from(identitySpans)
    .where(eq(identitySpans.heldOut, true))
    .orderBy(asc(identitySpans.startMs))
    .all();
}

/** True when [startMs, endMs) on the camera overlaps one of the spans. */
export function inHeldOut(
  spans: readonly HeldOutSpan[],
  cameraId: string,
  startMs: number,
  endMs: number,
): boolean {
  return spans.some(
    (s) =>
      (s.cameraId === null || s.cameraId === cameraId) && s.startMs < endMs && s.endMs > startMs,
  );
}

// ---------------------------------------------------------------------------------------------
// Segments

const g = behaviourSegments;

/**
 * The segment's dog key from its track's identity (stats/sources dogKeySql: -2 hidden when the
 * track started inside a held-out span), never the denormalised behaviour_segments.dog_id: a
 * segment after a held-out span of a track that started inside it must not name the dog.
 */
const segmentDogKey = dogKeySql();

const segmentColumns = {
  id: g.id,
  trackId: g.trackId,
  cameraId: g.cameraId,
  kind: g.kind,
  startMs: g.startMs,
  endMs: g.endMs,
  confidence: g.confidence,
  dogKey: segmentDogKey,
};

/** A segment plus its track's dog key (> 0 a dog, -1 unknown, -2 hidden, -3 other animal). */
export interface KeyedBehaviourSegment extends BehaviourSegment {
  dogKey: number;
}

type SegmentRow = Omit<KeyedBehaviourSegment, "dogId">;

function keyed({ dogKey, ...row }: SegmentRow): KeyedBehaviourSegment {
  const key = Number(dogKey);
  return { ...row, dogId: key > 0 ? key : null, dogKey: key };
}

function plain({ dogKey: _key, ...segment }: KeyedBehaviourSegment): BehaviourSegment {
  return segment;
}

/**
 * Segments overlapping [from, to) with their track's dog key, oldest first; never one inside a
 * held-out span. dogId is the key when it is one of the user's dogs, else null; the dogId filter
 * matches the key, so a hidden track's segments are never found by dog.
 */
export function listKeyedBehaviourSegments(
  db: Db,
  q: BehaviourSegmentsQuery,
): KeyedBehaviourSegment[] {
  return db
    .select(segmentColumns)
    .from(g)
    .innerJoin(tracks, eq(tracks.id, g.trackId))
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, g.trackId))
    .where(
      and(
        q.dogId === undefined ? undefined : sql`${segmentDogKey} = ${q.dogId}`,
        q.cameraId === undefined ? undefined : eq(g.cameraId, q.cameraId),
        q.trackId === undefined ? undefined : eq(g.trackId, q.trackId),
        q.kind === undefined ? undefined : eq(g.kind, q.kind),
        lt(g.startMs, q.to),
        gte(g.startMs, q.from - TRACK_LOOKBACK_MS),
        gt(g.endMs, q.from),
        sql`NOT ${heldOutOverlapSql(g.cameraId, g.startMs, sql`${g.endMs} + 1`)}`,
      ),
    )
    .orderBy(asc(g.startMs), asc(g.id))
    .all()
    .map(keyed);
}

/** Segments overlapping [from, to), oldest first; never one inside a held-out span. */
export function listBehaviourSegments(db: Db, q: BehaviourSegmentsQuery): BehaviourSegment[] {
  return listKeyedBehaviourSegments(db, q).map(plain);
}

/** One track's segments, oldest first; none of those inside a held-out span. */
export function trackBehaviourSegments(db: Db, trackId: number): BehaviourSegment[] {
  return db
    .select(segmentColumns)
    .from(g)
    .innerJoin(tracks, eq(tracks.id, g.trackId))
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, g.trackId))
    .where(
      and(
        eq(g.trackId, trackId),
        sql`NOT ${heldOutOverlapSql(g.cameraId, g.startMs, sql`${g.endMs} + 1`)}`,
      ),
    )
    .orderBy(asc(g.startMs), asc(g.id))
    .all()
    .map((r) => plain(keyed(r)));
}

// ---------------------------------------------------------------------------------------------
// Labels

const l = behaviourLabels;

type LabelRow = typeof behaviourLabels.$inferSelect;

function toLabel(row: LabelRow): BehaviourLabel {
  return {
    id: row.id,
    cameraId: row.cameraId,
    trackId: row.trackId,
    startMs: row.startMs,
    endMs: row.endMs,
    label: row.label,
    source: "user",
    createdMs: row.createdMs,
    updatedMs: row.updatedMs,
  };
}

export function getBehaviourLabel(db: Db, labelId: number): BehaviourLabel | null {
  const row = db.select().from(l).where(eq(l.id, labelId)).get();
  return row ? toLabel(row) : null;
}

/** Labels overlapping [from, to), oldest first. */
export function listBehaviourLabels(db: Db, q: BehaviourLabelsQuery): BehaviourLabel[] {
  return db
    .select()
    .from(l)
    .where(
      and(
        q.cameraId === undefined ? undefined : eq(l.cameraId, q.cameraId),
        q.trackId === undefined ? undefined : eq(l.trackId, q.trackId),
        lt(l.startMs, q.to),
        gte(l.startMs, q.from - BEHAVIOUR_LABEL_MAX_MS),
        gt(l.endMs, q.from),
      ),
    )
    .orderBy(asc(l.startMs), asc(l.id))
    .all()
    .map(toLabel);
}

export function createBehaviourLabel(
  db: Db,
  body: BehaviourLabelCreate,
  nowMs: number,
): BehaviourLabel {
  const row = db
    .insert(l)
    .values({
      cameraId: body.cameraId,
      trackId: body.trackId,
      startMs: body.startMs,
      endMs: body.endMs,
      label: body.label,
      source: "user",
      createdMs: nowMs,
      updatedMs: nowMs,
    })
    .returning()
    .get();
  return toLabel(row);
}

export type LabelPatchOutcome =
  | { ok: true; before: BehaviourLabel; label: BehaviourLabel }
  | { ok: false; reason: "not_found" | "bad_times" };

/** Patch a label; the times are checked against the stored row when only one changes. */
export function patchBehaviourLabel(
  db: Db,
  labelId: number,
  patch: BehaviourLabelPatch,
  nowMs: number,
): LabelPatchOutcome {
  const row = db.select().from(l).where(eq(l.id, labelId)).get();
  if (!row) return { ok: false, reason: "not_found" };
  const startMs = patch.startMs ?? row.startMs;
  const endMs = patch.endMs ?? row.endMs;
  if (endMs <= startMs || endMs - startMs > BEHAVIOUR_LABEL_MAX_MS) {
    return { ok: false, reason: "bad_times" };
  }
  const next = db
    .update(l)
    .set({ startMs, endMs, label: patch.label ?? row.label, updatedMs: nowMs })
    .where(eq(l.id, labelId))
    .returning()
    .get();
  return { ok: true, before: toLabel(row), label: toLabel(next) };
}

export function deleteBehaviourLabel(db: Db, labelId: number): BehaviourLabel | null {
  const row = db.delete(l).where(eq(l.id, labelId)).returning().get();
  return row ? toLabel(row) : null;
}

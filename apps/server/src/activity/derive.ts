// Activity derivation (design-5): the DB side of the pure kinematics, playing and zone-visit
// modules. Every function takes the connection or transaction it runs in, so ingest can derive
// inside its frame transaction and an identity change moves the derived rows in the same
// transaction as the identity write. Only ENDED dog-group tracks (class dog or cat) get
// activity segments, interactions and zone visits. Phase 6: each segment also gets
// head_down_ratio and pose_coverage from the poses of the track's identity embeddings and
// behaviour samples inside it (poseStats).
import {
  activitySegments,
  behaviourSamples,
  interactions,
  type schema,
  trackEmbeddings,
  trackIdentities,
  trackSamples,
  tracks,
  trackZones,
  zoneVisits,
} from "@doggodash/db";
import type { RunResult } from "better-sqlite3";
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { type Keypoint, keypointsOfBlob } from "../behaviour/codec.js";
import type { DeriveSettings } from "../identity/settings.js";
import { detectPlaying } from "./interactions.js";
import {
  type KinSample,
  POSTURES,
  type Posture,
  type PostureSample,
  segmentActivity,
} from "./kinematics.js";
import { buildVisits, type ZoneRow } from "./zone-visits.js";

/** A database connection or a transaction (savepoint) of one. */
export type Conn = BaseSQLiteDatabase<"sync", RunResult, typeof schema>;

/** Classes that get identity and activity (one tracker association group). */
export const DOG_GROUP = ["dog", "cat"] as const;

export function isDogGroup(cls: string): boolean {
  return (DOG_GROUP as readonly string[]).includes(cls);
}

export interface DeriveTrack {
  id: number;
  cameraId: string;
  class: string;
  presetId: number | null;
  startMs: number;
  endMs: number | null;
}

export function loadTrack(conn: Conn, trackId: number): DeriveTrack | undefined {
  return conn
    .select({
      id: tracks.id,
      cameraId: tracks.cameraId,
      class: tracks.class,
      presetId: tracks.presetId,
      startMs: tracks.startMs,
      endMs: tracks.endMs,
    })
    .from(tracks)
    .where(eq(tracks.id, trackId))
    .get();
}

/** The track's effective dog: the dog id when its effective identity is one of the user's dogs. */
export function effectiveDog(conn: Conn, trackId: number): number | null {
  const row = conn
    .select({ status: trackIdentities.effectiveStatus, dogId: trackIdentities.effectiveDogId })
    .from(trackIdentities)
    .where(eq(trackIdentities.trackId, trackId))
    .get();
  return row?.status === "dog" ? row.dogId : null;
}

function kinSamples(conn: Conn, trackId: number): KinSample[] {
  return conn
    .select({
      tsMs: trackSamples.tsMs,
      x: trackSamples.x,
      y: trackSamples.y,
      w: trackSamples.w,
      h: trackSamples.h,
      stationary: trackSamples.stationary,
      speed: trackSamples.speed,
    })
    .from(trackSamples)
    .where(eq(trackSamples.trackId, trackId))
    .orderBy(asc(trackSamples.tsMs), asc(trackSamples.id))
    .all()
    .map((s) => ({ ...s, speed: s.speed === null ? null : Math.max(0, s.speed) }));
}

function postureSamples(conn: Conn, trackId: number): PostureSample[] {
  const rows = conn
    .select({ tsMs: trackEmbeddings.tsMs, posture: trackEmbeddings.posture })
    .from(trackEmbeddings)
    .where(and(eq(trackEmbeddings.trackId, trackId), isNotNull(trackEmbeddings.posture)))
    .orderBy(asc(trackEmbeddings.tsMs))
    .all();
  const out: PostureSample[] = [];
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.posture as string);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const probs: Partial<Record<Posture, number>> = {};
    for (const p of POSTURES) {
      const v = (parsed as Record<string, unknown>)[p];
      if (typeof v === "number" && Number.isFinite(v)) probs[p] = v;
    }
    out.push({ tsMs: row.tsMs, probs });
  }
  return out;
}

const unitClamp = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/** A keypoint counts when its score is above this. */
export const POSE_MIN_SCORE = 0.3;
const NOSE = 2;
const NECK = 3;
const LEFT_SHOULDER = 5;
const RIGHT_SHOULDER = 8;

/** One embedding or behaviour sample of a track, with its pose (frame-normalised) if any. */
export interface PoseRow {
  tsMs: number;
  pose: Keypoint[] | null;
}

/**
 * Whether the nose is below the withers line (neck and shoulders with a usable score, averaged;
 * image y grows downwards), or null when the pose cannot tell (nose or every withers point weak).
 */
export function headDown(pose: readonly Keypoint[]): boolean | null {
  const nose = pose[NOSE];
  if (!nose || !(nose[2] > POSE_MIN_SCORE)) return null;
  const withers = [NECK, LEFT_SHOULDER, RIGHT_SHOULDER]
    .map((i) => pose[i])
    .filter((k): k is Keypoint => k !== undefined && k[2] > POSE_MIN_SCORE);
  if (withers.length === 0) return null;
  const withersY = withers.reduce((sum, k) => sum + k[1], 0) / withers.length;
  return nose[1] > withersY;
}

/**
 * head_down_ratio and pose_coverage of [startMs, endMs] over the track's rows: coverage is the
 * share of rows with a usable pose (null without rows), the ratio the share of usable poses with
 * the head down (null without usable poses).
 */
export function poseStats(
  rows: readonly PoseRow[],
  startMs: number,
  endMs: number,
): { headDownRatio: number | null; poseCoverage: number | null } {
  let total = 0;
  let usable = 0;
  let down = 0;
  for (const r of rows) {
    if (r.tsMs < startMs || r.tsMs > endMs) continue;
    total++;
    const d = r.pose ? headDown(r.pose) : null;
    if (d === null) continue;
    usable++;
    if (d) down++;
  }
  return {
    headDownRatio: usable > 0 ? unitClamp(down / usable) : null,
    poseCoverage: total > 0 ? unitClamp(usable / total) : null,
  };
}

/** The track's identity embeddings and behaviour samples, with their poses. */
function poseRows(conn: Conn, trackId: number): PoseRow[] {
  const ids = conn
    .select({ tsMs: trackEmbeddings.tsMs, pose: trackEmbeddings.pose })
    .from(trackEmbeddings)
    .where(eq(trackEmbeddings.trackId, trackId))
    .all();
  const behaviour = conn
    .select({ tsMs: behaviourSamples.tsMs, pose: behaviourSamples.pose })
    .from(behaviourSamples)
    .where(eq(behaviourSamples.trackId, trackId))
    .all();
  return [...ids, ...behaviour].map((r) => ({ tsMs: r.tsMs, pose: keypointsOfBlob(r.pose) }));
}

/**
 * Replaces the track's activity segments (recomputed from its samples and postures). A track
 * without samples (pruned after sampleRetentionDays, while the track itself is kept far longer)
 * keeps the segments it has: there is nothing to recompute them from.
 */
export function replaceSegments(
  conn: Conn,
  track: DeriveTrack,
  dogId: number | null,
  s: DeriveSettings,
): void {
  const samples = kinSamples(conn, track.id);
  if (samples.length === 0) return;
  conn.delete(activitySegments).where(eq(activitySegments.trackId, track.id)).run();
  const segments = segmentActivity(samples, postureSamples(conn, track.id), s.kinematics);
  if (segments.length === 0) return;
  const poses = poseRows(conn, track.id);
  conn
    .insert(activitySegments)
    .values(
      segments.map((g) => ({
        trackId: track.id,
        cameraId: track.cameraId,
        presetId: track.presetId,
        dogId,
        startMs: g.startMs,
        endMs: Math.max(g.endMs, g.startMs),
        state: g.state,
        posture: g.posture,
        meanSpeed: Number.isFinite(g.meanSpeed) ? Math.max(0, g.meanSpeed) : 0,
        samples: g.samples,
        ...poseStats(poses, g.startMs, Math.max(g.endMs, g.startMs)),
      })),
    )
    .onConflictDoNothing()
    .run();
}

/**
 * Replaces the playing intervals of the track with every other ended dog-group track it overlaps.
 * A pair where either track has no samples left (pruned) keeps its stored intervals.
 */
export function replaceInteractions(conn: Conn, track: DeriveTrack, s: DeriveSettings): void {
  if (track.endMs === null) return;
  const others = conn
    .select({ id: tracks.id })
    .from(tracks)
    .where(
      and(
        eq(tracks.cameraId, track.cameraId),
        inArray(tracks.class, [...DOG_GROUP]),
        ne(tracks.id, track.id),
        isNotNull(tracks.endMs),
        lte(tracks.startMs, track.endMs),
        gte(tracks.endMs, track.startMs),
      ),
    )
    .all();
  if (others.length === 0) return;
  const mine = kinSamples(conn, track.id);
  if (mine.length === 0) return;
  const myDog = effectiveDog(conn, track.id);
  for (const other of others) {
    const theirs = kinSamples(conn, other.id);
    if (theirs.length === 0) continue;
    const [aId, bId] = track.id < other.id ? [track.id, other.id] : [other.id, track.id];
    conn
      .delete(interactions)
      .where(and(eq(interactions.trackAId, aId), eq(interactions.trackBId, bId)))
      .run();
    const intervals =
      track.id === aId
        ? detectPlaying(mine, theirs, s.playing)
        : detectPlaying(theirs, mine, s.playing);
    if (intervals.length === 0) continue;
    const otherDog = effectiveDog(conn, other.id);
    const [dogA, dogB] = track.id === aId ? [myDog, otherDog] : [otherDog, myDog];
    conn
      .insert(interactions)
      .values(
        intervals.map((iv) => ({
          kind: "playing" as const,
          cameraId: track.cameraId,
          trackAId: aId,
          trackBId: bId,
          dogAId: dogA,
          dogBId: dogB,
          startMs: iv.startMs,
          endMs: Math.max(iv.endMs, iv.startMs),
          score: unitClamp(iv.score),
        })),
      )
      .onConflictDoNothing()
      .run();
  }
}

/** Zone rows (track_zones) of ended tracks whose effective dog is `dogId`, overlapping [from, to]. */
function dogZoneRows(conn: Conn, dogId: number, fromMs: number, toMs: number): ZoneRow[] {
  return conn
    .select({
      trackId: trackZones.trackId,
      zoneId: trackZones.zoneId,
      cameraId: tracks.cameraId,
      enterMs: trackZones.enterMs,
      exitMs: sql<number>`coalesce(${trackZones.exitMs}, ${tracks.endMs})`,
    })
    .from(trackZones)
    .innerJoin(tracks, eq(tracks.id, trackZones.trackId))
    .innerJoin(trackIdentities, eq(trackIdentities.trackId, trackZones.trackId))
    .where(
      and(
        eq(trackIdentities.effectiveStatus, "dog"),
        eq(trackIdentities.effectiveDogId, dogId),
        isNotNull(tracks.endMs),
        lte(trackZones.enterMs, toMs),
        sql`coalesce(${trackZones.exitMs}, ${tracks.endMs}) >= ${fromMs}`,
      ),
    )
    .all()
    .map((r) => ({ ...r, dogId }));
}

function dogVisitsOverlapping(conn: Conn, dogId: number, fromMs: number, toMs: number) {
  return conn
    .select({ id: zoneVisits.id, enterMs: zoneVisits.enterMs, exitMs: zoneVisits.exitMs })
    .from(zoneVisits)
    .where(
      and(
        eq(zoneVisits.dogId, dogId),
        lte(zoneVisits.enterMs, toMs),
        or(isNull(zoneVisits.exitMs), gte(zoneVisits.exitMs, fromMs)),
      ),
    )
    .all();
}

function insertVisits(conn: Conn, visits: ReturnType<typeof buildVisits>): void {
  if (visits.length === 0) return;
  conn
    .insert(zoneVisits)
    .values(
      visits.map((v) => ({
        zoneId: v.zoneId,
        cameraId: v.cameraId,
        dogId: v.dogId,
        firstTrackId: v.firstTrackId,
        enterMs: v.enterMs,
        exitMs: v.exitMs === null ? null : Math.max(v.exitMs, v.enterMs),
        dwellMs: Math.max(0, Math.round(v.dwellMs)),
        fromZoneId: v.fromZoneId,
        tracks: v.tracks,
      })),
    )
    .run();
}

/** Expansion rounds before a rebuild window is taken as is (pathological continuous activity). */
const MAX_WINDOW_ROUNDS = 50;

/**
 * Rebuilds the zone visits of one dog around [fromMs, toMs]: the window grows until no row or
 * stored visit of the dog lies within visitGap of its edges (so merges never straddle it), the
 * dog's visits in it are deleted and rebuilt from track_zones. Rows up to transitionGap before
 * the window give the first rebuilt visit its "from zone"; a visit after the window keeps its
 * stored from_zone_id.
 */
export function rebuildDogVisits(
  conn: Conn,
  dogId: number,
  fromMs: number,
  toMs: number,
  s: DeriveSettings,
): void {
  const gap = s.visits.visitGapMs;
  let a = fromMs;
  let b = toMs;
  for (let round = 0; round < MAX_WINDOW_ROUNDS; round++) {
    let na = a;
    let nb = b;
    for (const r of dogZoneRows(conn, dogId, a - gap, b + gap)) {
      na = Math.min(na, r.enterMs);
      nb = Math.max(nb, r.exitMs ?? r.enterMs);
    }
    for (const v of dogVisitsOverlapping(conn, dogId, a - gap, b + gap)) {
      na = Math.min(na, v.enterMs);
      nb = Math.max(nb, v.exitMs ?? v.enterMs);
    }
    if (na === a && nb === b) break;
    a = na;
    b = nb;
  }
  const stale = dogVisitsOverlapping(conn, dogId, a, b).map((v) => v.id);
  for (let i = 0; i < stale.length; i += 500) {
    conn
      .delete(zoneVisits)
      .where(inArray(zoneVisits.id, stale.slice(i, i + 500)))
      .run();
  }
  const rows = dogZoneRows(conn, dogId, a - s.visits.transitionGapMs, b);
  const visits = buildVisits(rows, s.visits).filter((v) => v.enterMs >= a);
  insertVisits(conn, visits);
}

/** One visit per zone row of the track (it is not one of the user's dogs). */
function replaceOwnVisits(conn: Conn, track: DeriveTrack, s: DeriveSettings): void {
  const rows: ZoneRow[] = conn
    .select({
      trackId: trackZones.trackId,
      zoneId: trackZones.zoneId,
      enterMs: trackZones.enterMs,
      exitMs: trackZones.exitMs,
    })
    .from(trackZones)
    .where(eq(trackZones.trackId, track.id))
    .all()
    .map((r) => ({
      ...r,
      cameraId: track.cameraId,
      dogId: null,
      exitMs: r.exitMs ?? track.endMs,
    }));
  insertVisits(conn, buildVisits(rows, s.visits));
}

/**
 * Zone visits after the track ended or changed identity: its own unknown-dog visits are
 * replaced, and the visits of the old and the new dog are rebuilt over the track's window.
 */
export function rebuildTrackVisits(
  conn: Conn,
  track: DeriveTrack,
  oldDog: number | null | undefined,
  newDog: number | null,
  s: DeriveSettings,
): void {
  if (track.endMs === null) return;
  conn
    .delete(zoneVisits)
    .where(and(eq(zoneVisits.firstTrackId, track.id), isNull(zoneVisits.dogId)))
    .run();
  if (newDog === null) replaceOwnVisits(conn, track, s);
  const from = track.startMs - s.visits.visitGapMs - s.visits.transitionGapMs;
  const to = track.endMs + s.visits.visitGapMs;
  const dogs = new Set<number>();
  if (oldDog !== undefined && oldDog !== null) dogs.add(oldDog);
  if (newDog !== null) dogs.add(newDog);
  for (const dog of dogs) rebuildDogVisits(conn, dog, from, to, s);
}

/**
 * The track ended (or was re-ended): replace its segments and interactions and rebuild the zone
 * visits. `oldDog` is the effective dog before an identity change in the same transaction.
 * Returns false when nothing was derived (open track, not dog-group, unknown).
 */
export function deriveEndedTrack(
  conn: Conn,
  trackId: number,
  s: DeriveSettings,
  oldDog?: number | null,
): boolean {
  const track = loadTrack(conn, trackId);
  if (!track || track.endMs === null || !isDogGroup(track.class)) return false;
  const dog = effectiveDog(conn, trackId);
  replaceSegments(conn, track, dog, s);
  replaceInteractions(conn, track, s);
  rebuildTrackVisits(conn, track, oldDog, dog, s);
  return true;
}

/**
 * The effective identity changed: the derived rows of an ended track move to the new dog in
 * the caller's transaction. Returns false when the track has no derived rows (open).
 */
export function applyIdentityChange(
  conn: Conn,
  trackId: number,
  oldDog: number | null,
  newDog: number | null,
  s: DeriveSettings,
): boolean {
  const track = loadTrack(conn, trackId);
  if (!track || track.endMs === null || !isDogGroup(track.class)) return false;
  conn
    .update(activitySegments)
    .set({ dogId: newDog })
    .where(eq(activitySegments.trackId, trackId))
    .run();
  conn.update(interactions).set({ dogAId: newDog }).where(eq(interactions.trackAId, trackId)).run();
  conn.update(interactions).set({ dogBId: newDog }).where(eq(interactions.trackBId, trackId)).run();
  rebuildTrackVisits(conn, track, oldDog, newDog, s);
  return true;
}

/** An embedding (posture) arrived after the track ended: only its segments change. */
export function derivePostureUpdate(conn: Conn, trackId: number, s: DeriveSettings): boolean {
  const track = loadTrack(conn, trackId);
  if (!track || track.endMs === null || !isDogGroup(track.class)) return false;
  replaceSegments(conn, track, effectiveDog(conn, trackId), s);
  return true;
}

/**
 * Ended dog-group tracks overlapping [fromMs, toMs], by ascending id after `afterId` (the
 * re-derive job's cursor). `minStartMs` leaves out tracks that started before it (the re-derive
 * job passes the sample-retention cutoff: an older track has lost some or all of its samples,
 * so recomputing it would truncate or erase its history).
 */
export function endedDogTracks(
  conn: Conn,
  range: { from: number; to: number },
  afterId: number,
  limit: number,
  minStartMs: number = Number.NEGATIVE_INFINITY,
): number[] {
  return conn
    .select({ id: tracks.id })
    .from(tracks)
    .where(
      and(
        inArray(tracks.class, [...DOG_GROUP]),
        isNotNull(tracks.endMs),
        lte(tracks.startMs, range.to),
        gte(tracks.endMs, range.from),
        Number.isFinite(minStartMs) ? gte(tracks.startMs, minStartMs) : undefined,
        sql`${tracks.id} > ${afterId}`,
      ),
    )
    .orderBy(asc(tracks.id))
    .limit(limit)
    .all()
    .map((r) => r.id);
}

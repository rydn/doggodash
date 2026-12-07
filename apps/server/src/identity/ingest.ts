// Ingest of track.embedding (design-4), called from analytics/ingest.ts inside the frame
// transaction. Embeddings of an unknown track are skipped (like track.update); a replayed
// embeddingId is ignored; the vector is decoded and checked; the crop path is stored exactly as
// the daemon sent it when it matches the crop path pattern, else NULL. An embedding may arrive
// after its track ended (the embed thread lags the pipeline): it is stored all the same and the
// caller re-runs the track's identity vote. Phase 6: an embedding with purpose "behaviour" goes
// to behaviour_samples (behaviour/ingest.ts) and never into track_embeddings, so the gallery and
// matching never see it; an identity embedding stores its pose next to the vector.
import { trackEmbeddings, trackIdentities, tracks } from "@doggodash/db";
import { CROP_PATH_PATTERN, type ServerEvent } from "@doggodash/shared";
import { decodeVector, EMBED_DIM, type TrackEmbedding } from "@doggodash/shared/daemon";
import { eq } from "drizzle-orm";
import { type Conn, isDogGroup } from "../activity/derive.js";
import { poseBlob } from "../behaviour/codec.js";
import { ingestBehaviourSample } from "../behaviour/ingest.js";
import type { Logger } from "../log.js";
import { blobFromVector } from "./gallery.js";

export interface EmbeddingIngestContext {
  nowMs: number;
  log: Logger;
  /** The stored model key for the message's model name (see settings.modelKey). */
  modelKey: (name: string) => string;
}

/** Tracks a frame touched, by database id. */
export interface FrameTracks {
  embeddedTracks: readonly number[];
  endedTracks: readonly number[];
  startedTracks: readonly number[];
}

/** What analytics ingest calls on identity (IdentityService implements it). */
export interface IdentityIngestHook {
  modelKey(name: string): string;
  /**
   * Runs at the end of each frame transaction (`conn` is a savepoint of it): re-identifies the
   * touched tracks and derives activity for the ended ones. Returns the events to emit after
   * the commit. Never throws for one track (it is retried after the commit instead).
   */
  inFrame(conn: Conn, frame: FrameTracks): ServerEvent[];
}

const unit = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/** A pending identity row for a new dog-group track (no-op for other classes or a replay). */
export function createPendingIdentity(conn: Conn, trackId: number, cls: string): void {
  if (!isDogGroup(cls)) return;
  conn.insert(trackIdentities).values({ trackId }).onConflictDoNothing().run();
}

/**
 * Stores one embedding; returns the track's database id when an identity embedding was stored,
 * else null (skipped, a replay, or a behaviour sample: those never touch identity).
 */
export function ingestEmbedding(
  conn: Conn,
  body: TrackEmbedding,
  ctx: EmbeddingIngestContext,
): number | null {
  const track = conn
    .select({ id: tracks.id, cameraId: tracks.cameraId, class: tracks.class })
    .from(tracks)
    .where(eq(tracks.uuid, body.trackId))
    .get();
  if (!track) {
    ctx.log.debug({ trackId: body.trackId }, "track.embedding for an unknown track skipped");
    return null;
  }
  let vector: Float32Array;
  try {
    vector = decodeVector(body.vector);
  } catch {
    ctx.log.warn({ embeddingId: body.embeddingId }, "track.embedding with a bad vector skipped");
    return null;
  }
  if (vector.length !== EMBED_DIM || !vector.every(Number.isFinite)) {
    ctx.log.warn(
      { embeddingId: body.embeddingId, dim: vector.length },
      "track.embedding with a bad vector skipped",
    );
    return null;
  }
  if (body.purpose === "behaviour") {
    const stored = ingestBehaviourSample(conn, track, body, vector, ctx);
    if (!stored)
      ctx.log.debug({ embeddingId: body.embeddingId }, "behaviour sample already stored");
    return null;
  }
  const cropPath =
    body.cropPath !== null && CROP_PATH_PATTERN.test(body.cropPath) ? body.cropPath : null;
  if (body.cropPath !== null && cropPath === null) {
    ctx.log.warn({ embeddingId: body.embeddingId }, "track.embedding crop path refused");
  }
  const [x, y, w, h] = body.box;
  const pose = body.pose ? poseBlob(body.pose.keypoints) : null;
  const stored = conn
    .insert(trackEmbeddings)
    .values({
      uuid: body.embeddingId,
      trackId: track.id,
      cameraId: track.cameraId,
      tsMs: body.tsMs,
      x: unit(x),
      y: unit(y),
      w: unit(w),
      h: unit(h),
      source: body.source,
      lighting: body.lighting,
      pxH: Math.max(0, Math.round(body.pxH)),
      score: unit(body.score),
      stationary: body.stationary,
      model: ctx.modelKey(body.model),
      dim: vector.length,
      vector: blobFromVector(vector),
      posture: body.posture === null ? null : JSON.stringify(body.posture),
      cropPath,
      createdMs: ctx.nowMs,
      pose,
      poseModel: pose !== null && body.pose ? ctx.modelKey(body.pose.model) : null,
    })
    .onConflictDoNothing()
    .run();
  if (stored.changes === 0) {
    ctx.log.debug({ embeddingId: body.embeddingId }, "track.embedding already stored");
    return null;
  }
  // Tracks stored before phase 4 (or of a class that changed group) get their row now.
  createPendingIdentity(conn, track.id, track.class);
  return track.id;
}

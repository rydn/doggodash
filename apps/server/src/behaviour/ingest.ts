// Ingest of behaviour samples (phase 6, docs/phase6-design.md s3.3): a track.embedding with
// purpose "behaviour" is stored in behaviour_samples (idempotent on its embeddingId), never in
// track_embeddings, so the identity gallery and matching never see it. Called by
// identity/ingest.ts inside the frame transaction, after the track and the vector were checked.
import { behaviourSamples, trackSamples } from "@doggodash/db";
import type { TrackEmbedding } from "@doggodash/shared/daemon";
import { and, desc, eq, gte, lte } from "drizzle-orm";
import type { Conn } from "../activity/derive.js";
import { halfBlob, poseBlob } from "./codec.js";

/** A track sample this close to the behaviour sample lends it its speed. */
export const SPEED_LOOKUP_MS = 2000;

export interface BehaviourSampleContext {
  nowMs: number;
  /** Stored key of a model name ("dinov2-s:<sha12>", "rtmpose-m-ap10k:<sha12>" or the name). */
  modelKey: (name: string) => string;
}

const unit = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/** The speed (BL/s) of the track's latest sample around `tsMs`, or null. */
function speedAround(conn: Conn, trackId: number, tsMs: number): number | null {
  const row = conn
    .select({ speed: trackSamples.speed })
    .from(trackSamples)
    .where(
      and(
        eq(trackSamples.trackId, trackId),
        gte(trackSamples.tsMs, tsMs - SPEED_LOOKUP_MS),
        lte(trackSamples.tsMs, tsMs + SPEED_LOOKUP_MS),
      ),
    )
    .orderBy(desc(trackSamples.tsMs))
    .limit(1)
    .get();
  const speed = row?.speed;
  return speed === null || speed === undefined || !Number.isFinite(speed)
    ? null
    : Math.max(0, speed);
}

/**
 * Stores one behaviour sample of a known track. `vector` was decoded and checked by the caller.
 * Returns false for a replay (the uuid is already stored).
 */
export function ingestBehaviourSample(
  conn: Conn,
  track: { id: number; cameraId: string },
  body: TrackEmbedding,
  vector: Float32Array,
  ctx: BehaviourSampleContext,
): boolean {
  const [x, y, w, h] = body.box;
  const pose = body.pose ? poseBlob(body.pose.keypoints) : null;
  const stored = conn
    .insert(behaviourSamples)
    .values({
      uuid: body.embeddingId,
      trackId: track.id,
      cameraId: track.cameraId,
      tsMs: body.tsMs,
      x: unit(x),
      y: unit(y),
      w: unit(w),
      h: unit(h),
      speed: speedAround(conn, track.id, body.tsMs),
      stationary: body.stationary,
      posture: body.posture === null ? null : JSON.stringify(body.posture),
      model: ctx.modelKey(body.model),
      dim: vector.length,
      vector: halfBlob(vector),
      pose,
      poseModel: pose !== null && body.pose ? ctx.modelKey(body.pose.model) : null,
      createdMs: ctx.nowMs,
    })
    .onConflictDoNothing()
    .run();
  return stored.changes > 0;
}

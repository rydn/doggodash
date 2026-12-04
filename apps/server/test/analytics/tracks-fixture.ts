// Rows for the P10 tests (retention policy, thumbnails, prune, routes), inserted the way ingest
// stores them.
import { randomUUID } from "node:crypto";
import { cameraPresets, type Db, trackSamples, tracks, trackZones, zones } from "@doggodash/db";

export interface TrackSpec {
  cameraId?: string;
  class?: "dog" | "cat" | "person" | "bird";
  startMs: number;
  /** null: still open (default: startMs + 10 s). */
  endMs?: number | null;
  lastSeenMs?: number;
  bestTsMs?: number;
  best?: { x: number; y: number; w: number; h: number };
  thumbState?: "pending" | "done" | "failed" | "none";
  thumbPath?: string | null;
  presetId?: number | null;
  uuid?: string;
}

export function insertTrack(db: Db, spec: TrackSpec): { id: number; uuid: string } {
  const endMs = spec.endMs === undefined ? spec.startMs + 10_000 : spec.endMs;
  const uuid = spec.uuid ?? randomUUID();
  const best = spec.best ?? { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };
  const row = db
    .insert(tracks)
    .values({
      uuid,
      cameraId: spec.cameraId ?? "fake-1",
      class: spec.class ?? "dog",
      bootId: "boot-1",
      presetId: spec.presetId ?? null,
      startMs: spec.startMs,
      endMs,
      endReason: endMs === null ? null : "lost",
      lastSeenMs: spec.lastSeenMs ?? endMs ?? spec.startMs,
      maxScore: 0.9,
      medianScore: 0.85,
      sampleCount: 0,
      bestTsMs: spec.bestTsMs ?? spec.startMs,
      bestX: best.x,
      bestY: best.y,
      bestW: best.w,
      bestH: best.h,
      thumbState: spec.thumbState ?? "pending",
      thumbPath: spec.thumbPath ?? null,
      createdMs: spec.startMs,
    })
    .returning({ id: tracks.id })
    .get();
  return { id: row.id, uuid };
}

export function insertSample(db: Db, trackId: number, tsMs: number, score = 0.8): void {
  db.insert(trackSamples)
    .values({ trackId, tsMs, x: 0.1, y: 0.2, w: 0.3, h: 0.4, score, stationary: false })
    .run();
}

export function insertPreset(db: Db, cameraId: string, name = "door"): number {
  return db
    .insert(cameraPresets)
    .values({ cameraId, onvifToken: `tok-${name}`, name, createdMs: 0, updatedMs: 0 })
    .returning({ id: cameraPresets.id })
    .get().id;
}

export function insertZone(
  db: Db,
  cameraId: string,
  name: string,
  presetId: number | null,
): number {
  return db
    .insert(zones)
    .values({
      cameraId,
      presetId,
      name,
      kind: "include",
      polygon: "[[0,0],[1,0],[1,1]]",
      createdMs: 0,
      updatedMs: 0,
    })
    .returning({ id: zones.id })
    .get().id;
}

export function insertVisit(db: Db, trackId: number, zoneId: number, enterMs: number): void {
  db.insert(trackZones)
    .values({ trackId, zoneId, enterMs, exitMs: enterMs + 1000 })
    .run();
}

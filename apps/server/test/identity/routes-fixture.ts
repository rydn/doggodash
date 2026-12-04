// Rows and an app for the identity route tests (T11): dogs, embeddings with synthetic unit
// vectors (8-d, seeded), crop labels, spans and corrections, inserted the way ingest stores
// them. The routes run on the database gallery (the identity service is detached), so the tests
// do not depend on its debounced rebuilds.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  cropLabels,
  type Db,
  dogs,
  identitySpans,
  trackEmbeddings,
  trackIdentities,
} from "@doggodash/db";
import { type AudioApp, audioApp } from "../audio/fixtures.js";

export { T0 } from "../audio/fixtures.js";

export const DIM = 8;

export async function identityApp(): Promise<AudioApp> {
  const t = await audioApp();
  Object.defineProperty(t.services.analytics, "identity", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  mkdirSync(t.services.paths.cropsDir, { recursive: true });
  return t;
}

export function insertDog(db: Db, name: string, archived = false): number {
  return db
    .insert(dogs)
    .values({
      name,
      color: "#123456",
      createdMs: 0,
      updatedMs: 0,
      archivedMs: archived ? 1 : null,
    })
    .returning({ id: dogs.id })
    .get().id;
}

/** mulberry32 */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let seed = 1;

/** A unit vector near axis `axis` (small seeded noise). */
export function near(axis: number, noise = 0.05): Float32Array {
  const rand = prng(seed++);
  const v = new Float32Array(DIM);
  for (let i = 0; i < DIM; i++) v[i] = (rand() - 0.5) * 2 * noise;
  v[axis] = (v[axis] as number) + 1;
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  for (let i = 0; i < DIM; i++) v[i] = (v[i] as number) / n;
  return v;
}

export interface EmbeddingSpec {
  trackId: number;
  tsMs: number;
  cameraId?: string;
  lighting?: "day" | "ir";
  vector?: Float32Array;
  model?: string;
  /** true: write a crop JPEG under the crops dir; a string: store this crop_path as is. */
  crop?: boolean | string;
}

export function insertEmbedding(
  db: Db,
  spec: EmbeddingSpec,
  cropsDir?: string,
): { id: number; cropPath: string | null } {
  const uuid = randomUUID();
  const cameraId = spec.cameraId ?? "fake-1";
  let cropPath: string | null = null;
  if (spec.crop === true) {
    cropPath = `${cameraId}/${new Date(spec.tsMs).toISOString().slice(0, 10)}/${uuid}.jpg`;
    if (cropsDir) {
      const file = join(cropsDir, cropPath);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
  } else if (typeof spec.crop === "string") {
    cropPath = spec.crop;
  }
  const vector = spec.vector ?? near(0);
  const id = db
    .insert(trackEmbeddings)
    .values({
      uuid,
      trackId: spec.trackId,
      cameraId,
      tsMs: spec.tsMs,
      x: 0.1,
      y: 0.1,
      w: 0.2,
      h: 0.3,
      source: "main",
      lighting: spec.lighting ?? "day",
      pxH: 120,
      score: 0.9,
      stationary: false,
      model: spec.model ?? "fake",
      dim: vector.length,
      vector: Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength),
      posture: null,
      cropPath,
      createdMs: spec.tsMs,
    })
    .returning({ id: trackEmbeddings.id })
    .get().id;
  return { id, cropPath };
}

export function labelCrop(
  db: Db,
  embeddingId: number,
  identity: "dog" | "not_ours" | "unsure" | "bad_crop",
  dogId: number | null = null,
): void {
  db.insert(cropLabels)
    .values({ embeddingId, identity, dogId, posture: null, createdMs: 0, updatedMs: 0 })
    .run();
}

export function correctTrack(
  db: Db,
  trackId: number,
  correction: "dog" | "not_ours" | "mixed" | "not_a_dog",
  dogId: number | null = null,
): void {
  const status = correction;
  db.insert(trackIdentities)
    .values({
      trackId,
      correction,
      correctionDogId: correction === "dog" ? dogId : null,
      correctedMs: 1,
      effectiveStatus: status,
      effectiveDogId: correction === "dog" ? dogId : null,
    })
    .onConflictDoUpdate({
      target: trackIdentities.trackId,
      set: {
        correction,
        correctionDogId: correction === "dog" ? dogId : null,
        correctedMs: 1,
        effectiveStatus: status,
        effectiveDogId: correction === "dog" ? dogId : null,
      },
    })
    .run();
}

export function insertSpan(
  db: Db,
  spec: {
    startMs: number;
    endMs: number;
    cameraId?: string | null;
    heldOut?: boolean;
    complete?: boolean;
  },
): number {
  return db
    .insert(identitySpans)
    .values({
      cameraId: spec.cameraId ?? null,
      startMs: spec.startMs,
      endMs: spec.endMs,
      heldOut: spec.heldOut ?? false,
      complete: spec.complete ?? false,
      createdMs: 0,
      updatedMs: 0,
    })
    .returning({ id: identitySpans.id })
    .get().id;
}

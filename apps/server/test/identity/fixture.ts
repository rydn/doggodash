// Synthetic identity data for the T9 tests: dogs, tracks, samples, embeddings around one-hot
// class bases (seeded noise), labels, spans and an identity service on an in-memory database.
import { randomUUID } from "node:crypto";
import {
  cropLabels,
  type Db,
  type DbHandle,
  dogs,
  identitySpans,
  trackEmbeddings,
  trackSamples,
} from "@doggodash/db";
import type { ServerEvent, Settings } from "@doggodash/shared";
import { defaultIdentitySettings, EMBED_DIM } from "@doggodash/shared";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { blobFromVector } from "../../src/identity/gallery.js";
import { createIdentity, type IdentityService } from "../../src/identity/index.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { memoryDb, silentLogger, testConfigs } from "../helpers.js";

export const T0 = 1_764_000_000_000;
export const MODEL = "fake";

/** Seeded PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A unit vector near the one-hot base `k` (noise amplitude `noise`). */
export function near(k: number, random: () => number, noise = 0.15): Float32Array {
  const v = new Float32Array(EMBED_DIM);
  for (let i = 0; i < EMBED_DIM; i++) v[i] = (random() - 0.5) * noise * 0.2;
  v[k] = (v[k] as number) + 1;
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  for (let i = 0; i < EMBED_DIM; i++) v[i] = (v[i] as number) / n;
  return v;
}

export function setupDb(): DbHandle {
  const db = memoryDb();
  reconcileCameras(db.db, testConfigs("/tmp/unused").cameras, T0);
  return db;
}

export function insertDog(db: Db, name: string, archived = false): number {
  return db
    .insert(dogs)
    .values({
      name,
      color: "#336699",
      createdMs: T0,
      updatedMs: T0,
      archivedMs: archived ? T0 : null,
    })
    .returning({ id: dogs.id })
    .get().id;
}

export function insertEmbedding(
  db: Db,
  trackId: number,
  vector: Float32Array,
  opts: {
    tsMs?: number;
    lighting?: "day" | "ir";
    model?: string;
    cameraId?: string;
    posture?: Record<string, number> | null;
  } = {},
): number {
  return db
    .insert(trackEmbeddings)
    .values({
      uuid: randomUUID(),
      trackId,
      cameraId: opts.cameraId ?? "fake-1",
      tsMs: opts.tsMs ?? T0,
      x: 0.1,
      y: 0.1,
      w: 0.2,
      h: 0.2,
      source: "sub",
      lighting: opts.lighting ?? "day",
      pxH: 120,
      score: 0.9,
      stationary: false,
      model: opts.model ?? MODEL,
      dim: vector.length,
      vector: blobFromVector(vector),
      posture: opts.posture ? JSON.stringify(opts.posture) : null,
      cropPath: null,
      createdMs: T0,
    })
    .returning({ id: trackEmbeddings.id })
    .get().id;
}

export function label(
  db: Db,
  embeddingId: number,
  identity: "dog" | "not_ours" | "unsure" | "bad_crop" | null,
  dogId: number | null = null,
  posture: "lying" | "sitting" | "standing" | "other" | null = null,
): void {
  db.insert(cropLabels)
    .values({ embeddingId, identity, dogId, posture, createdMs: T0, updatedMs: T0 })
    .run();
}

/** A labelled track: `n` embeddings near base `k`, each labelled as `classOf`. */
export function labelledTrack(
  db: Db,
  random: () => number,
  k: number,
  classOf: { dogId: number } | "not_ours",
  opts: { n?: number; startMs?: number; lighting?: "day" | "ir"; cameraId?: string } = {},
): { trackId: number; embeddingIds: number[] } {
  const startMs = opts.startMs ?? T0;
  const { id } = insertTrack(db, { startMs, cameraId: opts.cameraId ?? "fake-1" });
  const ids: number[] = [];
  for (let i = 0; i < (opts.n ?? 4); i++) {
    const e = insertEmbedding(db, id, near(k, random), {
      tsMs: startMs + i * 1000,
      ...(opts.lighting ? { lighting: opts.lighting } : {}),
      ...(opts.cameraId ? { cameraId: opts.cameraId } : {}),
    });
    if (classOf === "not_ours") label(db, e, "not_ours");
    else label(db, e, "dog", classOf.dogId);
    ids.push(e);
  }
  return { trackId: id, embeddingIds: ids };
}

export function insertSpan(
  db: Db,
  startMs: number,
  endMs: number,
  opts: { heldOut?: boolean; cameraId?: string | null } = {},
): number {
  return db
    .insert(identitySpans)
    .values({
      cameraId: opts.cameraId ?? null,
      startMs,
      endMs,
      heldOut: opts.heldOut ?? false,
      complete: true,
      createdMs: T0,
      updatedMs: T0,
    })
    .returning({ id: identitySpans.id })
    .get().id;
}

/** 1 Hz samples from startMs: x advances by `step` per sample (box w 0.1 h 0.1). */
export function insertMovingSamples(
  db: Db,
  trackId: number,
  startMs: number,
  n: number,
  opts: {
    step?: number;
    x0?: number;
    y?: number;
    speed?: number | null;
    stationary?: boolean;
  } = {},
): void {
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({
      trackId,
      tsMs: startMs + i * 1000,
      x: Math.min(0.89, Math.max(0, (opts.x0 ?? 0.1) + i * (opts.step ?? 0))),
      y: opts.y ?? 0.5,
      w: 0.1,
      h: 0.1,
      score: 0.9,
      stationary: opts.stationary ?? false,
      speed: opts.speed === undefined ? null : opts.speed,
    });
  }
  if (rows.length > 0) db.insert(trackSamples).values(rows).run();
}

export interface Harness {
  db: DbHandle;
  identity: IdentityService;
  events: ServerEvent[];
  settings: Settings;
  /** Runs the queued background ticks until none is left (at most `max`, default 10 000). */
  drain(max?: number): void;
  /** Background ticks queued and not run yet. */
  pending(): number;
  now: { ms: number };
}

export function harness(db: DbHandle = setupDb(), opts: { chunk?: number } = {}): Harness {
  const events: ServerEvent[] = [];
  const queue: (() => void)[] = [];
  const effective = {
    analytics: { identity: defaultIdentitySettings() },
  } as unknown as Settings;
  const now = { ms: T0 + 3_600_000 };
  const identity = createIdentity(
    {
      db,
      log: silentLogger(),
      clock: { now: () => now.ms },
      events: { emit: (e) => events.push(e) },
      settings: { get: () => effective },
      paths: { cropsDir: "/tmp/unused-crops" },
    },
    {
      rebuildDebounceMs: 0,
      defer: (fn) => queue.push(fn),
      ...(opts.chunk === undefined ? {} : { chunk: opts.chunk }),
    },
  );
  return {
    db,
    identity,
    events,
    settings: effective,
    now,
    drain(max = 10_000) {
      for (let i = 0; i < max && queue.length > 0; i++) (queue.shift() as () => void)();
    },
    pending: () => queue.length,
  };
}

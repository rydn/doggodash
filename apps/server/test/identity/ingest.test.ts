import { randomUUID } from "node:crypto";
import {
  activitySegments,
  behaviourSamples,
  POSE_BYTES,
  trackEmbeddings,
  trackIdentities,
  trackSamples,
  tracks,
} from "@doggodash/db";
import type { DaemonEnvelope, DaemonMessage, Sample } from "@doggodash/shared/daemon";
import { encodeVector, isSpooled } from "@doggodash/shared/daemon";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIngest, type Ingest } from "../../src/analytics/ingest.js";
import { vectorFromBlob } from "../../src/identity/gallery.js";
import { silentLogger } from "../helpers.js";
import { type Harness, harness, insertDog, labelledTrack, near, rng, T0 } from "./fixture.js";

const BOOT = "0193aaaa-0000-7000-8000-000000000001";
let seq = 0;
const envelopes = (...bodies: DaemonMessage[]): DaemonEnvelope[] =>
  bodies.map((body) => ({ seq: isSpooled(body) ? ++seq : null, id: randomUUID(), tsMs: T0, body }));

const sample = (tsMs: number, x = 0.3, speed = 0.8): Sample => ({
  tsMs,
  box: [x, 0.4, 0.1, 0.1],
  score: 0.9,
  stationary: false,
  speed,
});

const start = (uuid: string, startMs: number, cls: "dog" | "person" = "dog"): DaemonMessage => ({
  type: "track.start",
  trackId: uuid,
  cameraId: "fake-1",
  class: cls,
  startMs,
  presetId: null,
  poseEpoch: 0,
  first: sample(startMs),
});

const update = (uuid: string, samples: Sample[]): DaemonMessage => ({
  type: "track.update",
  trackId: uuid,
  samples,
  zones: [],
  class: null,
});

const end = (uuid: string, endMs: number, maxSpeed = 1.25): DaemonMessage => ({
  type: "track.end",
  trackId: uuid,
  endMs,
  reason: "lost",
  class: "dog",
  best: sample(endMs - 1000),
  stats: {
    maxScore: 0.95,
    medianScore: 0.9,
    samples: 20,
    stationaryMs: 0,
    movingMs: 20_000,
    hits: { sub: 20, tile: 0, crop: 0 },
    maxSpeed,
  },
});

function embedding(
  uuid: string,
  tsMs: number,
  vector: Float32Array,
  overrides: {
    cropPath?: string | null;
    embeddingId?: string;
    model?: string;
    purpose?: "identity" | "behaviour";
    pose?: { model: string; keypoints: [number, number, number][] } | null;
  } = {},
): DaemonMessage {
  const embeddingId = overrides.embeddingId ?? randomUUID();
  return {
    type: "track.embedding",
    trackId: uuid,
    embeddingId,
    tsMs,
    box: [0.3, 0.4, 0.1, 0.1],
    source: "sub",
    lighting: "day",
    pxH: 96,
    score: 0.9,
    stationary: false,
    model: overrides.model ?? "fake",
    vector: encodeVector(vector),
    posture: null,
    cropPath:
      overrides.cropPath === undefined
        ? `fake-1/2025-11-24/${embeddingId}.jpg`
        : overrides.cropPath,
    purpose: overrides.purpose ?? "identity",
    pose: overrides.pose ?? null,
  };
}

const keypoints = (): [number, number, number][] =>
  Array.from({ length: 17 }, (_, k) => [0.3 + k * 0.001, 0.45, 0.8] as [number, number, number]);

describe("identity ingest", () => {
  let h: Harness;
  let ingest: Ingest;
  let dogA: number;
  beforeEach(() => {
    h = harness();
    const r = rng(1);
    dogA = insertDog(h.db.db, "A");
    const dogB = insertDog(h.db.db, "B");
    labelledTrack(h.db.db, r, 0, { dogId: dogA }, { n: 4 });
    labelledTrack(h.db.db, r, 1, { dogId: dogB }, { n: 4 });
    h.identity.start();
    ingest = createIngest({
      db: h.db,
      log: silentLogger(),
      clock: { now: () => h.now.ms },
      identity: h.identity,
    });
  });
  afterEach(() => {
    h.identity.stop();
    h.db.sqlite.close();
  });

  const trackId = (uuid: string) =>
    h.db.db.select({ id: tracks.id }).from(tracks).where(eq(tracks.uuid, uuid)).get()?.id as number;
  const identity = (id: number) =>
    h.db.db.select().from(trackIdentities).where(eq(trackIdentities.trackId, id)).get();

  it("stores embeddings, speeds and a pending identity, and votes in the frame", () => {
    const uuid = randomUUID();
    const r = rng(2);
    const first = ingest.ingest(envelopes(start(uuid, T0 + 100_000)), BOOT);
    const id = trackId(uuid);
    expect(first.startedTracks).toEqual([id]);
    expect(identity(id)).toMatchObject({ autoStatus: "pending", effectiveStatus: "pending" });

    const v = near(0, r);
    const e1 = embedding(uuid, T0 + 101_000, v);
    const out = ingest.ingest(
      envelopes(
        update(uuid, [sample(T0 + 101_000, 0.31, 0.7)]),
        e1,
        embedding(uuid, T0 + 102_000, near(0, r)),
      ),
      BOOT,
    );
    expect(out.embeddedTracks).toEqual([id]);
    const stored = h.db.db
      .select()
      .from(trackEmbeddings)
      .where(eq(trackEmbeddings.trackId, id))
      .all();
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({
      cameraId: "fake-1",
      model: "fake",
      dim: 384,
      source: "sub",
      pxH: 96,
      cropPath: (e1 as { cropPath: string }).cropPath,
    });
    expect(Array.from(vectorFromBlob(stored[0]?.vector as Buffer))).toEqual(Array.from(v));
    const speeds = h.db.db
      .select({ speed: trackSamples.speed })
      .from(trackSamples)
      .where(eq(trackSamples.trackId, id))
      .all()
      .map((s) => s.speed);
    expect(speeds).toEqual([0.8, 0.7]);
    // Two confident votes while open: dog A already.
    expect(identity(id)).toMatchObject({ autoStatus: "dog", autoDogId: dogA, embeddings: 2 });
    expect(out.events).toContainEqual({
      type: "track.identity",
      trackId: id,
      cameraId: "fake-1",
      status: "dog",
      dogId: dogA,
    });
  });

  it("skips unknown tracks, replays and refused crop paths", () => {
    const uuid = randomUUID();
    ingest.ingest(envelopes(start(uuid, T0 + 100_000)), BOOT);
    const id = trackId(uuid);
    const r = rng(3);
    const replay = embedding(uuid, T0 + 101_000, near(0, r));
    const unknown = ingest.ingest(envelopes(embedding(randomUUID(), T0, near(0, r))), BOOT);
    expect(unknown.embeddedTracks).toEqual([]);
    ingest.ingest(envelopes(replay), BOOT);
    // Same embeddingId in a new envelope: ignored.
    const again = ingest.ingest(envelopes(replay), BOOT);
    expect(again.embeddedTracks).toEqual([]);
    const bad = ingest.ingest(
      envelopes(embedding(uuid, T0 + 103_000, near(0, r), { cropPath: "../../etc/passwd" })),
      BOOT,
    );
    expect(bad.embeddedTracks).toEqual([id]);
    const rows = h.db.db
      .select()
      .from(trackEmbeddings)
      .where(eq(trackEmbeddings.trackId, id))
      .all();
    expect(rows).toHaveLength(2);
    expect(rows[1]?.cropPath).toBeNull();
  });

  it("derives activity on track end and re-votes on embeddings that arrive after it", () => {
    const uuid = randomUUID();
    const r = rng(4);
    const t = T0 + 200_000;
    const samples = Array.from({ length: 20 }, (_, i) =>
      sample(t + 1000 + i * 1000, 0.3 + i * 0.004),
    );
    ingest.ingest(envelopes(start(uuid, t), update(uuid, samples)), BOOT);
    const id = trackId(uuid);
    const ended = ingest.ingest(envelopes(end(uuid, t + 21_000)), BOOT);
    expect(ended.endedTracks).toEqual([id]);
    expect(ended.events).toContainEqual({ type: "activity.updated", trackId: id });
    expect(h.db.db.select().from(tracks).where(eq(tracks.id, id)).get()?.maxSpeed).toBe(1.25);
    expect(identity(id)).toMatchObject({ autoStatus: "unknown", effectiveStatus: "unknown" });
    const segs = () =>
      h.db.db.select().from(activitySegments).where(eq(activitySegments.trackId, id)).all();
    expect(segs().length).toBeGreaterThan(0);
    expect(segs().every((s) => s.dogId === null)).toBe(true);

    // The embed thread lags: two embeddings arrive after track.end.
    const late = ingest.ingest(
      envelopes(embedding(uuid, t + 5000, near(0, r)), embedding(uuid, t + 9000, near(0, r))),
      BOOT,
    );
    expect(late.embeddedTracks).toEqual([id]);
    expect(identity(id)).toMatchObject({ effectiveStatus: "dog", effectiveDogId: dogA });
    expect(segs().every((s) => s.dogId === dogA)).toBe(true);
    expect(late.events).toContainEqual({ type: "activity.updated", trackId: id });
  });

  it("gives person tracks no identity and closes stale tracks through the hook", () => {
    const person = randomUUID();
    ingest.ingest(envelopes(start(person, T0 + 100_000, "person")), BOOT);
    expect(identity(trackId(person))).toBeUndefined();

    const dog = randomUUID();
    ingest.ingest(
      envelopes(
        start(dog, T0 + 300_000),
        update(dog, [sample(T0 + 301_000), sample(T0 + 302_000)]),
      ),
      BOOT,
    );
    const events = ingest.closeStaleTracks("another-boot", 0);
    const id = trackId(dog);
    expect(events).toContainEqual({ type: "track.ended", cameraId: "fake-1", trackId: id });
    expect(identity(id)).toMatchObject({ autoStatus: "unknown" });
  });

  it("routes behaviour samples to behaviour_samples, never to identity (phase 6)", () => {
    const uuid = randomUUID();
    const r = rng(9);
    ingest.ingest(
      envelopes(start(uuid, T0 + 100_000), update(uuid, [sample(T0 + 100_500, 0.3, 0.2)])),
      BOOT,
    );
    const id = trackId(uuid);
    const before = identity(id);
    const behaviour = embedding(uuid, T0 + 101_000, near(0, r), {
      purpose: "behaviour",
      cropPath: null,
      pose: { model: "fake", keypoints: keypoints() },
    });
    const out = ingest.ingest(envelopes(behaviour), BOOT);
    expect(out.embeddedTracks).toEqual([]);
    expect(
      h.db.db.select().from(trackEmbeddings).where(eq(trackEmbeddings.trackId, id)).all(),
    ).toHaveLength(0);
    const rows = h.db.db
      .select()
      .from(behaviourSamples)
      .where(eq(behaviourSamples.trackId, id))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cameraId: "fake-1",
      model: "fake",
      dim: 384,
      poseModel: "fake",
      speed: 0.2,
    });
    expect(rows[0]?.vector.byteLength).toBe(384 * 2);
    expect(rows[0]?.pose?.byteLength).toBe(POSE_BYTES);
    // A replay is ignored; identity did not vote on it.
    ingest.ingest(envelopes(behaviour), BOOT);
    expect(
      h.db.db.select().from(behaviourSamples).where(eq(behaviourSamples.trackId, id)).all(),
    ).toHaveLength(1);
    expect(identity(id)).toEqual(before);
  });

  it("stores the pose of an identity embedding next to its vector", () => {
    const uuid = randomUUID();
    ingest.ingest(envelopes(start(uuid, T0 + 100_000)), BOOT);
    const id = trackId(uuid);
    ingest.ingest(
      envelopes(
        embedding(uuid, T0 + 101_000, near(0, rng(4)), {
          pose: { model: "fake", keypoints: keypoints() },
        }),
        embedding(uuid, T0 + 102_000, near(0, rng(5))),
      ),
      BOOT,
    );
    const rows = h.db.db
      .select({ pose: trackEmbeddings.pose, poseModel: trackEmbeddings.poseModel })
      .from(trackEmbeddings)
      .where(eq(trackEmbeddings.trackId, id))
      .all();
    expect(rows.map((r) => r.poseModel)).toEqual(["fake", null]);
    expect(rows[0]?.pose?.byteLength).toBe(POSE_BYTES);
    expect(rows[1]?.pose).toBeNull();
  });
});

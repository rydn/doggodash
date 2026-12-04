import { activitySegments, type DbHandle, trackIdentities } from "@doggodash/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IdentityError } from "../../src/identity/index.js";
import { readGalleryRev } from "../../src/identity/settings.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import {
  type Harness,
  harness,
  insertDog,
  insertEmbedding,
  insertMovingSamples,
  label,
  labelledTrack,
  near,
  rng,
  T0,
} from "./fixture.js";

const row = (db: DbHandle, trackId: number) =>
  db.db.select().from(trackIdentities).where(eq(trackIdentities.trackId, trackId)).get();

/** An ended unlabelled track with `n` embeddings near base k (plus samples, for activity). */
function probe(
  h: Harness,
  k: number,
  n: number,
  seed: number,
  endMs: number | null = T0 + 600_000 + 20_000,
) {
  const r = rng(seed);
  const { id } = insertTrack(h.db.db, { startMs: T0 + 600_000, endMs });
  insertMovingSamples(h.db.db, id, T0 + 600_000, 20, { speed: 0.8, step: 0.005 });
  const ids = [];
  for (let i = 0; i < n; i++) {
    ids.push(insertEmbedding(h.db.db, id, near(k, r), { tsMs: T0 + 600_000 + i * 1000 }));
  }
  return { id, embeddingIds: ids };
}

describe("track identities", () => {
  let h: Harness;
  let a: number;
  let b: number;
  beforeEach(() => {
    h = harness();
    const r = rng(42);
    a = insertDog(h.db.db, "A");
    b = insertDog(h.db.db, "B");
    labelledTrack(h.db.db, r, 0, { dogId: a }, { n: 4 });
    labelledTrack(h.db.db, r, 1, { dogId: b }, { n: 4 });
    labelledTrack(h.db.db, r, 2, "not_ours", { n: 4 });
    h.identity.start();
  });
  afterEach(() => {
    h.identity.stop();
    h.db.sqlite.close();
  });

  it("votes the majority dog and stores auto and effective", () => {
    const { id } = probe(h, 0, 3, 7);
    expect(h.identity.recomputeTrack(id)).toEqual({ status: "dog", dogId: a });
    expect(row(h.db, id)).toMatchObject({
      autoStatus: "dog",
      autoDogId: a,
      autoConfidence: 1,
      embeddings: 3,
      galleryRev: h.identity.gallery().rev,
      correction: null,
      effectiveStatus: "dog",
      effectiveDogId: a,
    });
    expect(JSON.parse(row(h.db, id)?.autoVotes ?? "{}")).toMatchObject({
      dogs: { [a]: 3 },
      total: 3,
    });
    expect(h.events).toContainEqual({
      type: "track.identity",
      trackId: id,
      cameraId: "fake-1",
      status: "dog",
      dogId: a,
    });
  });

  it("keeps the model output beside a correction and moves the activity rows", () => {
    const { id } = probe(h, 0, 3, 8);
    h.identity.recomputeTrack(id);
    h.identity.rederive({ from: 0, to: T0 + 10_000_000 });
    h.drain();
    const segs = () =>
      h.db.db.select().from(activitySegments).where(eq(activitySegments.trackId, id)).all();
    expect(segs().length).toBeGreaterThan(0);
    expect(segs().every((s) => s.dogId === a)).toBe(true);

    expect(h.identity.setCorrection(id, { kind: "dog", dogId: b })).toEqual({
      status: "dog",
      dogId: b,
    });
    expect(row(h.db, id)).toMatchObject({
      autoStatus: "dog",
      autoDogId: a,
      correction: "dog",
      correctionDogId: b,
      effectiveStatus: "dog",
      effectiveDogId: b,
    });
    expect(segs().every((s) => s.dogId === b)).toBe(true);
    // A later recompute never overwrites the correction.
    h.identity.recomputeTrack(id);
    expect(row(h.db, id)).toMatchObject({ autoDogId: a, effectiveDogId: b });

    expect(h.identity.setCorrection(id, { kind: "mixed" })).toEqual({
      status: "mixed",
      dogId: null,
    });
    expect(segs().every((s) => s.dogId === null)).toBe(true);
    expect(h.identity.clearCorrection(id)).toEqual({ status: "dog", dogId: a });
    expect(row(h.db, id)).toMatchObject({ correction: null, correctedMs: null });
    expect(segs().every((s) => s.dogId === a)).toBe(true);
  });

  it("refuses corrections to unknown or archived dogs and non-dog tracks", () => {
    const { id } = probe(h, 0, 1, 9);
    const gone = insertDog(h.db.db, "Gone", true);
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return err instanceof IdentityError ? err.code : String(err);
      }
      return "no error";
    };
    expect(code(() => h.identity.setCorrection(id, { kind: "dog", dogId: 999 }))).toBe(
      "unknown_dog",
    );
    expect(code(() => h.identity.setCorrection(id, { kind: "dog", dogId: gone }))).toBe(
      "archived_dog",
    );
    expect(code(() => h.identity.setCorrection(id, { kind: "dog" }))).toBe("bad_request");
    const person = insertTrack(h.db.db, { startMs: T0, class: "person" }).id;
    expect(code(() => h.identity.setCorrection(person, { kind: "not_ours" }))).toBe(
      "not_dog_group",
    );
    expect(code(() => h.identity.setCorrection(123_456, { kind: "not_ours" }))).toBe("not_found");
  });

  it("stays unknown while a dog has no gallery in the lighting, then follows a rebuild", () => {
    const c = insertDog(h.db.db, "C");
    h.identity.rebuild("dog added");
    h.drain();
    const { id } = probe(h, 3, 3, 10);
    expect(h.identity.recomputeTrack(id)).toEqual({ status: "unknown", dogId: null });
    expect(JSON.parse(row(h.db, id)?.autoVotes ?? "{}").reason).toBe("gallery_incomplete");

    const before = readGalleryRev(h.db.db);
    labelledTrack(h.db.db, rng(11), 3, { dogId: c }, { n: 3, startMs: T0 + 5000 });
    h.identity.rebuild("labels");
    expect(readGalleryRev(h.db.db)).toBe(before + 1);
    expect(h.events).toContainEqual({ type: "identity.gallery", rev: before + 1 });
    h.drain(); // the re-identify job
    expect(row(h.db, id)).toMatchObject({
      effectiveStatus: "dog",
      effectiveDogId: c,
      galleryRev: before + 1,
    });
  });

  it("matches live with leave-one-out and predicts single crops", () => {
    // A track whose own labels are the only gallery of dog C in the day lighting.
    const c = insertDog(h.db.db, "C");
    const own = labelledTrack(h.db.db, rng(12), 5, { dogId: c }, { n: 3, startMs: T0 + 7000 });
    h.identity.rebuild("labels");
    h.drain();
    const inSample = h.identity.matchTrackLive(own.trackId);
    expect(inSample).toMatchObject({ status: "dog", dogId: c });
    expect(inSample?.embeddings.map((e) => e.prediction?.vote)).toEqual(["dog", "dog", "dog"]);
    const loo = h.identity.matchTrackLive(own.trackId, { leaveOneOut: true });
    expect(loo?.status).toBe("unknown");
    expect(h.identity.matchTrackLive(999_999)).toBeNull();

    expect(
      h.identity.predict({ vector: near(1, rng(13)), lighting: "day", model: "fake" }),
    ).toMatchObject({
      vote: "dog",
      dogId: b,
    });
    expect(
      h.identity.predict({ vector: near(1, rng(13)), lighting: "ir", model: "fake" }),
    ).toBeNull();
    expect(
      h.identity.predict({ vector: near(1, rng(13)), lighting: "day", model: "other" }),
    ).toBeNull();
  });

  it("rebuilds the gallery after a correction and reports status", () => {
    const { id, embeddingIds } = probe(h, 0, 3, 14);
    const rev = h.identity.gallery().rev;
    h.identity.setCorrection(id, { kind: "not_ours" });
    expect(h.identity.gallery().rev).toBe(rev + 1);
    expect(h.identity.snapshot().members.get(embeddingIds[0] as number)).toBe("not_ours");
    label(h.db.db, embeddingIds[0] as number, "bad_crop");
    h.identity.rebuild("label");
    expect(h.identity.snapshot().members.has(embeddingIds[0] as number)).toBe(false);
    expect(h.identity.status()).toMatchObject({
      enabled: true,
      galleryModel: "fake",
      galleryRev: rev + 2,
      decisive: { day: true, ir: false },
    });
  });

  it("re-keys the gallery when the daemon reports a new model", () => {
    h.identity.setModel({ name: "dinov2-s", sha256: "ab".repeat(32), dim: 384, postureHead: null });
    expect(h.identity.status().model).toBe("dinov2-s:abababababab");
    expect(h.identity.gallery()).toMatchObject({ model: "dinov2-s:abababababab" });
    expect(h.identity.gallery().warnings).toContain("model_changed");
    expect(h.identity.modelKey("dinov2-s")).toBe("dinov2-s:abababababab");
    expect(h.identity.modelKey("fake")).toBe("fake");
  });
});

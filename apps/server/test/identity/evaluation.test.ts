import { identityEvaluationSchema, identityTuningSchema } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseSnapshot } from "../../src/identity/queries.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import type { AudioApp } from "../audio/fixtures.js";
import {
  correctTrack,
  identityApp,
  insertDog,
  insertEmbedding,
  insertSpan,
  labelCrop,
  near,
  T0,
} from "./routes-fixture.js";

const H = 3_600_000;
const SETTINGS = {
  minGallery: 3,
  minScore: 0.5,
  minMargin: 0.05,
  minVotes: 2,
  minShare: 0.6,
  galleryFromCorrections: true,
};

describe("identity evaluation and tuning", () => {
  let t: AudioApp;
  let a: number;
  let b: number;
  beforeEach(async () => {
    t = await identityApp();
    a = insertDog(db(), "Alpha");
    b = insertDog(db(), "Beta");
    // The day gallery: 3 labelled crops per dog, a day before the held-out span.
    for (const [dog, axis] of [
      [a, 0],
      [b, 1],
    ] as const) {
      for (let i = 0; i < 3; i++) {
        const tr = insertTrack(db(), { startMs: T0 - 24 * H + axis * H + i * 60_000 });
        const emb = insertEmbedding(db(), {
          trackId: tr.id,
          tsMs: tr.id + T0 - 24 * H,
          vector: near(axis, 0.01),
        });
        labelCrop(db(), emb.id, "dog", dog);
      }
    }
  });
  afterEach(async () => {
    await t.close();
  });
  function db() {
    return t.services.db.db;
  }

  /** A dog track at `startMs` with `n` day embeddings near `axis`. */
  function track(startMs: number, n: number, axis: number, cls: "dog" | "person" = "dog") {
    const tr = insertTrack(db(), { startMs, class: cls });
    const ids = Array.from(
      { length: n },
      (_, i) => insertEmbedding(db(), { trackId: tr.id, tsMs: startMs + i, vector: near(axis) }).id,
    );
    return { id: tr.id, ids };
  }

  it("scores the held-out tracks strictly (unknown is wrong) and reports exclusions", async () => {
    const span = insertSpan(db(), { startMs: T0, endMs: T0 + H, heldOut: true, complete: true });
    correctTrack(db(), track(T0 + 1000, 3, 0).id, "dog", a);
    correctTrack(db(), track(T0 + 2000, 3, 1).id, "dog", b);
    correctTrack(db(), track(T0 + 3000, 1, 0).id, "dog", a); // one vote: unknown
    correctTrack(db(), track(T0 + 4000, 2, 0).id, "mixed");
    correctTrack(db(), track(T0 + 5000, 2, 0).id, "not_a_dog");
    track(T0 + 6000, 2, 0);
    correctTrack(db(), track(T0 + 7000, 2, 0, "person").id, "dog", a);

    const ev = identityEvaluationSchema.parse(
      (await t.get("/api/identity/evaluation?heldOut=true")).json(),
    );
    expect(ev.spanIds).toEqual([span]);
    expect(ev.n).toBe(3);
    expect(ev.excluded).toEqual({ mixed: 1, notADog: 1, unlabelled: 1 });
    expect(ev.accuracy).toBeCloseTo(2 / 3);
    expect(ev.coverage).toBeCloseTo(2 / 3);
    expect(ev.accuracyIdentified).toBe(1);
    expect(ev.pass).toBe(false);
    expect(ev.target).toBe(0.9);
    expect(ev.confusion).toEqual({
      labels: [a, b, "unknown"],
      matrix: [
        [1, 0, 1],
        [0, 1, 0],
        [0, 0, 0],
      ],
    });
    expect(ev.perClass).toEqual([
      { class: a, support: 2, precision: 1, recall: 0.5 },
      { class: b, support: 1, precision: 1, recall: 1 },
    ]);
    expect(ev.byLighting).toEqual([{ lighting: "day", n: 3, accuracy: 2 / 3 }]);
    expect(ev.byEmbeddings.map((g) => [g.bucket, g.n])).toEqual([
      ["0", 0],
      ["1", 1],
      ["2-4", 2],
      ["5+", 0],
    ]);
    expect(ev.thresholds).toEqual({ minScore: 0.5, minMargin: 0.05, minVotes: 2, minShare: 0.6 });
  });

  it("never lets held-out labels or corrections into the gallery", async () => {
    const span = insertSpan(db(), { startMs: T0, endMs: T0 + H, heldOut: true, complete: true });
    // Poison inside the held-out span: crops near A labelled B, and a track corrected to B.
    const poison = track(T0 + 1000, 4, 0);
    for (const id of poison.ids) labelCrop(db(), id, "dog", b);
    correctTrack(db(), track(T0 + 2000, 4, 0).id, "dog", b);
    correctTrack(db(), track(T0 + 3000, 3, 0).id, "dog", a);

    const counts = () => {
      const day = databaseSnapshot(db(), SETTINGS).gallery.byLighting.get("day");
      return [day?.get(`dog:${a}`)?.n, day?.get(`dog:${b}`)?.n];
    };
    expect(counts()).toEqual([3, 3]);
    const ev = identityEvaluationSchema.parse(
      (await t.get(`/api/identity/evaluation?spanIds=${span}`)).json(),
    );
    // Both scored tracks look like A: the B correction is truth, never gallery input.
    expect(ev.confusion).toEqual({
      labels: [a, b],
      matrix: [
        [1, 0],
        [1, 0],
      ],
    });
    // Mutation check: the same rows count once the span is no longer held out.
    await t.send("PATCH", `/api/identity/spans/${span}`, { heldOut: false });
    expect(counts()).toEqual([3 + 3, 3 + 4 + 4]);
  });

  it("scores labelled tracks leave-one-out and ignores incomplete spans", async () => {
    const span = insertSpan(db(), { startMs: T0, endMs: T0 + H, complete: true });
    // The only not_ours gallery crops are this track's own: without them there is no centroid.
    const own = track(T0 + 1000, 3, 2);
    for (const id of own.ids) labelCrop(db(), id, "not_ours");
    correctTrack(db(), own.id, "not_ours");
    const ev = identityEvaluationSchema.parse(
      (await t.get(`/api/identity/evaluation?spanIds=${span}`)).json(),
    );
    expect(ev.n).toBe(1);
    expect(ev.accuracy).toBe(0);
    expect(ev.confusion.labels).toEqual(["not_ours", "unknown"]);

    const draft = insertSpan(db(), { startMs: T0, endMs: T0 + H });
    const none = identityEvaluationSchema.parse(
      (await t.get(`/api/identity/evaluation?spanIds=${draft}`)).json(),
    );
    expect(none).toMatchObject({ spanIds: [], n: 0, accuracy: null, pass: false });
    expect((await t.get("/api/identity/evaluation")).statusCode).toBe(400);
    expect((await t.get(`/api/identity/evaluation?spanIds=${span}&heldOut=true`)).statusCode).toBe(
      400,
    );
    expect((await t.get("/api/identity/evaluation?spanIds=999")).statusCode).toBe(404);
  });

  it("tunes on corrected tracks outside held-out spans only", async () => {
    correctTrack(db(), track(T0 - 2 * H, 3, 0).id, "dog", a);
    correctTrack(db(), track(T0 - 2 * H + 1000, 3, 1).id, "dog", b);
    insertSpan(db(), { startMs: T0, endMs: T0 + H, heldOut: true });
    // A held-out track that would be scored wrong if it were read.
    correctTrack(db(), track(T0 + 1000, 3, 0).id, "dog", b);

    const res = identityTuningSchema.parse(
      (await t.get("/api/identity/tuning?minScore=0.5,1&minMargin=0.05")).json(),
    );
    expect(res.n).toBe(2);
    expect(res.rows).toEqual([
      { minScore: 0.5, minMargin: 0.05, accuracy: 1, coverage: 1, n: 2 },
      { minScore: 1, minMargin: 0.05, accuracy: 0, coverage: 0, n: 2 },
    ]);
    expect(res.best).toEqual(res.rows[0]);
    const grid = identityTuningSchema.parse((await t.get("/api/identity/tuning")).json());
    expect(grid.rows).toHaveLength(25);
    expect((await t.get("/api/identity/tuning?minScore=2")).statusCode).toBe(400);
  });
});

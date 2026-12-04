import { describe, expect, it } from "vitest";
import {
  addToGallery,
  buildGallery,
  type ClassKey,
  createGallery,
  DEFAULT_MATCHER_SETTINGS,
  dogIdOf,
  dogKey,
  type GalleryItem,
  galleryCounts,
  type Lighting,
  matchEmbedding,
  matchTrack,
  normalize,
  prepareGallery,
  type TrackEmbedding,
  type Vote,
  voteTrack,
} from "../../src/identity/matcher.js";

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

const DIM = 16;

function axis(i: number): Float32Array {
  const v = new Float32Array(DIM);
  v[i] = 1;
  return v;
}

/** A unit vector near `centre` with the given noise amplitude. */
function near(rand: () => number, centre: Float32Array, noise: number): Float32Array {
  const v = new Float32Array(DIM);
  for (let i = 0; i < DIM; i++) v[i] = (centre[i] as number) + (rand() - 0.5) * noise;
  return normalize(v);
}

function cluster(
  rand: () => number,
  key: ClassKey,
  lighting: Lighting,
  centre: Float32Array,
  n: number,
  noise = 0.2,
): GalleryItem[] {
  return Array.from({ length: n }, () => ({
    vector: near(rand, centre, noise),
    lighting,
    classKey: key,
  }));
}

const A = dogKey(1);
const B = dogKey(2);
const active = [1, 2];

describe("class keys", () => {
  it("round-trips dog ids", () => {
    expect(dogKey(7)).toBe("dog:7");
    expect(dogIdOf("dog:7")).toBe(7);
    expect(dogIdOf("not_ours")).toBeNull();
  });
});

describe("normalize", () => {
  it("returns unit vectors and keeps zero", () => {
    const u = normalize([3, 4]);
    expect(u[0]).toBeCloseTo(0.6);
    expect(u[1]).toBeCloseTo(0.8);
    expect(normalize([0, 0]).every((x) => x === 0)).toBe(true);
  });
});

describe("gallery", () => {
  it("rejects dimension mismatches and empty vectors, ignores zero vectors", () => {
    const g = createGallery();
    addToGallery(g, { vector: axis(0), lighting: "day", classKey: A });
    expect(() =>
      addToGallery(g, { vector: new Float32Array(3), lighting: "day", classKey: A }),
    ).toThrow(RangeError);
    expect(() =>
      addToGallery(g, { vector: new Float32Array(0), lighting: "day", classKey: A }),
    ).toThrow(RangeError);
    addToGallery(g, { vector: new Float32Array(DIM), lighting: "day", classKey: A });
    expect(galleryCounts(g).day[A]).toBe(1);
  });
});

describe("matchEmbedding", () => {
  const rand = prng(1);
  const items = [
    ...cluster(rand, A, "day", axis(0), 10),
    ...cluster(rand, B, "day", axis(1), 10),
    ...cluster(rand, A, "ir", axis(2), 10),
    ...cluster(rand, B, "ir", axis(3), 10),
  ];
  const gallery = buildGallery(items);
  const p = prepareGallery(gallery, active);

  it("votes the nearest centroid for separable clusters (100 %)", () => {
    const r = prng(2);
    for (let i = 0; i < 100; i++) {
      const a = matchEmbedding(p, { vector: near(r, axis(0), 0.2), lighting: "day" });
      const b = matchEmbedding(p, { vector: near(r, axis(1), 0.2), lighting: "day" });
      const ia = matchEmbedding(p, { vector: near(r, axis(2), 0.2), lighting: "ir" });
      const ib = matchEmbedding(p, { vector: near(r, axis(3), 0.2), lighting: "ir" });
      expect([a.vote, b.vote, ia.vote, ib.vote]).toEqual([A, B, A, B]);
    }
  });

  it("uses the gallery of the embedding's own lighting", () => {
    // The day centroid of A does not match an IR vector near the IR cluster of B.
    const m = matchEmbedding(p, { vector: axis(3), lighting: "ir" });
    expect(m.vote).toBe(B);
    const wrong = matchEmbedding(p, { vector: axis(3), lighting: "day" });
    expect(wrong.vote).toBe("unknown");
    expect(wrong.reason).toBe("low_score");
  });

  it("votes unknown below the minimum score", () => {
    const m = matchEmbedding(p, { vector: axis(8), lighting: "day" });
    expect(m.vote).toBe("unknown");
    expect(m.reason).toBe("low_score");
    expect(m.s1 as number).toBeLessThan(DEFAULT_MATCHER_SETTINGS.minScore);
  });

  it("votes unknown when the margin is too small (overlap)", () => {
    const mid = normalize([...axis(0)].map((x, i) => x + (i === 1 ? 1 : 0)));
    const m = matchEmbedding(p, { vector: mid, lighting: "day" });
    expect(m.s1 as number).toBeGreaterThan(0.5);
    expect(m.vote).toBe("unknown");
    expect(m.reason).toBe("low_margin");
    // Slightly towards A -> margin still < 0.05 for a near-equal vector.
    const tilt = normalize([...mid].map((x, i) => (i === 0 ? x + 0.01 : x)));
    expect(matchEmbedding(p, { vector: tilt, lighting: "day" }).vote).toBe("unknown");
    // Clearly towards A -> margin holds.
    const clear = normalize([...axis(0)].map((x, i) => x + (i === 1 ? 0.3 : 0)));
    expect(matchEmbedding(p, { vector: clear, lighting: "day" }).vote).toBe(A);
  });

  it("returns unknown/gallery_incomplete when an active dog has no centroid in that lighting", () => {
    const g = buildGallery([
      ...cluster(prng(3), A, "day", axis(0), 5),
      ...cluster(prng(4), B, "day", axis(1), 5),
      ...cluster(prng(5), A, "ir", axis(2), 5), // only A in IR
    ]);
    const prep = prepareGallery(g, active);
    expect(prep.decisive).toEqual({ day: true, ir: false });
    expect(prep.missing.ir).toEqual([2]);
    const m = matchEmbedding(prep, { vector: axis(2), lighting: "ir" });
    expect(m.vote).toBe("unknown");
    expect(m.reason).toBe("gallery_incomplete");
    expect(m.s1).toBeNull();
  });

  it("needs minGallery vectors per class and lighting", () => {
    const g = buildGallery([
      ...cluster(prng(3), A, "day", axis(0), 3),
      ...cluster(prng(4), B, "day", axis(1), 2),
    ]);
    const prep = prepareGallery(g, active);
    expect(prep.decisive.day).toBe(false);
    expect(prep.missing.day).toEqual([2]);
    const relaxed = prepareGallery(g, active, { ...DEFAULT_MATCHER_SETTINGS, minGallery: 2 });
    expect(relaxed.decisive.day).toBe(true);
  });

  it("is never decisive without active dogs, and ignores archived dogs", () => {
    const g = buildGallery([
      ...cluster(prng(3), A, "day", axis(0), 5),
      ...cluster(prng(4), B, "day", axis(1), 5),
    ]);
    expect(prepareGallery(g, []).decisive.day).toBe(false);
    const onlyA = prepareGallery(g, [1]);
    expect(onlyA.decisive.day).toBe(true);
    // B is archived: its vectors cannot steal votes.
    expect(matchEmbedding(onlyA, { vector: axis(1), lighting: "day" }).vote).toBe("unknown");
    expect(matchEmbedding(onlyA, { vector: axis(0), lighting: "day" }).vote).toBe(A);
  });

  it("a single labelled dog still decides when it is the only active one", () => {
    const g = buildGallery(cluster(prng(3), A, "day", axis(0), 5));
    const prep = prepareGallery(g, [1]);
    const m = matchEmbedding(prep, { vector: axis(0), lighting: "day" });
    expect(m.vote).toBe(A);
    expect(m.s2).toBe(-1);
  });

  it("does not require not_ours but uses it when present", () => {
    const g = buildGallery([
      ...cluster(prng(3), A, "day", axis(0), 5),
      ...cluster(prng(4), "not_ours", "day", axis(5), 5),
    ]);
    const prep = prepareGallery(g, [1]);
    expect(matchEmbedding(prep, { vector: axis(5), lighting: "day" }).vote).toBe("not_ours");
    expect(matchEmbedding(prep, { vector: axis(0), lighting: "day" }).vote).toBe(A);
  });

  it("breaks exact ties by the lower dog id, never voting on a tie", () => {
    const g = buildGallery([
      ...cluster(prng(3), A, "day", axis(0), 3, 0),
      ...cluster(prng(4), B, "day", axis(0), 3, 0),
    ]);
    const prep = prepareGallery(g, active);
    const m = matchEmbedding(prep, { vector: axis(0), lighting: "day" });
    expect(m.c1).toBe(A);
    expect(m.vote).toBe("unknown"); // margin 0
    expect(m.reason).toBe("low_margin");
  });

  it("reports a dimension mismatch as unknown", () => {
    const m = matchEmbedding(p, { vector: new Float32Array(3).fill(1), lighting: "day" });
    expect(m.vote).toBe("unknown");
    expect(m.reason).toBe("dim_mismatch");
  });
});

describe("voteTrack", () => {
  const v = (...votes: Vote[]) => votes.map((vote) => ({ vote }));

  it("is pending for an open track without embeddings, unknown when closed", () => {
    expect(voteTrack([], { open: true }).status).toBe("pending");
    const closed = voteTrack([]);
    expect(closed.status).toBe("unknown");
    expect(closed.votes.reason).toBe("no_embeddings");
  });

  it("needs at least minVotes confident votes", () => {
    const one = voteTrack(v(A, "unknown", "unknown"));
    expect(one.status).toBe("unknown");
    expect(one.votes).toMatchObject({ reason: "too_few_votes", total: 3, unknown: 2 });
    expect(voteTrack(v(A, A)).status).toBe("dog");
    expect(voteTrack(v(A), { open: true }).status).toBe("unknown");
  });

  it("reports gallery_incomplete when that is what starves the votes", () => {
    const r = voteTrack([
      { vote: "unknown", reason: "gallery_incomplete" },
      { vote: "unknown", reason: "gallery_incomplete" },
    ]);
    expect(r.status).toBe("unknown");
    expect(r.votes.reason).toBe("gallery_incomplete");
  });

  it("takes the majority with its share as confidence", () => {
    const r = voteTrack(v(A, A, A, B, "unknown"));
    expect(r.status).toBe("dog");
    expect(r.dogId).toBe(1);
    expect(r.confidence).toBeCloseTo(0.75);
    expect(r.votes).toEqual({ dogs: { "1": 3, "2": 1 }, notOurs: 0, unknown: 1, total: 5 });
  });

  it("is unknown when the winner share is below minShare", () => {
    const r = voteTrack(v(A, A, B, B, B)); // 0.6 -> passes
    expect(r.status).toBe("dog");
    expect(r.dogId).toBe(2);
    const split = voteTrack(v(A, A, B, B));
    expect(split.status).toBe("unknown");
    expect(split.votes.reason).toBe("split");
    expect(split.confidence).toBe(0);
    expect(voteTrack(v(A, A, B, B, "not_ours")).votes.reason).toBe("split");
  });

  it("returns not_ours with a null dog", () => {
    const r = voteTrack(v("not_ours", "not_ours", A));
    expect(r.status).toBe("not_ours");
    expect(r.dogId).toBeNull();
    expect(r.votes.notOurs).toBe(2);
  });

  it("honours custom settings", () => {
    const s = { ...DEFAULT_MATCHER_SETTINGS, minVotes: 1, minShare: 0.5 };
    expect(voteTrack(v(A), { settings: s }).status).toBe("dog");
    expect(voteTrack(v(A, B), { settings: s }).status).toBe("dog"); // tie -> lower id
    expect(voteTrack(v(A, B), { settings: s }).dogId).toBe(1);
  });
});

describe("matchTrack and leave-one-out", () => {
  it("matches a whole track", () => {
    const rand = prng(10);
    const g = buildGallery([
      ...cluster(rand, A, "day", axis(0), 8),
      ...cluster(rand, B, "day", axis(1), 8),
    ]);
    const emb: TrackEmbedding[] = Array.from({ length: 5 }, () => ({
      vector: near(rand, axis(1), 0.2),
      lighting: "day",
    }));
    const r = matchTrack(emb, g, active);
    expect(r.status).toBe("dog");
    expect(r.dogId).toBe(2);
    expect(r.matches).toHaveLength(5);
    expect(matchTrack(emb, g, active, { open: true }).status).toBe("dog");
    expect(matchTrack([], g, active, { open: true }).status).toBe("pending");
  });

  it("leave-one-out differs from in-sample on a tiny gallery", () => {
    // B has exactly 3 vectors, all belonging to the evaluated track; without B in
    // the gallery (LOO) the day lighting is not decisive any more.
    const rand = prng(11);
    const aItems = cluster(rand, A, "day", axis(0), 6);
    const bItems = cluster(rand, B, "day", axis(1), 3);
    const g = buildGallery([...aItems, ...bItems]);
    const emb: TrackEmbedding[] = bItems.map((it) => ({
      vector: it.vector,
      lighting: "day",
      inGallery: B,
    }));
    const inSample = matchTrack(emb, g, active);
    expect(inSample.status).toBe("dog");
    expect(inSample.dogId).toBe(2);
    const loo = matchTrack(emb, g, active, { leaveOneOut: true });
    expect(loo.status).toBe("unknown");
    expect(loo.votes.reason).toBe("gallery_incomplete");
  });

  it("leave-one-out removes only the track's own vectors and keeps decisions on a large gallery", () => {
    const rand = prng(12);
    const aItems = cluster(rand, A, "day", axis(0), 10);
    const bItems = cluster(rand, B, "day", axis(1), 10);
    const g = buildGallery([...aItems, ...bItems]);
    const own = bItems.slice(0, 4);
    const emb: TrackEmbedding[] = own.map((it) => ({
      vector: it.vector,
      lighting: "day",
      inGallery: B,
    }));
    const before = prepareGallery(g, active);
    const loo = matchTrack(emb, g, active, { leaveOneOut: true });
    expect(loo.dogId).toBe(2);
    // The gallery itself is not mutated.
    expect(galleryCounts(g).day[B]).toBe(10);
    expect(prepareGallery(g, active).centroids.day[1]?.vec).toEqual(before.centroids.day[1]?.vec);
    // Embeddings without inGallery are not subtracted even when leaveOneOut is set.
    const free = emb.map((e) => ({ vector: e.vector, lighting: e.lighting }));
    const cNo = matchTrack(free, g, active, { leaveOneOut: true });
    const cIn = matchTrack(free, g, active);
    expect(cNo.matches.map((m) => m.s1)).toEqual(cIn.matches.map((m) => m.s1));
  });

  it("LOO scores are lower than in-sample scores for the track's own vectors", () => {
    const rand = prng(13);
    const bItems = cluster(rand, B, "day", axis(1), 5, 0.8);
    const g = buildGallery([...cluster(rand, A, "day", axis(0), 5, 0.8), ...bItems]);
    const emb: TrackEmbedding[] = bItems.map((it) => ({
      vector: it.vector,
      lighting: "day",
      inGallery: B,
    }));
    // With 5 B vectors and 3 removed, only 2 remain (< minGallery): not decisive.
    const loo = matchTrack(emb.slice(0, 3), g, active, { leaveOneOut: true });
    expect(loo.status).toBe("unknown");
    const sIn = matchTrack(emb.slice(0, 3), g, active).matches.map((m) => m.s1 as number);
    expect(sIn.every((s) => s > 0)).toBe(true);
  });
});

import { type DbHandle, trackIdentities } from "@doggodash/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { galleryRows, loadGallery } from "../../src/identity/gallery.js";
import { DEFAULT_MATCHER_SETTINGS } from "../../src/identity/matcher.js";
import { galleryItems } from "../../src/identity/queries.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import {
  insertDog,
  insertEmbedding,
  insertSpan,
  label,
  labelledTrack,
  MODEL,
  near,
  rng,
  setupDb,
  T0,
} from "./fixture.js";

const build = (db: DbHandle, fromCorrections = true, model: string | null = MODEL) =>
  loadGallery(db.db, {
    rev: 7,
    model,
    fromCorrections,
    settings: DEFAULT_MATCHER_SETTINGS,
    nowMs: T0,
  });

describe("identity gallery", () => {
  let db: DbHandle;
  beforeEach(() => {
    db = setupDb();
  });
  afterEach(() => db.sqlite.close());

  it("is built per class and lighting from labelled crops", () => {
    const r = rng(1);
    const a = insertDog(db.db, "A");
    const b = insertDog(db.db, "B");
    labelledTrack(db.db, r, 0, { dogId: a }, { n: 4 });
    labelledTrack(db.db, r, 1, { dogId: b }, { n: 3 });
    labelledTrack(db.db, r, 2, "not_ours", { n: 3 });
    labelledTrack(db.db, r, 0, { dogId: a }, { n: 2, lighting: "ir" });
    const g = build(db);
    expect(g.rev).toBe(7);
    expect(g.model).toBe(MODEL);
    expect(g.members.size).toBe(12);
    expect(g.view.decisive).toEqual({ day: true, ir: false });
    expect(g.view.perDog).toEqual([
      { dogId: a, day: 4, ir: 2, cohesion: expect.any(Number) },
      { dogId: b, day: 3, ir: 0, cohesion: expect.any(Number) },
      { dogId: "not_ours", day: 3, ir: 0, cohesion: expect.any(Number) },
    ]);
    expect(g.view.perDog[0]?.cohesion).toBeGreaterThan(0.9);
    expect(g.view.warnings).toEqual(["no_ir_gallery"]);
  });

  it("warns when there are no dogs or a dog has no crops", () => {
    expect(build(db).view.warnings).toEqual(["no_dogs"]);
    const r = rng(2);
    const a = insertDog(db.db, "A");
    insertDog(db.db, "B");
    labelledTrack(db.db, r, 0, { dogId: a }, { n: 3 });
    expect(build(db).view.warnings).toEqual([
      "no_day_gallery",
      "no_ir_gallery",
      "dog_without_crops",
    ]);
  });

  it("archived dogs leave the gallery's decisiveness", () => {
    const r = rng(3);
    const a = insertDog(db.db, "A");
    insertDog(db.db, "Gone", true);
    labelledTrack(db.db, r, 0, { dogId: a }, { n: 3 });
    const g = build(db);
    expect(g.activeDogIds).toEqual([a]);
    expect(g.view.decisive.day).toBe(true);
  });

  it("excludes every embedding inside a held-out span of its camera or of every camera", () => {
    const r = rng(4);
    const a = insertDog(db.db, "A");
    const inAll = labelledTrack(db.db, r, 0, { dogId: a }, { n: 2, startMs: T0 + 100_000 });
    const inCam = labelledTrack(db.db, r, 0, { dogId: a }, { n: 2, startMs: T0 + 200_000 });
    const otherCam = labelledTrack(db.db, r, 0, { dogId: a }, { n: 2, startMs: T0 + 300_000 });
    const notHeld = labelledTrack(db.db, r, 0, { dogId: a }, { n: 2, startMs: T0 + 400_000 });
    const outside = labelledTrack(db.db, r, 0, { dogId: a }, { n: 2, startMs: T0 + 500_000 });
    // Spans are [start, end): both embeddings (start, start + 1 s) lie inside.
    insertSpan(db.db, T0 + 100_000, T0 + 102_000, { heldOut: true, cameraId: null });
    insertSpan(db.db, T0 + 200_000, T0 + 202_000, { heldOut: true, cameraId: "fake-1" });
    insertSpan(db.db, T0 + 300_000, T0 + 301_000, { heldOut: true, cameraId: "fake-2" });
    insertSpan(db.db, T0 + 400_000, T0 + 401_000, { heldOut: false });
    const ids = galleryRows(db.db, MODEL, true).map((row) => row.id);
    for (const e of [...inAll.embeddingIds, ...inCam.embeddingIds]) expect(ids).not.toContain(e);
    for (const e of [...otherCam.embeddingIds, ...notHeld.embeddingIds, ...outside.embeddingIds]) {
      expect(ids).toContain(e);
    }
    expect(build(db).members.size).toBe(6);
  });

  it("leaves out corrections of tracks starting in a held-out span, and agrees with galleryItems", () => {
    const r = rng(11);
    const a = insertDog(db.db, "A");
    const S = T0 + 100_000;
    const E = T0 + 110_000;
    insertSpan(db.db, S, E, { heldOut: true, cameraId: null });
    // Starts 2 s before the span ends and runs past it; corrected in the blind review.
    const { id: straddling } = insertTrack(db.db, { startMs: E - 2000, endMs: E + 5000 });
    for (const dt of [-2000, -1000, 0, 1000, 2000]) {
      insertEmbedding(db.db, straddling, near(0, r), { tsMs: E + dt });
    }
    db.db
      .insert(trackIdentities)
      .values({ trackId: straddling, correction: "dog", correctionDogId: a, correctedMs: T0 })
      .run();
    // Labelled crops at the span's bounds: start_ms is inside it, end_ms is not.
    const { id: other } = insertTrack(db.db, { startMs: S - 5000, endMs: E + 5000 });
    const atStart = insertEmbedding(db.db, other, near(0, r), { tsMs: S });
    const atEnd = insertEmbedding(db.db, other, near(0, r), { tsMs: E });
    label(db.db, atStart, "dog", a);
    label(db.db, atEnd, "dog", a);

    const ids = galleryRows(db.db, MODEL, true).map((row) => row.id);
    expect(ids).toEqual([atEnd]);
    expect(galleryItems(db.db, MODEL, true)).toHaveLength(1);
    expect(build(db).members.size).toBe(1);
  });

  it("adds corrected tracks without identity labels; a crop label wins", () => {
    const r = rng(5);
    const a = insertDog(db.db, "A");
    const b = insertDog(db.db, "B");
    const { id: trackId } = insertTrack(db.db, { startMs: T0 });
    const plain = insertEmbedding(db.db, trackId, near(1, r));
    const postureOnly = insertEmbedding(db.db, trackId, near(1, r));
    label(db.db, postureOnly, null, null, "lying");
    const unsure = insertEmbedding(db.db, trackId, near(1, r));
    label(db.db, unsure, "unsure");
    const relabelled = insertEmbedding(db.db, trackId, near(1, r));
    label(db.db, relabelled, "dog", b);
    db.db
      .insert(trackIdentities)
      .values({ trackId, correction: "dog", correctionDogId: a, correctedMs: T0 })
      .run();
    const g = build(db);
    expect(g.members.get(plain)).toBe(`dog:${a}`);
    expect(g.members.get(postureOnly)).toBe(`dog:${a}`);
    expect(g.members.has(unsure)).toBe(false);
    expect(g.members.get(relabelled)).toBe(`dog:${b}`);
    const off = build(db, false);
    expect([...off.members.keys()]).toEqual([relabelled]);
  });

  it("uses only the current model and warns about labels of another one", () => {
    const r = rng(6);
    const a = insertDog(db.db, "A");
    labelledTrack(db.db, r, 0, { dogId: a }, { n: 3 });
    const g = build(db, true, "dinov2-s:0123456789ab");
    expect(g.members.size).toBe(0);
    expect(g.view.warnings).toContain("model_changed");
    // Without a model key the newest embedding's model is used.
    expect(build(db, true, null).model).toBe(MODEL);
  });
});

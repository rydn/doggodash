import {
  activitySegments,
  type DbHandle,
  interactions,
  trackIdentities,
  trackSamples,
  trackZones,
  zoneVisits,
} from "@doggodash/db";
import { defaultIdentitySettings } from "@doggodash/shared";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyIdentityChange,
  deriveEndedTrack,
  derivePostureUpdate,
} from "../../src/activity/derive.js";
import { deriveSettings } from "../../src/identity/settings.js";
import { insertTrack, insertZone } from "../analytics/tracks-fixture.js";
import {
  insertDog,
  insertEmbedding,
  insertMovingSamples,
  near,
  rng,
  setupDb,
  T0,
} from "../identity/fixture.js";

const S = deriveSettings(defaultIdentitySettings());

function setDog(db: DbHandle, trackId: number, dogId: number | null): void {
  db.db
    .insert(trackIdentities)
    .values({
      trackId,
      autoStatus: dogId === null ? "unknown" : "dog",
      autoDogId: dogId,
      effectiveStatus: dogId === null ? "unknown" : "dog",
      effectiveDogId: dogId,
    })
    .onConflictDoUpdate({
      target: trackIdentities.trackId,
      set: {
        autoStatus: dogId === null ? "unknown" : "dog",
        autoDogId: dogId,
        effectiveStatus: dogId === null ? "unknown" : "dog",
        effectiveDogId: dogId,
      },
    })
    .run();
}

const segments = (db: DbHandle, trackId: number) =>
  db.db
    .select()
    .from(activitySegments)
    .where(eq(activitySegments.trackId, trackId))
    .orderBy(asc(activitySegments.startMs))
    .all();

const visits = (db: DbHandle) =>
  db.db.select().from(zoneVisits).orderBy(asc(zoneVisits.enterMs), asc(zoneVisits.id)).all();

function zoneRow(db: DbHandle, trackId: number, zoneId: number, enterMs: number, exitMs: number) {
  db.db.insert(trackZones).values({ trackId, zoneId, enterMs, exitMs }).run();
}

describe("activity derivation", () => {
  let db: DbHandle;
  let dogA: number;
  let dogB: number;
  beforeEach(() => {
    db = setupDb();
    dogA = insertDog(db.db, "A");
    dogB = insertDog(db.db, "B");
  });
  afterEach(() => db.sqlite.close());

  it("segments an ended dog track with its effective dog; open and person tracks get nothing", () => {
    const { id } = insertTrack(db.db, { startMs: T0, endMs: T0 + 30_000 });
    insertMovingSamples(db.db, id, T0, 30, { speed: 0.8, step: 0.005 });
    setDog(db, id, dogA);
    expect(deriveEndedTrack(db.db, id, S)).toBe(true);
    const rows = segments(db, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "walking", dogId: dogA, cameraId: "fake-1" });

    const open = insertTrack(db.db, { startMs: T0, endMs: null }).id;
    insertMovingSamples(db.db, open, T0, 10, { speed: 0.8 });
    expect(deriveEndedTrack(db.db, open, S)).toBe(false);
    const person = insertTrack(db.db, { startMs: T0, class: "person" }).id;
    insertMovingSamples(db.db, person, T0, 10, { speed: 0.8 });
    expect(deriveEndedTrack(db.db, person, S)).toBe(false);
    expect(segments(db, open)).toHaveLength(0);
    expect(segments(db, person)).toHaveLength(0);
  });

  it("gives stationary segments the posture of embeddings that arrive late", () => {
    const { id } = insertTrack(db.db, { startMs: T0, endMs: T0 + 20_000 });
    insertMovingSamples(db.db, id, T0, 20, { speed: 0, stationary: true });
    deriveEndedTrack(db.db, id, S);
    expect(segments(db, id)[0]).toMatchObject({ state: "stationary", posture: null });
    const r = rng(9);
    for (const t of [2000, 6000, 10_000]) {
      insertEmbedding(db.db, id, near(0, r), {
        tsMs: T0 + t,
        posture: { lying: 0.8, sitting: 0.1, standing: 0.05, other: 0.05 },
      });
    }
    expect(derivePostureUpdate(db.db, id, S)).toBe(true);
    expect(segments(db, id)[0]).toMatchObject({ state: "stationary", posture: "lying" });
  });

  it("finds two dogs playing and none for dogs resting side by side", () => {
    const a = insertTrack(db.db, { startMs: T0, endMs: T0 + 20_000 }).id;
    const b = insertTrack(db.db, { startMs: T0, endMs: T0 + 20_000 }).id;
    setDog(db, a, dogA);
    setDog(db, b, dogB);
    // Converge and oscillate about one body length apart, fast relative motion.
    const rows = (trackId: number, phase: number) =>
      Array.from({ length: 20 }, (_, i) => ({
        trackId,
        tsMs: T0 + i * 1000,
        x: 0.4 + phase * 0.06 * (i % 2 === 0 ? 1 : -1),
        y: 0.5,
        w: 0.1,
        h: 0.1,
        score: 0.9,
        stationary: false,
        speed: 1.5,
      }));
    db.db
      .insert(trackSamples)
      .values([...rows(a, 1), ...rows(b, -1)])
      .run();
    deriveEndedTrack(db.db, a, S);
    deriveEndedTrack(db.db, b, S);
    const found = db.db.select().from(interactions).all();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "playing",
      trackAId: Math.min(a, b),
      trackBId: Math.max(a, b),
      dogAId: a < b ? dogA : dogB,
      dogBId: a < b ? dogB : dogA,
    });

    const c = insertTrack(db.db, { startMs: T0 + 100_000, endMs: T0 + 120_000 }).id;
    const d = insertTrack(db.db, { startMs: T0 + 100_000, endMs: T0 + 120_000 }).id;
    insertMovingSamples(db.db, c, T0 + 100_000, 20, { speed: 0, stationary: true, x0: 0.4 });
    insertMovingSamples(db.db, d, T0 + 100_000, 20, { speed: 0, stationary: true, x0: 0.5 });
    deriveEndedTrack(db.db, d, S);
    expect(db.db.select().from(interactions).all()).toHaveLength(1);
  });

  it("keeps the segments and interactions of tracks whose samples were pruned", () => {
    const a = insertTrack(db.db, { startMs: T0, endMs: T0 + 20_000 }).id;
    const b = insertTrack(db.db, { startMs: T0, endMs: T0 + 20_000 }).id;
    setDog(db, a, dogA);
    setDog(db, b, dogB);
    const rows = (trackId: number, phase: number) =>
      Array.from({ length: 20 }, (_, i) => ({
        trackId,
        tsMs: T0 + i * 1000,
        x: 0.4 + phase * 0.06 * (i % 2 === 0 ? 1 : -1),
        y: 0.5,
        w: 0.1,
        h: 0.1,
        score: 0.9,
        stationary: false,
        speed: 1.5,
      }));
    db.db
      .insert(trackSamples)
      .values([...rows(a, 1), ...rows(b, -1)])
      .run();
    deriveEndedTrack(db.db, a, S);
    deriveEndedTrack(db.db, b, S);
    const noId = <T extends { id: number }>(rows: T[]) => rows.map(({ id: _, ...r }) => r);
    const segsA = noId(segments(db, a));
    const segsB = noId(segments(db, b));
    const playing = db.db.select().from(interactions).all();
    expect(segsA.length).toBeGreaterThan(0);
    expect(playing).toHaveLength(1);

    // Only a's samples are pruned: re-deriving either track keeps the pair's interval (b's
    // segments are recomputed from its samples).
    db.db.delete(trackSamples).where(eq(trackSamples.trackId, a)).run();
    deriveEndedTrack(db.db, a, S);
    expect(db.db.select().from(interactions).all()).toEqual(playing);
    deriveEndedTrack(db.db, b, S);
    expect(db.db.select().from(interactions).all()).toEqual(playing);
    // Then b's too (the sample prune runs at 30 days, tracks live 365): nothing is erased.
    db.db.delete(trackSamples).where(eq(trackSamples.trackId, b)).run();
    for (const t of [a, b]) {
      expect(deriveEndedTrack(db.db, t, S)).toBe(true);
      expect(derivePostureUpdate(db.db, t, S)).toBe(true);
    }
    expect(noId(segments(db, a))).toEqual(segsA);
    expect(noId(segments(db, b))).toEqual(segsB);
    expect(db.db.select().from(interactions).all()).toEqual(playing);
  });

  it("merges one dog's zone visits across a short break, not a long one", () => {
    const zone = insertZone(db.db, "fake-1", "porch", null);
    const t1 = insertTrack(db.db, { startMs: T0, endMs: T0 + 20_000 }).id;
    const t2 = insertTrack(db.db, { startMs: T0 + 30_000, endMs: T0 + 50_000 }).id;
    const t3 = insertTrack(db.db, { startMs: T0 + 110_000, endMs: T0 + 130_000 }).id;
    for (const t of [t1, t2, t3]) setDog(db, t, dogA);
    zoneRow(db, t1, zone, T0, T0 + 20_000);
    zoneRow(db, t2, zone, T0 + 30_000, T0 + 50_000);
    zoneRow(db, t3, zone, T0 + 110_000, T0 + 130_000);
    for (const t of [t1, t2, t3]) deriveEndedTrack(db.db, t, S);
    const rows = visits(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      dogId: dogA,
      enterMs: T0,
      exitMs: T0 + 50_000,
      dwellMs: 40_000,
      tracks: 2,
      firstTrackId: t1,
    });
    expect(rows[1]).toMatchObject({ dogId: dogA, enterMs: T0 + 110_000, tracks: 1 });
  });

  it("moves derived rows to the new dog when the identity changes", () => {
    const zone = insertZone(db.db, "fake-1", "porch", null);
    const t1 = insertTrack(db.db, { startMs: T0, endMs: T0 + 20_000 }).id;
    insertMovingSamples(db.db, t1, T0, 20, { speed: 0.8 });
    zoneRow(db, t1, zone, T0, T0 + 20_000);
    setDog(db, t1, null);
    deriveEndedTrack(db.db, t1, S);
    expect(visits(db)).toEqual([expect.objectContaining({ dogId: null, firstTrackId: t1 })]);

    setDog(db, t1, dogA);
    expect(applyIdentityChange(db.db, t1, null, dogA, S)).toBe(true);
    expect(segments(db, t1).every((s) => s.dogId === dogA)).toBe(true);
    expect(visits(db)).toEqual([expect.objectContaining({ dogId: dogA, firstTrackId: t1 })]);

    setDog(db, t1, dogB);
    applyIdentityChange(db.db, t1, dogA, dogB, S);
    expect(segments(db, t1).every((s) => s.dogId === dogB)).toBe(true);
    expect(visits(db)).toEqual([expect.objectContaining({ dogId: dogB, firstTrackId: t1 })]);
  });
});

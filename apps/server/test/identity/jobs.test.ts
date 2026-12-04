// Background jobs of the identity service: the re-identify job stops when identity is disabled
// (review R2) and the activity re-derive leaves tracks older than the sample retention alone (R1).
import { activitySegments, trackIdentities, trackSamples, tracks } from "@doggodash/db";
import { and, asc, eq, lt } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { deriveEndedTrack } from "../../src/activity/derive.js";
import { deriveSettings } from "../../src/identity/settings.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import {
  type Harness,
  harness,
  insertDog,
  insertEmbedding,
  insertMovingSamples,
  labelledTrack,
  near,
  rng,
  setupDb,
  T0,
} from "./fixture.js";

const DAY = 86_400_000;

describe("identity background jobs", () => {
  let h: Harness;
  afterEach(() => {
    h.identity.stop();
    h.db.sqlite.close();
  });

  function withProbes(n: number): number[] {
    const r = rng(5);
    const a = insertDog(h.db.db, "A");
    const b = insertDog(h.db.db, "B");
    labelledTrack(h.db.db, r, 0, { dogId: a }, { n: 4 });
    labelledTrack(h.db.db, r, 1, { dogId: b }, { n: 4 });
    const ids: number[] = [];
    for (let t = 0; t < n; t++) {
      const start = T0 + 600_000 + t * 60_000;
      const { id } = insertTrack(h.db.db, { startMs: start, endMs: start + 10_000 });
      for (let i = 0; i < 3; i++) {
        insertEmbedding(h.db.db, id, near(t % 2, r), { tsMs: start + i * 1000 });
      }
      ids.push(id);
    }
    return ids;
  }

  /** Starts the service and gives every track an identity row with the current gallery. */
  function startWithIdentities(): void {
    h.identity.start();
    h.drain();
    for (const id of h.db.db.select({ id: tracks.id }).from(tracks).all()) {
      h.identity.recomputeTrack(id.id);
    }
  }

  const revs = () =>
    h.db.db
      .select({ rev: trackIdentities.galleryRev })
      .from(trackIdentities)
      .all()
      .map((r) => r.rev);

  it("ends the re-identify job when identity is disabled mid-job", () => {
    h = harness(setupDb(), { chunk: 1 });
    withProbes(5);
    startWithIdentities();
    expect(h.pending()).toBe(0);

    h.identity.rebuild("test");
    h.drain(1);
    expect(h.identity.status().reidentifying).toBe(true);
    h.settings.analytics.identity.enabled = false;
    h.drain(50);
    expect(h.pending()).toBe(0);
    expect(h.identity.status().reidentifying).toBe(false);
  });

  it("cancels the running job when a rebuild happens while disabled, and resumes when enabled", () => {
    h = harness(setupDb(), { chunk: 1 });
    withProbes(5);
    startWithIdentities();

    h.identity.rebuild("first");
    h.drain(1);
    h.settings.analytics.identity.enabled = false;
    h.identity.rebuild("disabled");
    expect(h.identity.status().reidentifying).toBe(false);
    h.drain(50);
    expect(h.pending()).toBe(0);

    h.settings.analytics.identity.enabled = true;
    h.identity.rebuild("enabled");
    h.drain();
    expect(h.pending()).toBe(0);
    const rev = h.identity.gallery().rev;
    expect(revs().every((r) => r === rev)).toBe(true);
  });

  it("re-derives only tracks that started inside the sample retention", () => {
    h = harness();
    h.settings.analytics.sampleRetentionDays = 30;
    h.now.ms = T0 + 40 * DAY;
    const ds = deriveSettings(h.settings.analytics.identity);
    const segs = (trackId: number) =>
      h.db.db
        .select()
        .from(activitySegments)
        .where(eq(activitySegments.trackId, trackId))
        .orderBy(asc(activitySegments.startMs))
        .all();

    // 31 days old: derived when it ended, then the prune took its first 20 samples.
    const oldStart = T0 + 9 * DAY;
    const old = insertTrack(h.db.db, { startMs: oldStart, endMs: oldStart + 30_000 }).id;
    insertMovingSamples(h.db.db, old, oldStart, 30, { speed: 0.8, step: 0.005 });
    deriveEndedTrack(h.db.db, old, ds);
    const before = segs(old);
    expect(before.length).toBeGreaterThan(0);
    h.db.db
      .delete(trackSamples)
      .where(and(eq(trackSamples.trackId, old), lt(trackSamples.tsMs, oldStart + 20_000)))
      .run();

    // A recent track that was never derived.
    const recentStart = T0 + 39 * DAY;
    const recent = insertTrack(h.db.db, { startMs: recentStart, endMs: recentStart + 30_000 }).id;
    insertMovingSamples(h.db.db, recent, recentStart, 30, { speed: 0.8, step: 0.005 });

    h.identity.start();
    h.identity.rederive({ from: 0, to: h.now.ms });
    h.drain();
    expect(segs(old)).toEqual(before);
    expect(segs(recent).length).toBeGreaterThan(0);
  });
});

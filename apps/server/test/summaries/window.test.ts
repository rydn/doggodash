// Window summary (docs/summaries-design.md 1.2): held-out blindness for dogs and captions, barks
// by the stats counting rule and never hidden, notable caption selection, and the recording
// facts by tier.
import { type Settings, windowSummarySchema } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listBehaviourSegments, trackBehaviourSegments } from "../../src/behaviour/queries.js";
import { notableCaptions, windowSummary } from "../../src/summaries/window.js";
import { insertDogs } from "../stats/fixture.js";
import {
  audioLabelSpan,
  bark,
  behaviourSegment,
  caption,
  DAY,
  type Fixture,
  HOUR,
  heldOutIdentitySpan,
  identifiedTrack,
  insertTrack,
  MIN,
  NOW,
  openFixture,
  segment,
} from "./fixture.js";

const T0 = NOW - DAY;

describe("window summary", () => {
  let f: Fixture;
  let settings: Settings;

  beforeEach(() => {
    f = openFixture();
    // The VLM is off: existing captions stay visible.
    settings = { ...f.base, vlm: { ...f.base.vlm, enabled: false } };
  });
  afterEach(() => f.cleanup());

  const summary = (cameraId: string | null = "fake-1", from = T0, to = T0 + HOUR) =>
    windowSummary(f.handle, { settings, nowMs: NOW }, { cameraId, from, to });

  it("hides dogs and captions in held-out time but never a bark", async () => {
    // A held-out identity span (every camera) and a held-out audio label span on fake-1.
    heldOutIdentitySpan(f, T0 + 10 * MIN, T0 + 20 * MIN);
    audioLabelSpan(f, T0 + 40 * MIN, T0 + 41 * MIN, { heldOut: true });
    const hidden = insertTrack(f.handle.db, { startMs: T0 + 12 * MIN, endMs: T0 + 14 * MIN });
    const visible = insertTrack(f.handle.db, { startMs: T0 + 30 * MIN, endMs: T0 + 31 * MIN });
    const heldBark = bark(f, T0 + 40 * MIN + 1000, { durationMs: 10_000 });
    caption(f, "track", hidden.id, T0 + 12 * MIN, { text: "Hidden caption text." });
    caption(f, "track", visible.id, T0 + 30 * MIN);
    caption(f, "bark", heldBark, T0 + 40 * MIN + 1000, { text: "Held-out bark caption." });

    const out = await summary();
    expect(windowSummarySchema.parse(out)).toEqual(out);
    expect(out.dogs).toEqual([
      { dogKey: -1, visibleMs: MIN, firstMs: T0 + 30 * MIN, lastMs: T0 + 31 * MIN },
      { dogKey: -2, visibleMs: 2 * MIN, firstMs: T0 + 12 * MIN, lastMs: T0 + 14 * MIN },
    ]);
    expect(out.barks.episodes).toBe(1);
    expect(out.barks.totalMs).toBe(10_000);
    expect(out.barks.longest).toEqual([
      {
        episodeId: heldBark,
        cameraId: "fake-1",
        startMs: T0 + 40 * MIN + 1000,
        durationMs: 10_000,
        kind: "bark",
      },
    ]);
    expect(out.captionCount).toBe(1);
    expect(out.captions.map((c) => c.subjectId)).toEqual([visible.id]);
    expect(JSON.stringify(out)).not.toContain("Hidden caption");
    expect(JSON.stringify(out)).not.toContain("Held-out bark");
  });

  it("never names the dog of a behaviour whose track started in held-out time", async () => {
    const { dogA } = insertDogs(f.handle.db);
    heldOutIdentitySpan(f, T0 + 10 * MIN, T0 + 20 * MIN);
    // The matcher said Dog A; the track starts inside the span and its eating segment (stored
    // with dog_id = Dog A) lies after it, so the held-out segment filter keeps it.
    const hidden = identifiedTrack(f, dogA, T0 + 12 * MIN, T0 + 40 * MIN);
    behaviourSegment(f, hidden, T0 + 25 * MIN, T0 + 30 * MIN, "eating", "fake-1", dogA);
    // A Dog A track outside held-out time still names its dog.
    const named = identifiedTrack(f, dogA, T0 + 45 * MIN, T0 + 50 * MIN);
    behaviourSegment(f, named, T0 + 46 * MIN, T0 + 47 * MIN, "digging", "fake-1", dogA);

    const out = await summary();
    expect(windowSummarySchema.parse(out)).toEqual(out);
    expect(out.dogs.map((d) => d.dogKey)).toEqual([dogA, -2]);
    expect(out.behaviours).toEqual([
      { dogId: null, kind: "eating", count: 1, totalMs: 5 * MIN, firstStartMs: T0 + 25 * MIN },
      { dogId: dogA, kind: "digging", count: 1, totalMs: MIN, firstStartMs: T0 + 46 * MIN },
    ]);
    // The behaviour API reads the same way and cannot find the hidden segment by dog.
    const q = { from: T0, to: T0 + HOUR };
    expect(listBehaviourSegments(f.handle.db, q).map((s) => [s.trackId, s.dogId])).toEqual([
      [hidden, null],
      [named, dogA],
    ]);
    expect(listBehaviourSegments(f.handle.db, { ...q, dogId: dogA }).map((s) => s.trackId)).toEqual(
      [named],
    );
    expect(trackBehaviourSegments(f.handle.db, hidden).map((s) => s.dogId)).toEqual([null]);
  });

  it("counts barks by the stats rule: rejected out, duplicates once, chains as one bout", async () => {
    const root = bark(f, T0 + MIN, { durationMs: 4000 });
    bark(f, T0 + MIN + 10_000, { durationMs: 6000, continuationOfId: root });
    bark(f, T0 + 5 * MIN, { durationMs: 8000 });
    bark(f, T0 + 6 * MIN, { durationMs: 60_000, review: "rejected" });
    const original = bark(f, T0 + 7 * MIN, { cameraId: "fake-2", durationMs: 3000 });
    bark(f, T0 + 7 * MIN, { durationMs: 3000, duplicateOfId: original });

    const one = await summary("fake-1");
    expect(one.barks.episodes).toBe(3);
    expect(one.barks.totalMs).toBe(18_000);
    expect(one.barks.longest.map((b) => [b.episodeId, b.durationMs])).toEqual([
      [root, 10_000],
      [root + 2, 8000],
    ]);
    const all = await summary(null);
    expect(all.barks.episodes).toBe(4);
    expect(all.barks.longest).toHaveLength(3);
  });

  it("picks notable captions by score with at most two per camera", async () => {
    const tracks = [0, 1, 2, 3].map((i) =>
      insertTrack(f.handle.db, { startMs: T0 + i * 5 * MIN, endMs: T0 + i * 5 * MIN + MIN }),
    );
    const ids = tracks.map((t, i) => caption(f, "track", t.id, T0 + i * 5 * MIN));
    // A behaviour segment on the second track (+1), a high VLM score on the third (+2).
    behaviourSegment(f, tracks[1]?.id as number, T0 + 5 * MIN, T0 + 5 * MIN + 30_000);
    caption(f, "bark", bark(f, T0 + 30 * MIN), T0 + 30 * MIN, { behaviours: { playing: 0.7 } });
    const other = insertTrack(f.handle.db, { cameraId: "fake-2", startMs: T0, endMs: T0 + MIN });
    const otherCaption = caption(f, "track", other.id, T0, { cameraId: "fake-2" });

    const out = await summary(null);
    expect(out.captionCount).toBe(6);
    // fake-1: the bark caption (+4) and the behaviour-backed track (+1); then fake-2's one.
    expect(out.captions.map((c) => c.subjectKind)).toEqual(["bark", "track", "track"]);
    expect(out.captions[1]?.id).toBe(ids[1]);
    expect(out.captions[2]?.id).toBe(otherCaption);
    expect(out.captions[0]?.topBehaviour).toBe("playing");
    expect(out.behaviours).toEqual([
      { dogId: null, kind: "digging", count: 1, totalMs: 30_000, firstStartMs: T0 + 5 * MIN },
    ]);
  });

  it("caps the notable captions", () => {
    const hit = (id: number, cameraId: string) => ({
      hit: {
        id,
        text: "x",
        model: "m",
        createdMs: 0,
        provider: "local" as const,
        subjectKind: "bark" as const,
        subjectId: id,
        cameraId,
        startMs: id,
        endMs: id + 1000,
        promptVersion: 1,
        topBehaviour: null,
      },
      bestScore: 0,
    });
    const picked = notableCaptions(
      [1, 2, 3, 4, 5, 6, 7, 8].map((id) => hit(id, `cam-${id % 4}`)),
      [],
    );
    expect(picked).toHaveLength(5);
    expect(picked.map((c) => c.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it("sums the recording facts by tier and the sightings", async () => {
    segment(f, T0, {});
    segment(f, T0 + MIN, { motion: 1500 });
    segment(f, T0 + 2 * MIN, { classes: { person: { seenMs: 3000, movingMs: 1000 } } });
    segment(f, T0 + 3 * MIN, null);
    segment(f, T0 - MIN + 1, {}); // starts before the window: not counted here
    insertTrack(f.handle.db, {
      class: "person",
      startMs: T0 + 2 * MIN,
      endMs: T0 + 2 * MIN + 3000,
    });
    insertTrack(f.handle.db, { class: "bird", startMs: T0 + 3 * MIN, endMs: T0 + 3 * MIN + 2000 });
    insertTrack(f.handle.db, { class: "cat", startMs: T0 + 4 * MIN, endMs: T0 + 4 * MIN + 1000 });

    const out = await summary();
    expect(out.recording).toEqual({
      recordedMs: 4 * MIN,
      analysedMs: 3 * MIN,
      motionMs: 1500,
      activeMs: MIN,
      quietMs: MIN,
      unsummarisedMs: MIN,
      tierMs: { quiet: MIN, motion: 2 * MIN, active: MIN, dog: 0, pinned: 0 },
    });
    expect(out.people).toEqual({ visibleMs: 3000, tracks: 1 });
    // A cat is a dog-group track with the other-animal key: not a dog row.
    expect(out.otherAnimals.visibleMs).toBe(3000);
    expect(out.dogs).toEqual([]);
  });
});

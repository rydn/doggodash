// Phase 6: motion buckets from the daemon (ingest -> motion_spans, prune) and the retention
// summariser that turns coverage, motion, tracks and barks into segment_activity facts.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  analyticsCoverage,
  barkEpisodes,
  type DbHandle,
  motionSpans,
  segmentActivity,
  trackSamples,
  tracks,
} from "@doggodash/db";
import type { DaemonEnvelope, DaemonMessage } from "@doggodash/shared/daemon";
import { isSpooled } from "@doggodash/shared/daemon";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIngest } from "../../src/analytics/ingest.js";
import { MOTION_SPAN_MAX_MS, motionStatus } from "../../src/analytics/motion.js";
import { pruneAnalytics } from "../../src/analytics/prune.js";
import {
  SUMMARISER_VERSION,
  type SummariseState,
  summariserBacklog,
  summariseSegments,
} from "../../src/retention/summarise.js";
import { activityRank, RANK_ACTIVE, RANK_MOTION, RANK_QUIET } from "../../src/retention/tiers.js";
import { motion } from "../analytics/fake-daemon.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { memoryDb, silentLogger, tempDir } from "../helpers.js";
import { addSegment, DAY, insertCamera, MIN } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const S = 10_000;

let seq = 0;
function envelopes(...bodies: DaemonMessage[]): DaemonEnvelope[] {
  return bodies.map((body) => ({
    seq: isSpooled(body) ? ++seq : null,
    id: randomUUID(),
    tsMs: NOW,
    body,
  }));
}

describe("motion and the summariser", () => {
  let handle: DbHandle;
  let dir: string;
  let recDir: string;
  let cleanup: () => void;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-summarise-"));
    recDir = `${dir}/recordings`;
    mkdirSync(recDir);
    handle = memoryDb();
    insertCamera(handle.db, "fake-1");
    insertCamera(handle.db, "fake-2");
  });
  afterEach(() => {
    handle.sqlite.close();
    cleanup();
  });

  const spans = () =>
    handle.db
      .select()
      .from(motionSpans)
      .orderBy(asc(motionSpans.startMs))
      .all()
      .map(({ cameraId, startMs, endMs, activeMs, peak }) => ({
        cameraId,
        startMs,
        endMs,
        activeMs,
        peak,
      }));

  describe("motion ingest", () => {
    const ingest = (...bodies: DaemonMessage[]) =>
      createIngest({ db: handle, log: silentLogger(), clock: { now: () => NOW } }).ingest(
        envelopes(...bodies),
        "boot-1",
      );

    it("stores buckets as spans, merging adjacent ones of a camera", () => {
      const t = NOW - 10 * MIN;
      const out = ingest(
        motion("fake-1", t, { activeMs: 2000, peak: 0.1 }),
        motion("fake-1", t + S, { activeMs: 3000, peak: 0.3 }),
        motion("fake-2", t + S, { activeMs: 1000 }),
        // Out of order: precedes the first span.
        motion("fake-1", t - S, { activeMs: 500, peak: 0.05 }),
        // A gap starts a new span.
        motion("fake-1", t + 5 * S, { activeMs: 4000 }),
      );
      expect(out.applied).toBe(5);
      expect(spans()).toEqual([
        { cameraId: "fake-1", startMs: t - S, endMs: t + 2 * S, activeMs: 5500, peak: 0.3 },
        { cameraId: "fake-2", startMs: t + S, endMs: t + 2 * S, activeMs: 1000, peak: 0.05 },
        { cameraId: "fake-1", startMs: t + 5 * S, endMs: t + 6 * S, activeMs: 4000, peak: 0.05 },
      ]);
    });

    it("skips unknown cameras and buckets a span already covers; caps span length", () => {
      const t = NOW - 2 * 3_600_000;
      ingest(motion("nope", t), motion("fake-1", t), motion("fake-1", t + 5000));
      expect(spans()).toHaveLength(1);
      // A long run of buckets splits at MOTION_SPAN_MAX_MS.
      const n = MOTION_SPAN_MAX_MS / S + 2;
      const run = Array.from({ length: n }, (_, i) => motion("fake-2", t + i * S));
      ingest(...run);
      const two = spans().filter((s) => s.cameraId === "fake-2");
      expect(two).toHaveLength(2);
      expect((two[0]?.endMs ?? 0) - (two[0]?.startMs ?? 0)).toBe(MOTION_SPAN_MAX_MS);
    });

    it("motionStatus says no_data after an hour of analysis without a bucket", () => {
      expect(motionStatus(handle, "fake-1", NOW, null)).toEqual({
        state: "ok",
        lastMotionMs: null,
      });
      expect(motionStatus(handle, "fake-1", NOW, NOW - 2 * 3_600_000).state).toBe("no_data");
      expect(motionStatus(handle, "fake-1", NOW, NOW - MIN).state).toBe("ok");
      ingest(motion("fake-1", NOW - 5 * MIN));
      expect(motionStatus(handle, "fake-1", NOW, NOW - 2 * 3_600_000)).toEqual({
        state: "ok",
        lastMotionMs: NOW - 5 * MIN + S,
      });
    });

    it("the analytics prune drops spans with trackRetentionDays", async () => {
      ingest(motion("fake-1", NOW - 40 * DAY), motion("fake-1", NOW - 10 * DAY));
      const result = await pruneAnalytics({
        db: handle,
        thumbnailsDir: `${dir}/thumbs`,
        nowMs: NOW,
        settings: {
          sampleRetentionDays: 30,
          eventRetentionDays: 90,
          trackRetentionDays: 30,
          protectedClasses: ["dog"],
        },
        log: silentLogger(),
      });
      expect(result.motionSpans).toBe(1);
      expect(spans().map((s) => s.startMs)).toEqual([NOW - 10 * DAY]);
    });
  });

  describe("summariser", () => {
    const seg = (startMs: number, cameraId = "fake-1") =>
      addSegment(handle.db, recDir, { cameraId, startMs, file: false });
    const factsOf = (id: number) =>
      handle.db.select().from(segmentActivity).where(eq(segmentActivity.segmentId, id)).get();

    it("describes closed segments once: coverage, motion, tracks and barks", () => {
      const t = NOW - DAY;
      const s = seg(t);
      const quiet = seg(t + MIN);
      const other = seg(t, "fake-2");
      // Analysed for 45 of the first segment's 60 s, all of the second.
      handle.db
        .insert(analyticsCoverage)
        .values([
          { cameraId: "fake-1", startMs: t - MIN, endMs: t + 45_000, state: "analysing" },
          { cameraId: "fake-1", startMs: t + 45_000, endMs: t + 50_000, state: "ptz_moving" },
          { cameraId: "fake-1", startMs: t + 50_000, endMs: t + 3 * MIN, state: "analysing" },
        ])
        .run();
      // A 20 s span with 10 s active, half of it inside the segment.
      handle.db
        .insert(motionSpans)
        .values({ cameraId: "fake-1", startMs: t - S, endMs: t + S, activeMs: 10_000, peak: 0.2 })
        .run();
      // A dog moving in 1 of 2 samples inside the window, and a person with no samples left
      // whose totals say 25 % moving.
      const dog = insertTrack(handle.db, { startMs: t + 20_000, endMs: t + 40_000 });
      handle.db
        .insert(trackSamples)
        .values([
          {
            trackId: dog.id,
            tsMs: t + 25_000,
            x: 0,
            y: 0,
            w: 0.1,
            h: 0.1,
            score: 0.9,
            stationary: false,
          },
          {
            trackId: dog.id,
            tsMs: t + 35_000,
            x: 0,
            y: 0,
            w: 0.1,
            h: 0.1,
            score: 0.9,
            stationary: true,
          },
        ])
        .run();
      const person = insertTrack(handle.db, { class: "person", startMs: t - MIN, endMs: t + MIN });
      handle.db
        .update(tracks)
        .set({ movingMs: 1000, stationaryMs: 3000 })
        .where(eq(tracks.id, person.id))
        .run();
      // A rejected bark does not count; the other one overlaps 2 s.
      for (const [startMs, review] of [
        [t + 58_000, "unreviewed"],
        [t + 10_000, "rejected"],
      ] as const) {
        handle.db
          .insert(barkEpisodes)
          .values({
            uuid: randomUUID(),
            cameraId: "fake-1",
            bootId: "boot",
            startMs,
            endMs: startMs + 4000,
            endReason: "quiet",
            kind: "bark",
            tagger: "tone",
            review,
            createdMs: NOW,
          })
          .run();
      }

      expect(summariserBacklog(handle, NOW)).toBe(3);
      expect(summariseSegments(handle, NOW)).toEqual({ summarised: 3, more: false });
      expect(summariserBacklog(handle, NOW)).toBe(0);
      expect(factsOf(s.id)).toMatchObject({
        cameraId: "fake-1",
        startMs: t,
        endMs: t + MIN,
        analysedMs: 45_000 + 10_000,
        motionMs: 5000,
        motionPeak: 0.2,
        barkMs: 2000,
        computedMs: NOW,
        version: SUMMARISER_VERSION,
      });
      expect(JSON.parse(factsOf(s.id)?.classes ?? "")).toEqual({
        dog: { seenMs: 20_000, movingMs: 10_000 },
        person: { seenMs: MIN, movingMs: 15_000 },
      });
      expect(factsOf(quiet.id)).toMatchObject({ analysedMs: MIN, motionMs: 0, barkMs: 2000 });
      expect(factsOf(other.id)).toMatchObject({ analysedMs: 0, motionMs: 0, classes: "{}" });
      // Nothing left to do.
      expect(summariseSegments(handle, NOW)).toEqual({ summarised: 0, more: false });
    });

    it("waits for recent segments and segments an open track overlaps; batches oldest first", () => {
      const recent = seg(NOW - 2 * MIN);
      const old = seg(NOW - DAY);
      const older = seg(NOW - 2 * DAY);
      const busy = seg(NOW - 3 * 3_600_000, "fake-2");
      insertTrack(handle.db, { cameraId: "fake-2", startMs: NOW - 4 * 3_600_000, endMs: null });
      expect(summariseSegments(handle, NOW, 1)).toEqual({ summarised: 1, more: true });
      expect(factsOf(older.id)).toBeDefined();
      expect(factsOf(old.id)).toBeUndefined();
      expect(summariseSegments(handle, NOW, 10)).toEqual({ summarised: 1, more: false });
      expect(factsOf(old.id)).toBeDefined();
      expect(factsOf(recent.id)).toBeUndefined();
      expect(factsOf(busy.id)).toBeUndefined();
      // Once the open track ends, its segments are described.
      handle.db
        .update(tracks)
        .set({ endMs: NOW - 2 * 3_600_000, endReason: "lost" })
        .run();
      expect(summariseSegments(handle, NOW).summarised).toBe(1);
      expect(factsOf(busy.id)).toBeDefined();
    });

    const rankOf = (id: number) => {
      const facts = factsOf(id);
      return facts === undefined ? null : activityRank(facts, ["dog"]);
    };
    const analysing = (startMs: number, endMs: number) =>
      handle.db
        .insert(analyticsCoverage)
        .values({ cameraId: "fake-1", startMs, endMs, state: "analysing" })
        .run();
    const span = (startMs: number, activeMs = 1000) =>
      handle.db
        .insert(motionSpans)
        .values({ cameraId: "fake-1", startMs, endMs: startMs + S, activeMs, peak: 0.1 })
        .run();

    it("counts analysis before the camera's first motion span as unknown, not quiet (R3)", () => {
      const t = NOW - DAY;
      // Analysed throughout, but the daemon sent motion only from t + 90 s on (an upgrade).
      analysing(t - DAY, t + 3 * MIN);
      const before = seg(t);
      const across = seg(t + MIN);
      const after = seg(t + 2 * MIN);
      span(t + 90_000);
      summariseSegments(handle, NOW);
      expect(factsOf(before.id)).toMatchObject({ analysedMs: 0, motionMs: 0, classes: "{}" });
      expect(rankOf(before.id)).toBe(RANK_MOTION);
      expect(factsOf(across.id)).toMatchObject({ analysedMs: 30_000 });
      expect(rankOf(across.id)).toBe(RANK_MOTION);
      expect(factsOf(after.id)).toMatchObject({ analysedMs: MIN, motionMs: 0 });
      expect(rankOf(after.id)).toBe(RANK_QUIET);
      // A camera that never sent motion is never quiet.
      handle.db
        .insert(analyticsCoverage)
        .values({ cameraId: "fake-2", startMs: t - DAY, endMs: t + MIN, state: "analysing" })
        .run();
      const silent = seg(t, "fake-2");
      summariseSegments(handle, NOW);
      expect(factsOf(silent.id)).toMatchObject({ analysedMs: 0 });
      expect(rankOf(silent.id)).toBe(RANK_MOTION);
    });

    it("describes a segment again when a motion bucket for it arrives late (R9)", () => {
      const t = NOW - 3 * 3_600_000;
      analysing(t - DAY, t + 2 * MIN);
      span(t - DAY);
      const s = seg(t);
      const next = seg(t + MIN);
      summariseSegments(handle, NOW);
      expect(rankOf(s.id)).toBe(RANK_QUIET);
      // The daemon replays its spool: motion inside the first segment only.
      createIngest({ db: handle, log: silentLogger(), clock: { now: () => NOW } }).ingest(
        envelopes(motion("fake-1", t + 20_000, { activeMs: 4000 })),
        "boot-1",
      );
      expect(factsOf(s.id)).toBeUndefined();
      expect(factsOf(next.id)).toBeDefined();
      expect(summariseSegments(handle, NOW + MIN).summarised).toBe(1);
      expect(factsOf(s.id)).toMatchObject({ motionMs: 4000 });
      expect(rankOf(s.id)).toBe(RANK_MOTION);
    });

    it("describes a segment again when a track for it is ingested late (R9)", () => {
      const t = NOW - 3 * 3_600_000;
      analysing(t - DAY, t + 2 * MIN);
      span(t - DAY);
      const s = seg(t);
      const next = seg(t + MIN);
      const state: SummariseState = { afterTrackId: null };
      summariseSegments(handle, NOW, undefined, state);
      expect(rankOf(s.id)).toBe(RANK_QUIET);
      // A moving dog in the first segment, ingested after the facts were computed.
      const dog = insertTrack(handle.db, { startMs: t + 10_000, endMs: t + 30_000 });
      handle.db
        .update(tracks)
        .set({ createdMs: NOW + 1 })
        .where(eq(tracks.id, dog.id))
        .run();
      expect(summariseSegments(handle, NOW + MIN, undefined, state).summarised).toBe(1);
      expect(JSON.parse(factsOf(s.id)?.classes ?? "")).toEqual({
        dog: { seenMs: 20_000, movingMs: 20_000 },
      });
      expect(rankOf(s.id)).toBe(RANK_ACTIVE);
      expect(factsOf(next.id)?.computedMs).toBe(NOW);
      // Checked once: the next batch has nothing to do.
      expect(summariseSegments(handle, NOW + 2 * MIN, undefined, state).summarised).toBe(0);
    });
  });
});

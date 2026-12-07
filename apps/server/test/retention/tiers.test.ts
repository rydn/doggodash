// Phase 6 retention tiers (docs/phase6-design.md section 1): the defaults reproduce the
// pre-phase-6 age deletion exactly, modes keep active footage longer, and the free-space guard
// deletes by (rank, end_ms, id) with every old safety rule intact.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import {
  audioLabelSpans,
  barkEpisodes,
  behaviourLabels,
  type DbHandle,
  segmentActivity,
} from "@doggodash/db";
import { defaultRetentionSettings, type RetentionSettings, type Settings } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { anyPolicy, eventAwarePolicy } from "../../src/analytics/retention-policy.js";
import { barkPolicy, labelSpanPolicy } from "../../src/audio/retention-policy.js";
import { type PassInput, retainUntilPolicy, runRetentionPass } from "../../src/retention/pass.js";
import {
  activityRank,
  behaviourLabelPolicy,
  createTierRanker,
  RANK_ACTIVE,
  RANK_DOG,
  RANK_MOTION,
  RANK_PINNED,
  RANK_QUIET,
} from "../../src/retention/tiers.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { silentLogger, tempDir, testServices } from "../helpers.js";
import {
  addSegment,
  DAY,
  du,
  fakeVolume,
  insertCamera,
  MIN,
  roomyVolume,
  segmentIds,
} from "./helpers.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);

type Facts = { analysed?: number; motion?: number; bark?: number; classes?: object };

describe("retention tiers", () => {
  let dir: string;
  let cleanup: () => void;
  let handle: DbHandle;
  let recDir: string;
  let base: Settings;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-tiers-"));
    const services = testServices(dir);
    handle = services.db;
    base = services.settings.get();
    recDir = services.config.recordings.dir;
    mkdirSync(recDir, { recursive: true });
    insertCamera(handle.db, "fake-1");
    insertCamera(handle.db, "fake-2");
  });
  afterEach(() => {
    handle.sqlite.close();
    cleanup();
  });

  const settingsWith = (
    retention: RetentionSettings | null,
    analytics: Partial<Settings["analytics"]> = {},
  ): Settings => ({
    ...base,
    retentionDays: 14,
    minFreeGib: 0,
    minFreePercent: 0,
    retention,
    analytics: { ...base.analytics, ...analytics },
  });

  const seg = (spec: Parameters<typeof addSegment>[2]) => addSegment(handle.db, recDir, spec);

  /** segment_activity facts for a one-minute segment (default: analysed, nothing happened). */
  const facts = (s: { id: number }, startMs: number, f: Facts = {}, cameraId = "fake-1") => {
    handle.db
      .insert(segmentActivity)
      .values({
        segmentId: s.id,
        cameraId,
        startMs,
        endMs: startMs + MIN,
        analysedMs: f.analysed ?? MIN,
        motionMs: f.motion ?? 0,
        barkMs: f.bark ?? 0,
        classes: JSON.stringify(f.classes ?? {}),
        computedMs: NOW,
        version: 1,
      })
      .run();
  };

  const policyFor = (settings: Settings) =>
    anyPolicy(
      retainUntilPolicy,
      eventAwarePolicy(handle, () => settings.analytics),
      labelSpanPolicy(handle),
      behaviourLabelPolicy(handle),
      barkPolicy(handle, () => settings.analytics),
    );

  const pass = (settings: Settings, overrides: Partial<PassInput> = {}, tiers = true) =>
    runRetentionPass({
      db: handle,
      recordingsDir: recDir,
      nowMs: NOW,
      settings,
      openFiles: new Set(),
      statfs: roomyVolume,
      guardMinAgeMs: DAY,
      policy: policyFor(settings),
      ...(tiers ? { tiers: createTierRanker(handle, settings, NOW) } : {}),
      log: silentLogger(),
      ...overrides,
    });

  describe("activityRank", () => {
    const row = (f: Facts) => ({
      startMs: 0,
      endMs: MIN,
      analysedMs: f.analysed ?? MIN,
      motionMs: f.motion ?? 0,
      barkMs: f.bark ?? 0,
      classes: JSON.stringify(f.classes ?? {}),
    });
    const active = ["person", "dog", "cat"];
    it("ranks quiet, motion, unknown and active segments", () => {
      expect(activityRank(null, active)).toBe(RANK_MOTION);
      expect(activityRank(row({}), active)).toBe(RANK_QUIET);
      expect(activityRank(row({ analysed: 0.79 * MIN }), active)).toBe(RANK_MOTION);
      expect(activityRank(row({ analysed: 0.8 * MIN }), active)).toBe(RANK_QUIET);
      expect(activityRank(row({ motion: 1 }), active)).toBe(RANK_MOTION);
      expect(activityRank(row({ bark: 5 }), active)).toBe(RANK_ACTIVE);
      expect(activityRank(row({ classes: { dog: { seenMs: 9000, movingMs: 10 } } }), active)).toBe(
        RANK_ACTIVE,
      );
      // A stationary dog is seen but not moving; a moving bird is motion, not active.
      expect(activityRank(row({ classes: { dog: { seenMs: 9000, movingMs: 0 } } }), active)).toBe(
        RANK_QUIET,
      );
      expect(
        activityRank(row({ classes: { bird: { seenMs: 9000, movingMs: 9000 } } }), active),
      ).toBe(RANK_MOTION);
      expect(
        activityRank(row({ classes: { bird: { seenMs: 9000, movingMs: 9000 } } }), ["bird"]),
      ).toBe(RANK_ACTIVE);
      expect(activityRank({ ...row({}), classes: "not json" }, active)).toBe(RANK_QUIET);
    });
  });

  describe("age deletion", () => {
    /**
     * Every pre-phase-6 case on two cameras: old/young, retain_until, a protected dog track
     * (inside and past eventRetentionDays), a labelled audio span, a bark episode, quiet,
     * motion and unsummarised facts.
     */
    const fixture = () => {
      const ids: number[] = [];
      const add = (cameraId: string, startMs: number, f: Facts | null, retainUntilMs?: number) => {
        const s = seg({ cameraId, startMs, ...(retainUntilMs ? { retainUntilMs } : {}) });
        if (f !== null) facts(s, startMs, f, cameraId);
        ids.push(s.id);
        return s;
      };
      for (const cameraId of ["fake-1", "fake-2"]) {
        for (const ageDays of [1, 13, 14, 15, 30, 89, 91, 200]) {
          const t = NOW - ageDays * DAY - MIN;
          add(cameraId, t, {});
          add(cameraId, t + 2 * MIN, { motion: 1000 });
          add(cameraId, t + 4 * MIN, null);
          add(cameraId, t + 6 * MIN, { classes: { dog: { seenMs: 5000, movingMs: 5000 } } });
          add(cameraId, t + 8 * MIN, {}, NOW + DAY);
          add(cameraId, t + 10 * MIN, {}, NOW - 1);
        }
      }
      // Dog tracks: one 30 days old (protected), one 100 days old (past eventRetentionDays).
      for (const ageDays of [30, 200]) {
        insertTrack(handle.db, { startMs: NOW - ageDays * DAY - MIN + 6 * MIN });
      }
      insertTrack(handle.db, { cameraId: "fake-2", class: "person", startMs: NOW - 30 * DAY });
      // A labelled audio span 200 days ago, a bark episode 15 days ago on fake-2.
      const spanAt = NOW - 200 * DAY - MIN + 2 * MIN;
      handle.db
        .insert(audioLabelSpans)
        .values({
          cameraId: "fake-1",
          startMs: spanAt,
          endMs: spanAt + 30_000,
          createdMs: NOW,
          updatedMs: NOW,
        })
        .run();
      const barkAt = NOW - 15 * DAY - MIN + 4 * MIN;
      handle.db
        .insert(barkEpisodes)
        .values({
          uuid: randomUUID(),
          cameraId: "fake-2",
          bootId: "boot",
          startMs: barkAt,
          endMs: barkAt + 5000,
          endReason: "quiet",
          kind: "bark",
          tagger: "tone",
          review: "unreviewed",
          createdMs: NOW,
        })
        .run();
      return ids;
    };

    const reset = () =>
      handle.sqlite.exec(
        "DELETE FROM recording_segments; DELETE FROM tracks; DELETE FROM audio_label_spans; DELETE FROM bark_episodes;",
      );
    const keptKeys = () =>
      (
        handle.sqlite
          .prepare("SELECT camera_id AS c, start_ms AS s FROM recording_segments ORDER BY c, s")
          .all() as { c: string; s: number }[]
      ).map((r) => `${r.c}@${r.s}`);

    it("with the default settings deletes exactly what the pre-phase-6 pass deletes", async () => {
      for (const protectBarkFootage of [false, true]) {
        for (const eventRetentionDays of [90, 7]) {
          for (const retention of [null, defaultRetentionSettings(14)]) {
            const settings = settingsWith(retention, {
              eventRetentionDays,
              audio: { ...base.analytics.audio, protectBarkFootage },
            });
            reset();
            fixture();
            const old = await pass(settings, {}, false);
            const keptOld = keptKeys();
            reset();
            fixture();
            const fresh = await pass(settings);
            expect(keptKeys()).toEqual(keptOld);
            expect(fresh.ageDeleted).toBe(old.ageDeleted);
            expect(fresh.ageDeleted).toBeGreaterThan(0);
          }
        }
      }
    });

    it("mode motion keeps motion and unknown footage for modeDays, quiet for continuousDays", async () => {
      const t = NOW - 10 * DAY;
      const quiet = seg({ startMs: t });
      facts(quiet, t);
      const motion = seg({ startMs: t + MIN });
      facts(motion, t + MIN, { motion: 500 });
      const unknown = seg({ startMs: t + 2 * MIN });
      const partial = seg({ startMs: t + 3 * MIN });
      facts(partial, t + 3 * MIN, { analysed: 0.5 * MIN });
      const tooOld = seg({ startMs: NOW - 31 * DAY });
      facts(tooOld, NOW - 31 * DAY, { motion: 500 });
      const young = seg({ startMs: NOW - 2 * DAY });
      facts(young, NOW - 2 * DAY);
      const settings = settingsWith({
        ...defaultRetentionSettings(14),
        default: { continuousDays: 3, mode: "motion", modeDays: 30 },
      });
      const result = await pass(settings);
      expect(segmentIds(handle.db)).toEqual([motion.id, unknown.id, partial.id, young.id]);
      expect(existsSync(quiet.abs)).toBe(false);
      expect(result.ageDeleted).toBe(2);
    });

    it("mode active_objects keeps moving active classes and barks; per-camera profiles apply", async () => {
      const t = NOW - 10 * DAY;
      const motion = seg({ startMs: t });
      facts(motion, t, { motion: 500 });
      const dog = seg({ startMs: t + MIN });
      facts(dog, t + MIN, { classes: { dog: { seenMs: 9000, movingMs: 3000 } } });
      const restingDog = seg({ startMs: t + 2 * MIN });
      facts(restingDog, t + 2 * MIN, { classes: { dog: { seenMs: 9000, movingMs: 0 } } });
      const bark = seg({ startMs: t + 3 * MIN });
      facts(bark, t + 3 * MIN, { bark: 2000 });
      const unknown = seg({ startMs: t + 4 * MIN });
      // fake-2 keeps everything 14 days (its own profile).
      const other = seg({ cameraId: "fake-2", startMs: t });
      facts(other, t, {}, "fake-2");
      const settings = settingsWith({
        default: { continuousDays: 3, mode: "active_objects", modeDays: 30 },
        cameras: { "fake-2": { continuousDays: 14, mode: "all", modeDays: 14 } },
        activeClasses: ["person", "dog", "cat"],
      });
      await pass(settings);
      expect(segmentIds(handle.db)).toEqual([dog.id, bark.id, other.id]);
      expect([motion, restingDog, unknown].some((s) => existsSync(s.abs))).toBe(false);

      // activeClasses applies retroactively: without dog, the moving dog is only motion.
      await pass(
        settingsWith({ ...(settings.retention as RetentionSettings), activeClasses: ["person"] }),
      );
      expect(segmentIds(handle.db)).toEqual([bark.id, other.id]);
    });

    it("dog and pinned footage keep their own lifetimes under any mode", async () => {
      const t = NOW - 40 * DAY;
      const dogSeg = seg({ startMs: t });
      facts(dogSeg, t);
      insertTrack(handle.db, { startMs: t + 10_000 });
      const labelled = seg({ startMs: NOW - 300 * DAY });
      facts(labelled, NOW - 300 * DAY);
      handle.db
        .insert(behaviourLabels)
        .values({
          cameraId: "fake-1",
          startMs: NOW - 300 * DAY + 5000,
          endMs: NOW - 300 * DAY + 20_000,
          label: "eating",
          createdMs: NOW,
          updatedMs: NOW,
        })
        .run();
      const plain = seg({ startMs: t + MIN });
      facts(plain, t + MIN, { motion: 100 });
      await pass(
        settingsWith({
          ...defaultRetentionSettings(14),
          default: { continuousDays: 1, mode: "motion", modeDays: 30 },
        }),
      );
      expect(segmentIds(handle.db)).toEqual([dogSeg.id, labelled.id]);
    });

    it("skips segments a clip export reads", async () => {
      const old = seg({ startMs: NOW - 20 * DAY });
      const result = await pass(settingsWith(null), { inUse: new Set([old.id]) });
      expect(segmentIds(handle.db)).toEqual([old.id]);
      expect(result.skippedInUse).toBe(1);
      expect(result.ageDeleted).toBe(0);
    });
  });

  describe("free-space guard", () => {
    const GB = 1e9;
    /** A 100-byte-per-segment volume that needs `need` bytes freed (threshold via minFreeGib). */
    const tight = (settings: Settings, need: number) => {
      const total = 10 * GB;
      const threshold = 1024 ** 3; // minFreeGib 1
      return {
        settings: { ...settings, minFreeGib: 1, minFreePercent: 0 },
        statfs: fakeVolume(recDir, total, total - du(recDir) - threshold + need),
        hysteresisBytes: 0,
      };
    };

    it("deletes quiet footage first, then motion, active, dog and pinned last", async () => {
      const t = NOW - 5 * DAY;
      const pinned = seg({ startMs: t, retainUntilMs: NOW + DAY, bytes: 100 });
      facts(pinned, t);
      const dogSeg = seg({ startMs: t + MIN, bytes: 100 });
      facts(dogSeg, t + MIN);
      insertTrack(handle.db, { startMs: t + MIN + 1000 });
      const active = seg({ startMs: t + 2 * MIN, bytes: 100 });
      facts(active, t + 2 * MIN, { bark: 10 });
      const motion = seg({ startMs: t + 3 * MIN, bytes: 100 });
      facts(motion, t + 3 * MIN, { motion: 10 });
      const unknown = seg({ startMs: t + 4 * MIN, bytes: 100 });
      const quietNew = seg({ startMs: t + 6 * MIN, bytes: 100 });
      facts(quietNew, t + 6 * MIN);
      const quietOld = seg({ startMs: t - DAY, bytes: 100 });
      facts(quietOld, t - DAY);
      const fresh = seg({ startMs: NOW - 2 * MIN, bytes: 100 });

      const ranker = createTierRanker(handle, settingsWith(null), NOW);
      expect(await ranker.guardOrder(NOW - DAY)).toEqual([
        { id: quietOld.id, rank: RANK_QUIET },
        { id: quietNew.id, rank: RANK_QUIET },
        { id: motion.id, rank: RANK_MOTION },
        { id: unknown.id, rank: RANK_MOTION },
        { id: active.id, rank: RANK_ACTIVE },
        { id: dogSeg.id, rank: RANK_DOG },
        { id: pinned.id, rank: RANK_PINNED },
      ]);

      // Free 4 segments' worth: both quiet, then motion and unknown, nothing active or above.
      const result = await pass(settingsWith(null), tight(settingsWith(null), 400));
      expect(result.guard).toBe("freed");
      expect(result.guardDeleted).toBe(4);
      expect(result.guardTier).toBe(RANK_MOTION);
      expect(segmentIds(handle.db)).toEqual([pinned.id, dogSeg.id, active.id, fresh.id]);

      // Short of space: everything older than the 24 h floor goes, pinned last; never `fresh`.
      const short = await pass(settingsWith(null), tight(settingsWith(null), 10 * GB));
      expect(short.guard).toBe("short");
      expect(short.guardTier).toBe(RANK_PINNED);
      expect(segmentIds(handle.db)).toEqual([fresh.id]);
    });

    it("keeps the open-file and clip rules", async () => {
      const t = NOW - 5 * DAY;
      const open = seg({ startMs: t, bytes: 100 });
      facts(open, t);
      const clip = seg({ startMs: t + MIN, bytes: 100 });
      facts(clip, t + MIN);
      const other = seg({ startMs: t + 2 * MIN, bytes: 100 });
      facts(other, t + 2 * MIN, { motion: 5 });
      const result = await pass(settingsWith(null), {
        ...tight(settingsWith(null), 300),
        openFiles: new Set([open.abs]),
        inUse: new Set([clip.id]),
      });
      expect(segmentIds(handle.db)).toEqual([open.id, clip.id]);
      expect(result).toMatchObject({ skippedOpen: 1, skippedInUse: 1, guardDeleted: 1 });
    });

    it("without tiers keeps the pre-phase-6 order (oldest first)", async () => {
      const t = NOW - 5 * DAY;
      const old = seg({ startMs: t, retainUntilMs: NOW + DAY, bytes: 100 });
      const quiet = seg({ startMs: t + MIN, bytes: 100 });
      facts(quiet, t + MIN);
      const result = await pass(settingsWith(null), tight(settingsWith(null), 100), false);
      expect(segmentIds(handle.db)).toEqual([quiet.id]);
      expect(result.guardTier).toBeNull();
      expect(old.id).toBeLessThan(quiet.id);
    });
  });
});

// Recording activity (docs/summaries-design.md 1.2): the scoped dog-span table ranks every
// segment exactly like the unscoped guard order, unscoped callers keep the original SQL, the
// lifetime follows each retention rule, and buckets take the highest tier and earliest end.
import type { RetentionSettings, Settings } from "@doggodash/shared";
import { recordingActivitySchema } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTierRanker,
  DOG_SOURCES_SQL,
  RANK_ACTIVE,
  RANK_DOG,
  RANK_MOTION,
  RANK_PINNED,
  RANK_QUIET,
  rankParams,
  withDogSpans,
} from "../../src/retention/tiers.js";
import {
  classTotals,
  forEachRankedSegment,
  keptUntil,
  recordingActivity,
} from "../../src/summaries/recording.js";
import {
  audioLabelSpan,
  bark,
  DAY,
  type Fixture,
  HOUR,
  insertTrack,
  MIN,
  NOW,
  openFixture,
  segment,
} from "./fixture.js";

const PROFILE = { continuousDays: 3, mode: "active_objects" as const, modeDays: 10 };

describe("recording activity", () => {
  let f: Fixture;
  let settings: Settings;

  beforeEach(() => {
    f = openFixture();
    const retention: RetentionSettings = {
      default: PROFILE,
      cameras: {},
      activeClasses: ["person", "dog", "cat"],
    };
    settings = {
      ...f.base,
      retentionDays: 3,
      retention,
      analytics: { ...f.base.analytics, eventRetentionDays: 30 },
    };
  });
  afterEach(() => f.cleanup());

  const ranksOf = async (cameraId: string | null, fromMs: number, toMs: number) => {
    const ranks = new Map<number, number>();
    await forEachRankedSegment(f.handle, settings, NOW, { cameraId, fromMs, toMs }, (rows) => {
      for (const r of rows) ranks.set(r.id, r.rank);
    });
    return ranks;
  };

  it("ranks every segment of a scoped window like the unscoped guard order", async () => {
    const t0 = NOW - 2 * DAY;
    // Three hours of segments on two cameras with a mix of facts.
    for (let i = 0; i < 180; i++) {
      const at = t0 + i * MIN;
      const kind = i % 6;
      const facts =
        kind === 0
          ? null
          : kind === 1
            ? { motion: 1000 }
            : kind === 2
              ? { classes: { person: { seenMs: 5000, movingMs: 2000 } } }
              : kind === 3
                ? { bark: 500 }
                : {};
      segment(f, at, facts);
      segment(f, at, i % 5 === 0 ? { motion: 10 } : {}, { cameraId: "fake-2" });
    }
    segment(f, t0 + 30 * MIN + 10_000, {}, { retainUntilMs: NOW + DAY });
    // Dog tracks: one long one starting the day before (lookback), one inside, one on fake-2.
    insertTrack(f.handle.db, { startMs: t0 - 2 * HOUR, endMs: t0 + 5 * MIN });
    insertTrack(f.handle.db, { startMs: t0 + 70 * MIN, endMs: t0 + 72 * MIN });
    insertTrack(f.handle.db, { cameraId: "fake-2", startMs: t0 + 90 * MIN, endMs: t0 + 95 * MIN });
    insertTrack(f.handle.db, { class: "person", startMs: t0 + 100 * MIN, endMs: t0 + 101 * MIN });
    // A bark episode (protects footage) and a rejected one (does not); a label span pins.
    bark(f, t0 + 120 * MIN);
    bark(f, t0 + 130 * MIN, { review: "rejected" });
    audioLabelSpan(f, t0 + 150 * MIN, t0 + 151 * MIN);

    const guard = await createTierRanker(f.handle, settings, NOW).guardOrder(NOW);
    const expected = new Map(guard.map((r) => [r.id, r.rank]));
    // Windows inside the fixture, per camera and over every camera.
    for (const [cameraId, from, to] of [
      ["fake-1", t0, t0 + 3 * HOUR],
      ["fake-1", t0 + 65 * MIN, t0 + 75 * MIN],
      ["fake-2", t0 + 80 * MIN, t0 + 2 * HOUR],
      [null, t0 + 110 * MIN, t0 + 160 * MIN],
    ] as const) {
      const ranks = await ranksOf(cameraId, from, to);
      expect(ranks.size).toBeGreaterThan(0);
      for (const [id, rank] of ranks) expect(rank, `segment ${id}`).toBe(expected.get(id));
    }
    const all = await ranksOf("fake-1", t0, t0 + 3 * HOUR);
    const counts = [RANK_QUIET, RANK_MOTION, RANK_ACTIVE, RANK_DOG, RANK_PINNED].map(
      (rank) => [...all.values()].filter((r) => r === rank).length,
    );
    for (const n of counts) expect(n).toBeGreaterThan(0);
  });

  it("keeps the unscoped dog-span statement unchanged", async () => {
    const params = rankParams(settings, NOW);
    const prepare = vi.spyOn(f.handle.sqlite, "prepare");
    await withDogSpans(f.handle, params, async () => undefined);
    expect(prepare.mock.calls.map((c) => c[0])).toContain(DOG_SOURCES_SQL);
    prepare.mockClear();
    await withDogSpans(f.handle, params, async () => undefined, {
      cameraId: "fake-1",
      fromMs: NOW - HOUR,
      toMs: NOW,
    });
    expect(prepare.mock.calls.map((c) => c[0])).not.toContain(DOG_SOURCES_SQL);
    prepare.mockRestore();
  });

  it("scopes the dog spans to the camera and time", async () => {
    insertTrack(f.handle.db, { startMs: NOW - 3 * HOUR, endMs: NOW - 3 * HOUR + MIN });
    insertTrack(f.handle.db, { startMs: NOW - 30 * MIN, endMs: NOW - 29 * MIN });
    insertTrack(f.handle.db, {
      cameraId: "fake-2",
      startMs: NOW - 30 * MIN,
      endMs: NOW - 20 * MIN,
    });
    const params = rankParams(settings, NOW);
    const rows = (scope?: Parameters<typeof withDogSpans>[3]) =>
      withDogSpans(
        f.handle,
        params,
        async (table) => f.handle.sqlite.prepare(`SELECT camera_id FROM temp.${table}`).all(),
        scope,
      );
    expect(await rows()).toHaveLength(3);
    expect(await rows({ cameraId: "fake-1", fromMs: NOW - HOUR, toMs: NOW })).toEqual([
      { camera_id: "fake-1" },
    ]);
    expect(await rows({ cameraId: null, fromMs: NOW - HOUR, toMs: NOW })).toHaveLength(2);
  });

  it("gives each segment its lifetime and rule", () => {
    const at = { endMs: NOW, retainUntilMs: null, labelled: false };
    expect(keptUntil({ ...at, rank: RANK_QUIET }, PROFILE, 30)).toEqual({
      keptUntilMs: NOW + 3 * DAY,
      keptBy: "continuous",
    });
    expect(keptUntil({ ...at, rank: RANK_MOTION }, PROFILE, 30).keptBy).toBe("continuous");
    expect(keptUntil({ ...at, rank: RANK_ACTIVE }, PROFILE, 30)).toEqual({
      keptUntilMs: NOW + 10 * DAY,
      keptBy: "mode",
    });
    expect(keptUntil({ ...at, rank: RANK_DOG }, PROFILE, 30)).toEqual({
      keptUntilMs: NOW + 30 * DAY,
      keptBy: "dog",
    });
    // The mode keeps dog footage longer than the event retention: the mode wins.
    expect(keptUntil({ ...at, rank: RANK_DOG }, PROFILE, 5)).toEqual({
      keptUntilMs: NOW + 10 * DAY,
      keptBy: "mode",
    });
    expect(
      keptUntil({ ...at, rank: RANK_PINNED, retainUntilMs: NOW + 99 * DAY }, PROFILE, 30),
    ).toEqual({ keptUntilMs: NOW + 99 * DAY, keptBy: "pinned" });
    expect(keptUntil({ ...at, rank: RANK_PINNED, labelled: true }, PROFILE, 30)).toEqual({
      keptUntilMs: null,
      keptBy: "pinned",
    });
  });

  it("buckets by step with the highest tier and the earliest lifetime", async () => {
    const t0 = NOW - DAY;
    segment(f, t0, {}); // quiet
    segment(f, t0 + MIN, { classes: { dog: { seenMs: 4000, movingMs: 3000 } } }); // active
    segment(f, t0 + 2 * MIN, null); // unsummarised: motion
    segment(f, t0 + 5 * MIN, { motion: 2000, bark: 700 });
    segment(f, t0 + 6 * MIN, {}, { retainUntilMs: NOW + 50 * DAY });
    segment(f, t0 + 7 * MIN, {});
    audioLabelSpan(f, t0 + 7 * MIN + 1000, t0 + 7 * MIN + 2000);

    const bySegment = await recordingActivity(
      f.handle,
      settings,
      NOW,
      { cameraId: "fake-1", from: t0, to: t0 + 10 * MIN },
      null,
    );
    expect(recordingActivitySchema.parse(bySegment)).toEqual(bySegment);
    expect(bySegment.step).toBe("segment");
    expect(bySegment.buckets.map((b) => b.tier)).toEqual([
      "quiet",
      "active",
      "motion",
      "active",
      "pinned",
      "pinned",
    ]);
    const unsummarised = bySegment.buckets[2];
    expect(unsummarised?.summarised).toBe(false);
    expect(unsummarised?.keptUntilMs).toBe(t0 + 3 * MIN + 3 * DAY);
    expect(bySegment.buckets[1]).toMatchObject({ dogMs: 4000, movingMs: 3000, keptBy: "mode" });
    expect(bySegment.buckets[4]).toMatchObject({ keptUntilMs: NOW + 50 * DAY, keptBy: "pinned" });
    expect(bySegment.buckets[5]).toMatchObject({ keptUntilMs: null, keptBy: "pinned" });

    const fiveMin = await recordingActivity(
      f.handle,
      settings,
      NOW,
      { cameraId: "fake-1", from: t0, to: t0 + 10 * MIN, step: "5m" },
      "quiet",
    );
    expect(fiveMin.guardTier).toBe("quiet");
    expect(fiveMin.buckets).toHaveLength(2);
    const [first, second] = fiveMin.buckets;
    expect(first).toMatchObject({
      startMs: t0,
      endMs: t0 + 5 * MIN,
      segmentId: null,
      summarised: false,
      tier: "active",
      recordedMs: 3 * MIN,
      dogMs: 4000,
      // The quiet segment ends first and goes first.
      keptUntilMs: t0 + MIN + 3 * DAY,
      keptBy: "continuous",
    });
    expect(second).toMatchObject({
      startMs: t0 + 5 * MIN,
      tier: "pinned",
      summarised: true,
      motionMs: 2000,
      barkMs: 700,
      keptUntilMs: t0 + 6 * MIN + 10 * DAY,
      keptBy: "mode",
    });
  });

  it("sums class groups from the facts", () => {
    expect(
      classTotals(
        JSON.stringify({
          dog: { seenMs: 10, movingMs: 1 },
          cat: { seenMs: 5 },
          person: { seenMs: 7, movingMs: 2 },
          bird: { seenMs: 3, movingMs: 3 },
        }),
      ),
    ).toEqual({ dogMs: 15, personMs: 7, otherMs: 3, movingMs: 6 });
    expect(classTotals("not json")).toEqual({ dogMs: 0, personMs: 0, otherMs: 0, movingMs: 0 });
    expect(classTotals(null).dogMs).toBe(0);
  });
});

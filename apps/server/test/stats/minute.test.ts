import {
  activitySegments,
  audioLabels,
  barkEpisodes,
  DOG_KEY_HIDDEN,
  DOG_KEY_HOUSEHOLD,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_UNKNOWN,
  rollupMinute,
  streamHealth,
  trackIdentities,
  tracks,
} from "@doggodash/db";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { advancePrunedThrough, readPrunedThrough } from "../../src/retention/stats-guard.js";
import { MINUTE_CHUNK_MS, minuteChunks, rebuildMinutes } from "../../src/stats/minute.js";
import {
  computeHorizons,
  EVIDENCE_TTL_MS,
  episodesIn,
  forgetHorizonCache,
  HORIZON_MARGIN_MS,
  OPEN_HORIZONS,
  retentionHorizons,
  segmentsIn,
  trackDogKey,
} from "../../src/stats/sources.js";
import { DAY_MS, dayBounds, MINUTE_MS } from "../../src/stats/time.js";
import type { Horizons } from "../../src/stats/types.js";
import {
  addEpisode,
  at,
  CAM1,
  CAM2,
  CAMERAS,
  minuteDogKeys,
  minuteSums,
  NORMAL_DAY_TRUTH,
  type StatsFixture,
  seedStatsFixture,
  statsDb,
} from "./fixture.js";

/** Rebuilds every camera over the local day in MINUTE_CHUNK_MS chunks. */
function buildDay(fx: StatsFixture, day: string, horizons: Horizons = OPEN_HORIZONS): void {
  const { startMs, endMs } = dayBounds(day, fx.tz);
  for (const cameraId of CAMERAS) {
    for (const c of minuteChunks(startMs, endMs)) {
      rebuildMinutes(fx.db, cameraId, c.start, c.end, fx.ctx(undefined, horizons));
    }
  }
}

function dump(fx: StatsFixture) {
  return fx.db
    .select()
    .from(rollupMinute)
    .orderBy(asc(rollupMinute.cameraId), asc(rollupMinute.minuteMs), asc(rollupMinute.dogKey))
    .all();
}

function daySums(fx: StatsFixture, day: string, cameraId: string, dogKey: number) {
  const { startMs, endMs } = dayBounds(day, fx.tz);
  return minuteSums(fx.db, cameraId, dogKey, startMs, endMs);
}

describe("rebuildMinutes on a normal day", () => {
  const fx = seedStatsFixture();
  const day = fx.days[0] as string;
  buildDay(fx, day);
  const len = dayBounds(day, fx.tz).endMs - dayBounds(day, fx.tz).startMs;

  it("matches the hand-computed dog rows", () => {
    const t1 = NORMAL_DAY_TRUTH[CAM1];
    expect(daySums(fx, day, CAM1, fx.dogA)).toMatchObject(t1.dogA);
    expect(daySums(fx, day, CAM1, fx.dogB)).toMatchObject(t1.dogB);
    expect(daySums(fx, day, CAM1, DOG_KEY_OTHER_ANIMAL)).toMatchObject(t1.other);
    const t2 = NORMAL_DAY_TRUTH[CAM2];
    expect(daySums(fx, day, CAM2, fx.dogA)).toMatchObject(t2.dogA);
    expect(daySums(fx, day, CAM2, DOG_KEY_UNKNOWN)).toMatchObject(t2.unknown);
    expect(daySums(fx, day, CAM2, DOG_KEY_OTHER_ANIMAL)).toMatchObject(t2.other);
    expect(daySums(fx, day, CAM2, fx.dogB).rows).toBe(0);
    expect(daySums(fx, day, CAM1, DOG_KEY_HIDDEN).rows).toBe(0);
  });

  it("matches the hand-computed camera rows, one per minute", () => {
    for (const cameraId of CAMERAS) {
      const c = daySums(fx, day, cameraId, DOG_KEY_HOUSEHOLD);
      expect(c).toMatchObject(NORMAL_DAY_TRUTH[cameraId].camera);
      expect(c.rows).toBe(len / MINUTE_MS);
      // 03:00-03:10 on fake-1: main offline but sub online still counts as online.
      expect(c.onlineMs).toBe(len);
      expect(c.analysedMs).toBe(len);
      expect(c.listeningMs).toBe(len);
    }
  });

  it("puts an episode's count in its start minute and spreads its ms over minutes", () => {
    const e3 = fx.episode("E3", day);
    const at21 = minuteSums(fx.db, CAM1, DOG_KEY_HOUSEHOLD, e3.startMs, e3.startMs + MINUTE_MS);
    expect(at21).toMatchObject({ barkMs: 60_000, barkEpisodes: 1, barkCount: 40 });
    const at2101 = minuteSums(
      fx.db,
      CAM1,
      DOG_KEY_HOUSEHOLD,
      e3.startMs + MINUTE_MS,
      e3.startMs + 2 * MINUTE_MS,
    );
    expect(at2101).toMatchObject({ barkMs: 60_000, barkEpisodes: 0, barkCount: 0 });
  });

  it("is idempotent and independent of the chunking", () => {
    const before = dump(fx);
    buildDay(fx, day);
    expect(dump(fx)).toEqual(before);
    // One odd-sized pass over the whole day gives the same rows.
    const { startMs, endMs } = dayBounds(day, fx.tz);
    for (const cameraId of CAMERAS) {
      for (const c of minuteChunks(startMs, endMs, 7 * MINUTE_MS)) {
        rebuildMinutes(fx.db, cameraId, c.start, c.end, fx.ctx());
      }
      rebuildMinutes(fx.db, cameraId, startMs, endMs, fx.ctx());
    }
    expect(dump(fx)).toEqual(before);
  });

  it("leaves minutes outside the range alone", () => {
    const fresh = seedStatsFixture({ days: 1 });
    const d = fresh.days[0] as string;
    const r = rebuildMinutes(fresh.db, CAM1, at(d, "08:00"), at(d, "08:15"), fresh.ctx());
    expect(r.minutes).toBe(15);
    expect(r.cameraRows).toBe(15);
    const all = minuteSums(fresh.db, CAM1, DOG_KEY_HOUSEHOLD, 0, Number.MAX_SAFE_INTEGER);
    expect(all.rows).toBe(15);
    expect(minuteSums(fresh.db, CAM1, fresh.dogA, 0, Number.MAX_SAFE_INTEGER).visibleMs).toBe(
      15 * MINUTE_MS,
    );
    expect(rebuildMinutes(fresh.db, CAM1, 5, 5, fresh.ctx()).minutes).toBe(0);
  });
});

describe("blind rule and corrections (K2)", () => {
  it("the source dog_key matches the manifest for every dog-group track", () => {
    const fx = seedStatsFixture();
    for (const t of fx.tracks) {
      if (t.dogKey === null) continue;
      expect([t.label, t.day, trackDogKey(fx.db, t.id)]).toEqual([t.label, t.day, t.dogKey]);
    }
    expect(trackDogKey(fx.db, 999_999)).toBeNull();
  });

  it("counts an uncorrected held-out track as hidden, never under the matcher's dog", () => {
    const fx = seedStatsFixture();
    const day = fx.days[2] as string;
    buildDay(fx, day);
    const span = fx.heldOut;
    expect(span?.day).toBe(day);
    const { startMs, endMs } = span as { startMs: number; endMs: number };
    expect(minuteSums(fx.db, CAM1, fx.dogA, startMs, endMs).rows).toBe(0);
    expect(minuteSums(fx.db, CAM2, fx.dogA, startMs, endMs).rows).toBe(0);
    const hidden = daySums(fx, day, CAM1, DOG_KEY_HIDDEN);
    expect(hidden).toMatchObject({
      visibleMs: 30 * MINUTE_MS,
      activeMs: 15 * MINUTE_MS,
      barkMs: 30_000,
      barkEpisodes: 1,
      barkCount: 5,
    });
    // T2 was auto Dog A but the user corrected it to Dog B: a correction counts.
    expect(daySums(fx, day, CAM1, fx.dogB)).toMatchObject({ visibleMs: 15 * MINUTE_MS });
    // Only Dog B is known at 08:05-08:20, so nobody is "together"; dog + person still counts.
    expect(daySums(fx, day, CAM1, DOG_KEY_HOUSEHOLD)).toMatchObject({
      togetherMs: 0,
      dogPersonMs: 15 * MINUTE_MS,
    });
    // Dog A keeps its T4 outside the span.
    expect(daySums(fx, day, CAM1, fx.dogA)).toMatchObject({ visibleMs: 5 * MINUTE_MS, barkMs: 0 });
  });

  it("moves the hidden track to the dog once the user corrects it", () => {
    const fx = seedStatsFixture();
    const day = fx.days[2] as string;
    buildDay(fx, day);
    const t1 = fx.track("T1", day);
    fx.db
      .update(trackIdentities)
      .set({
        correction: "dog",
        correctionDogId: fx.dogA,
        correctedMs: 1,
        effectiveStatus: "dog",
        effectiveDogId: fx.dogA,
      })
      .where(eq(trackIdentities.trackId, t1.id))
      .run();
    rebuildMinutes(fx.db, CAM1, t1.startMs, t1.endMs, fx.ctx());
    expect(daySums(fx, day, CAM1, DOG_KEY_HIDDEN).rows).toBe(0);
    expect(daySums(fx, day, CAM1, fx.dogA)).toMatchObject({
      visibleMs: 35 * MINUTE_MS,
      barkMs: 30_000,
    });
    expect(daySums(fx, day, CAM1, DOG_KEY_HOUSEHOLD).togetherMs).toBe(15 * MINUTE_MS);
  });

  it("counts a correction outside spans and drops the stale dog_key rows", () => {
    const fx = seedStatsFixture();
    const day1 = fx.days[1] as string;
    buildDay(fx, day1);
    expect(daySums(fx, day1, CAM2, fx.dogB)).toMatchObject({
      visibleMs: 5 * MINUTE_MS,
      distanceBl: 300,
    });
    expect(daySums(fx, day1, CAM2, DOG_KEY_UNKNOWN)).toMatchObject({ visibleMs: MINUTE_MS });

    const day0 = fx.days[0] as string;
    buildDay(fx, day0);
    const t4 = fx.track("T4", day0);
    fx.db
      .update(trackIdentities)
      .set({
        correction: "dog",
        correctionDogId: fx.dogB,
        correctedMs: 1,
        effectiveStatus: "dog",
        effectiveDogId: fx.dogB,
      })
      .where(eq(trackIdentities.trackId, t4.id))
      .run();
    rebuildMinutes(fx.db, CAM1, t4.startMs, t4.endMs, fx.ctx());
    expect(minuteSums(fx.db, CAM1, fx.dogA, t4.startMs, t4.endMs).rows).toBe(0);
    expect(minuteSums(fx.db, CAM1, fx.dogB, t4.startMs, t4.endMs)).toMatchObject({
      rows: 5,
      visibleMs: 5 * MINUTE_MS,
    });
  });

  it("never writes a person or household key as a dog row", () => {
    const fx = seedStatsFixture();
    for (const day of fx.days) buildDay(fx, day);
    const keys = minuteDogKeys(fx.db, fx.range.startMs, fx.range.endMs);
    expect(keys).toEqual(
      [
        DOG_KEY_OTHER_ANIMAL,
        DOG_KEY_HIDDEN,
        DOG_KEY_UNKNOWN,
        DOG_KEY_HOUSEHOLD,
        fx.dogA,
        fx.dogB,
      ].sort((a, b) => a - b),
    );
  });
});

describe("outages and DST", () => {
  it("records the outage and the 23-hour spring-forward day", () => {
    const fx = seedStatsFixture();
    const day = fx.days[3] as string; // 2026-03-29, Europe/London
    const { startMs, endMs } = dayBounds(day, fx.tz);
    expect(endMs - startMs).toBe(23 * 3_600_000);
    buildDay(fx, day);
    const c2 = daySums(fx, day, CAM2, DOG_KEY_HOUSEHOLD);
    expect(c2.rows).toBe(23 * 60);
    expect(c2).toMatchObject({
      onlineMs: 21 * 3_600_000,
      analysedMs: 21 * 3_600_000,
      listeningMs: 21 * 3_600_000,
      barkMs: 0,
    });
    expect(daySums(fx, day, CAM2, fx.dogA).rows).toBe(0);
    expect(daySums(fx, day, CAM1, DOG_KEY_HOUSEHOLD).onlineMs).toBe(23 * 3_600_000);
  });
});

describe("horizons (P3: never rebuild from a pruned source)", () => {
  it("keeps online_ms after stream_health was pruned", () => {
    const fx = seedStatsFixture({ days: 1 });
    const day = fx.days[0] as string;
    buildDay(fx, day);
    const before = dump(fx);
    fx.db.delete(streamHealth).run();
    const { endMs } = dayBounds(day, fx.tz);
    buildDay(fx, day, { ...OPEN_HORIZONS, health: endMs });
    expect(dump(fx)).toEqual(before);
    // Sanity: an open horizon would have erased it.
    buildDay(fx, day);
    expect(daySums(fx, day, CAM1, DOG_KEY_HOUSEHOLD).onlineMs).toBe(0);
  });

  it("keeps activity and barks of pruned tracks and episodes, also in a partial range", () => {
    const fx = seedStatsFixture({ days: 1 });
    const day = fx.days[0] as string;
    buildDay(fx, day);
    const before = dump(fx);
    fx.db.delete(audioLabels).run();
    fx.db.delete(barkEpisodes).run();
    fx.db.delete(activitySegments).run();
    fx.db.delete(trackIdentities).run();
    fx.db.delete(tracks).run();
    const { endMs } = dayBounds(day, fx.tz);
    buildDay(fx, day, { ...OPEN_HORIZONS, activity: endMs, barks: endMs });
    expect(dump(fx)).toEqual(before);

    // Horizon at 12:00: the morning is kept, the afternoon is rebuilt from the (empty) sources.
    const noon = at(day, "12:00");
    buildDay(fx, day, { ...OPEN_HORIZONS, activity: noon, barks: noon });
    expect(daySums(fx, day, CAM1, fx.dogA)).toMatchObject({
      visibleMs: 30 * MINUTE_MS,
      barkMs: 30_000,
    });
    expect(daySums(fx, day, CAM2, fx.dogA).rows).toBe(0);
    expect(daySums(fx, day, CAM1, DOG_KEY_HOUSEHOLD)).toMatchObject({
      personMs: 25 * MINUTE_MS,
      barkMs: 30_000,
    });
  });

  it("rebuilds the rebuildable group of a dog row and keeps its kept group", () => {
    const fx = seedStatsFixture({ days: 1 });
    const day = fx.days[0] as string;
    buildDay(fx, day);
    const t1 = fx.track("T1", day);
    fx.db
      .update(trackIdentities)
      .set({
        autoStatus: "dog",
        autoDogId: fx.dogB,
        effectiveStatus: "dog",
        effectiveDogId: fx.dogB,
      })
      .where(eq(trackIdentities.trackId, t1.id))
      .run();
    const r = rebuildMinutes(
      fx.db,
      CAM1,
      t1.startMs,
      t1.endMs,
      fx.ctx(undefined, { ...OPEN_HORIZONS, barks: Number.POSITIVE_INFINITY }),
    );
    expect(r.kept).toEqual(["barks"]);
    // Dog A keeps E1's 30 s of barking (barks not rebuildable) but loses T1's activity.
    expect(minuteSums(fx.db, CAM1, fx.dogA, t1.startMs, t1.endMs)).toMatchObject({
      rows: 1,
      visibleMs: 0,
      barkMs: 30_000,
    });
    expect(minuteSums(fx.db, CAM1, fx.dogB, t1.startMs, t1.endMs)).toMatchObject({
      visibleMs: 30 * MINUTE_MS,
      barkMs: 0,
    });
  });

  it("writes nothing when no group is rebuildable", () => {
    const fx = seedStatsFixture({ days: 1 });
    const day = fx.days[0] as string;
    const closed: Horizons = Object.fromEntries(
      Object.keys(OPEN_HORIZONS).map((k) => [k, Number.POSITIVE_INFINITY]),
    ) as unknown as Horizons;
    const { startMs, endMs } = dayBounds(day, fx.tz);
    const r = rebuildMinutes(
      fx.db,
      CAM1,
      startMs,
      startMs + MINUTE_CHUNK_MS,
      fx.ctx(undefined, closed),
    );
    expect(r.cameraRows).toBe(0);
    expect(r.kept.length).toBe(5);
    expect(minuteSums(fx.db, CAM1, DOG_KEY_HOUSEHOLD, startMs, endMs).rows).toBe(0);
  });

  it("derives horizons from retention and from the oldest remaining rows", () => {
    const now = Date.UTC(2027, 0, 1);
    const ret = { trackRetentionDays: 365, sampleRetentionDays: 30 };
    const base = retentionHorizons(now, ret);
    expect(base.activity).toBe(now - 365 * DAY_MS + HORIZON_MARGIN_MS);
    expect(base.heat).toBe(now - 30 * DAY_MS + HORIZON_MARGIN_MS);
    expect(base.health).toBe(now - 90 * DAY_MS + HORIZON_MARGIN_MS);

    // Empty sources trust nothing (an empty table cannot tell "never" from "pruned").
    const empty = computeHorizons(statsDb().db, now, ret);
    expect(empty.activity).toBe(Number.POSITIVE_INFINITY);
    expect(empty.barks).toBe(Number.POSITIVE_INFINITY);
    expect(empty.health).toBe(base.health);

    // Nothing was pruned (no stored rollup older than the sources): the retention horizons stand,
    // so the first day with data is built like any other, also when it is rebuilt later.
    const fx = seedStatsFixture({ days: 2, sampleStepMs: 60_000 });
    const day0 = fx.days[0] as string;
    const wide = { ...ret, sampleRetentionDays: 365 };
    const open = retentionHorizons(now, wide);
    expect(computeHorizons(fx.db, now, wide)).toEqual(open);
    for (const cam of CAMERAS) {
      rebuildMinutes(fx.db, cam, fx.range.startMs, fx.range.endMs, fx.ctx());
    }
    expect(computeHorizons(fx.db, now, wide)).toEqual(open);

    // A stored minute before every source row that only saw the camera online is no evidence.
    const before = dayBounds(day0, fx.tz).startMs - DAY_MS;
    fx.db
      .insert(rollupMinute)
      .values({ cameraId: CAM1, minuteMs: before, dogKey: 0, onlineMs: MINUTE_MS })
      .run();
    forgetHorizonCache(fx.db);
    expect(computeHorizons(fx.db, now, wide)).toEqual(open);

    // Stored values no remaining row explains: rows were pruned (and retention raised since).
    // The horizon moves to the oldest complete row: the start of the row that ENDS first
    // (prune deletes by end).
    fx.db
      .insert(rollupMinute)
      .values({
        cameraId: CAM1,
        minuteMs: before + MINUTE_MS,
        dogKey: 0,
        personMs: 1000,
        barkMs: 1000,
        analysedMs: 1000,
        listeningMs: 1000,
      })
      .run();
    forgetHorizonCache(fx.db); // written behind the builders' back
    const h = computeHorizons(fx.db, now, wide);
    expect(h.activity).toBe(fx.track("T2", day0).startMs);
    expect(h.quality).toBe(h.activity);
    expect(h.barks).toBe(fx.episode("E2", day0).startMs);
    expect(h.analysed).toBe(dayBounds(day0, fx.tz).startMs);
    expect(h.listening).toBe(dayBounds(day0, fx.tz).startMs);
    expect(h.heat).toBe(fx.track("T1", day0).startMs);
    // Long after: the retention cutoff wins.
    const later = computeHorizons(fx.db, now + 400 * DAY_MS, ret);
    expect(later.activity).toBe(retentionHorizons(now + 400 * DAY_MS, ret).activity);
  });

  it("caches the evidence scan until the source, the range or the TTL changes (F5)", () => {
    const now = Date.UTC(2027, 0, 1);
    const wide = { trackRetentionDays: 365, sampleRetentionDays: 365 };
    const fx = seedStatsFixture({ days: 2, sampleStepMs: 60_000 });
    const day0 = fx.days[0] as string;
    const open = retentionHorizons(now, wide);
    expect(computeHorizons(fx.db, now, wide)).toEqual(open);

    // Evidence written behind the cache: the cached "no evidence" answer stands.
    const before = dayBounds(day0, fx.tz).startMs - DAY_MS;
    fx.db
      .insert(rollupMinute)
      .values({ cameraId: CAM2, minuteMs: before, dogKey: 0, personMs: 1000, barkMs: 1000 })
      .run();
    expect(computeHorizons(fx.db, now + 30_000, wide)).toEqual(
      retentionHorizons(now + 30_000, wide),
    );
    // The TTL ends it.
    const late = now + EVIDENCE_TTL_MS;
    const h = computeHorizons(fx.db, late, wide);
    expect(h.activity).toBe(fx.track("T2", day0).startMs);
    expect(h.barks).toBe(fx.episode("E2", day0).startMs);
    expect(h.analysed).toBe(retentionHorizons(late, wide).analysed); // no analysed evidence

    // A narrower range (later now) reuses the scan: the evidence is still inside it.
    expect(computeHorizons(fx.db, late + 60_000, wide).activity).toBe(h.activity);
    // Long after: the retention cutoff wins.
    const past = before + 366 * DAY_MS;
    expect(computeHorizons(fx.db, past, wide).activity).toBe(
      retentionHorizons(past, wide).activity,
    );

    // A changed source (its earliest row deleted) scans again.
    forgetHorizonCache(fx.db);
    expect(computeHorizons(fx.db, late, wide).activity).toBe(h.activity);
    fx.db.delete(rollupMinute).where(eq(rollupMinute.minuteMs, before)).run();
    expect(computeHorizons(fx.db, late, wide).activity).toBe(h.activity); // cached
    const first = fx.db.select().from(tracks).orderBy(asc(tracks.startMs)).limit(1).get();
    fx.db
      .delete(tracks)
      .where(eq(tracks.id, first?.id ?? 0))
      .run();
    expect(computeHorizons(fx.db, late, wide).activity).toBe(
      retentionHorizons(late, wide).activity,
    );
  });

  it("never trusts a range the prune recorded as cut, even with surviving rows in it", () => {
    const now = Date.UTC(2027, 0, 1);
    const wide = { trackRetentionDays: 365, sampleRetentionDays: 365 };
    const fx = seedStatsFixture({ days: 2, sampleStepMs: 60_000 });
    const open = retentionHorizons(now, wide);
    expect(computeHorizons(fx.db, now, wide)).toEqual(open);

    // A prune with short retention cut through the middle of the data; the rows before the cut
    // (protected tracks, say) are still there and no stored rollup lies before them, so only the
    // watermark tells the rebuild that the range is incomplete.
    const cut = dayBounds(fx.days[1] as string, fx.tz).startMs;
    advancePrunedThrough(fx.db, { tracks: cut, analysed: cut - DAY_MS }, now);
    const h = computeHorizons(fx.db, now, wide);
    expect(h.activity).toBe(cut + HORIZON_MARGIN_MS);
    expect(h.quality).toBe(h.activity);
    expect(h.heat).toBe(h.activity); // samples go with their tracks
    expect(h.analysed).toBe(cut);
    expect(h.barks).toBe(open.barks);
    expect(h.listening).toBe(open.listening);
    expect(h.health).toBe(open.health);

    // The watermark only moves later.
    advancePrunedThrough(fx.db, { tracks: cut - 5 * DAY_MS, samples: cut + DAY_MS }, now);
    expect(readPrunedThrough(fx.db)).toEqual({
      tracks: cut,
      analysed: cut - DAY_MS,
      samples: cut + DAY_MS,
    });
    expect(computeHorizons(fx.db, now, wide).heat).toBe(cut + DAY_MS + HORIZON_MARGIN_MS);
    // A later retention cutoff still wins.
    const later = now + 400 * DAY_MS;
    expect(computeHorizons(fx.db, later, wide).activity).toBe(
      retentionHorizons(later, wide).activity,
    );
  });
});

describe("source readers", () => {
  it("episodesIn counts closed, non-rejected episodes not labelled not_dog, flags duplicates", () => {
    const fx = seedStatsFixture({ days: 1 });
    const day = fx.days[0] as string;
    const open = addEpisode(fx.db, { cameraId: CAM1, startMs: at(day, "23:00"), endMs: null });
    const { startMs, endMs } = dayBounds(day, fx.tz);
    const got = episodesIn(fx.db, null, startMs, endMs);
    const ids = got.map((e) => e.id);
    expect(ids).not.toContain(open);
    expect(ids).not.toContain(fx.episode("E5", day).id);
    expect(ids).not.toContain(fx.episode("E6", day).id);
    const e2 = got.find((e) => e.id === fx.episode("E2", day).id);
    expect(e2?.duplicateOfId).toBe(fx.episode("E1", day).id);
    const e7 = got.find((e) => e.id === fx.episode("E7", day).id);
    expect(e7).toMatchObject({ kind: "howl", barkCount: 0, dogKey: fx.dogA });
    const e3 = got.find((e) => e.id === fx.episode("E3", day).id);
    expect(e3).toMatchObject({ dogKey: null, trackId: null });
    const e4 = got.find((e) => e.id === fx.episode("E4", day).id);
    expect(e4?.continuationOfId).toBe(e3?.id);
    expect(episodesIn(fx.db, CAM2, startMs, endMs).every((e) => e.cameraId === CAM2)).toBe(true);

    // A label naming a kind overrides the detected kind and the bark count.
    fx.db
      .insert(audioLabels)
      .values({
        cameraId: CAM1,
        episodeId: e3?.id ?? 0,
        startMs: 0,
        endMs: 1,
        label: "whine",
        barkCount: 7,
        source: "episode",
        createdMs: 0,
        updatedMs: 0,
      })
      .run();
    expect(episodesIn(fx.db, CAM1, startMs, endMs).find((e) => e.id === e3?.id)).toMatchObject({
      kind: "whine",
      barkCount: 7,
    });
  });

  it("segmentsIn returns the overlapping segments with their dog_key", () => {
    const fx = seedStatsFixture({ days: 1 });
    const day = fx.days[0] as string;
    const segs = segmentsIn(fx.db, CAM1, at(day, "08:20"), at(day, "08:21"));
    expect(segs.map((s) => [s.dogKey, s.state])).toEqual([[fx.dogA, "stationary"]]);
  });
});

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { analyticsCoverage, eventsIn, trackSamples, tracks, trackZones } from "@doggodash/db";
import { defaultAnalyticsSettings } from "@doggodash/shared";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EVENTS_IN_KEEP_MS, pruneAnalytics } from "../../src/analytics/prune.js";
import { createRetention } from "../../src/retention/index.js";
import { readPrunedThrough } from "../../src/retention/stats-guard.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { DAY, fakeNotify, fakeRecorder, insertCamera, roomyVolume } from "../retention/helpers.js";
import { insertSample, insertTrack, insertVisit, insertZone } from "./tracks-fixture.js";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

describe("analytics prune", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let thumbsDir: string;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-prune-"));
    services = testServices(dir);
    thumbsDir = services.paths.thumbnailsDir;
    insertCamera(services.db.db, "fake-1");
  });
  afterEach(async () => {
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  const db = () => services.db.db;
  /** A track ending at `endMs` with a thumbnail file. */
  const withThumb = (startMs: number, name: string) => {
    const rel = `fake-1/${new Date(startMs).toISOString().slice(0, 10)}/${name}.jpg`;
    const abs = join(thumbsDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "jpeg");
    const { id } = insertTrack(db(), { startMs, thumbState: "done", thumbPath: rel });
    return { id, abs };
  };
  const prune = (batchSize?: number, settings = defaultAnalyticsSettings()) =>
    pruneAnalytics({
      db: services.db,
      thumbnailsDir: thumbsDir,
      nowMs: NOW,
      settings,
      log: services.log,
      ...(batchSize === undefined ? {} : { batchSize }),
    });

  it("deletes samples after 30 days, in batches", async () => {
    const { id } = insertTrack(db(), { startMs: NOW - 40 * DAY });
    for (let i = 0; i < 7; i++) insertSample(db(), id, NOW - 31 * DAY + i);
    insertSample(db(), id, NOW - 29 * DAY);
    const result = await prune(3);
    expect(result.samples).toBe(7);
    const left = db().select({ ts: trackSamples.tsMs }).from(trackSamples).all();
    expect(left).toEqual([{ ts: NOW - 29 * DAY }]);
    // The track itself stays (track retention is 365 days).
    expect(db().select({ id: tracks.id }).from(tracks).all()).toEqual([{ id }]);
  });

  it("drops thumbnails after eventRetentionDays and whole tracks after trackRetentionDays", async () => {
    const recent = withThumb(NOW - 10 * DAY, "recent");
    const stale = withThumb(NOW - 100 * DAY, "stale");
    const ancient = withThumb(NOW - 400 * DAY, "ancient");
    insertSample(db(), ancient.id, NOW - 400 * DAY);
    const zoneId = insertZone(db(), "fake-1", "lawn", null);
    insertVisit(db(), ancient.id, zoneId, NOW - 400 * DAY);

    const result = await prune();
    expect(result).toMatchObject({ thumbnails: 2, tracks: 1, samples: 1 });
    expect(existsSync(recent.abs)).toBe(true);
    expect(existsSync(stale.abs)).toBe(false);
    expect(existsSync(ancient.abs)).toBe(false);
    const rows = db()
      .select({ id: tracks.id, state: tracks.thumbState, path: tracks.thumbPath })
      .from(tracks)
      .orderBy(asc(tracks.id))
      .all();
    expect(rows).toEqual([
      { id: recent.id, state: "done", path: expect.any(String) },
      { id: stale.id, state: "none", path: null },
    ]);
    expect(db().select().from(trackZones).all()).toEqual([]);
  });

  it("keeps tracks of protected classes for max(track, event) days", async () => {
    const settings = { ...defaultAnalyticsSettings(90), trackRetentionDays: 30 };
    const dog = insertTrack(db(), { class: "dog", startMs: NOW - 60 * DAY }).id;
    const cat = insertTrack(db(), { class: "cat", startMs: NOW - 60 * DAY }).id;
    const oldDog = insertTrack(db(), { class: "dog", startMs: NOW - 100 * DAY }).id;
    const result = await prune(undefined, settings);
    expect(result.tracks).toBe(2);
    const left = db().select({ id: tracks.id }).from(tracks).all();
    expect(left).toEqual([{ id: dog }]);
    expect([cat, oldDog]).not.toContain(left[0]?.id);
    // No protected classes: every class follows trackRetentionDays.
    await prune(undefined, { ...settings, protectedClasses: [] });
    expect(db().select({ id: tracks.id }).from(tracks).all()).toEqual([]);
  });

  it("keeps a thumbnail row when its file cannot be deleted, and ignores paths outside the root", async () => {
    const { id: outside } = insertTrack(db(), {
      startMs: NOW - 100 * DAY,
      thumbState: "done",
      thumbPath: "../../escape.jpg",
    });
    writeFileSync(join(dir, "escape.jpg"), "x");
    // A directory where the file should be: unlink fails with EPERM/EISDIR.
    const rel = "fake-1/2026-01-01/dir.jpg";
    mkdirSync(join(thumbsDir, rel), { recursive: true });
    const { id: stuck } = insertTrack(db(), {
      startMs: NOW - 100 * DAY,
      thumbState: "done",
      thumbPath: rel,
    });
    await prune();
    expect(existsSync(join(dir, "escape.jpg"))).toBe(true);
    const state = (id: number) =>
      db().select({ s: tracks.thumbState }).from(tracks).where(eq(tracks.id, id)).get()?.s;
    expect(state(outside)).toBe("none");
    expect(state(stuck)).toBe("done");
  });

  it("deletes old events_in and coverage rows and empty day dirs", async () => {
    db()
      .insert(eventsIn)
      .values([
        {
          id: "a",
          bootId: "b",
          seq: 1,
          kind: "track.start",
          receivedMs: NOW - EVENTS_IN_KEEP_MS - 1,
        },
        { id: "b", bootId: "b", seq: 2, kind: "track.start", receivedMs: NOW - DAY },
      ])
      .run();
    db()
      .insert(analyticsCoverage)
      .values([
        {
          cameraId: "fake-1",
          startMs: NOW - 400 * DAY,
          endMs: NOW - 399 * DAY,
          state: "analysing",
        },
        { cameraId: "fake-1", startMs: NOW - DAY, endMs: NOW, state: "analysing" },
      ])
      .run();
    const oldDay = join(thumbsDir, "fake-1", "2026-11-01");
    const today = join(thumbsDir, "fake-1", "2026-12-04");
    mkdirSync(oldDay, { recursive: true });
    mkdirSync(today, { recursive: true });
    writeFileSync(join(oldDay, "x.jpg.tmp"), "partial");

    const result = await prune();
    expect(result).toMatchObject({ eventsIn: 1, coverage: 1, dirsRemoved: 1 });
    expect(db().select({ id: eventsIn.id }).from(eventsIn).all()).toEqual([{ id: "b" }]);
    expect(db().select().from(analyticsCoverage).all()).toHaveLength(1);
    expect(existsSync(oldDay)).toBe(false);
    expect(existsSync(today)).toBe(true);
  });

  it("deletes coverage rows in batches", async () => {
    const old = NOW - 400 * DAY;
    db()
      .insert(analyticsCoverage)
      .values(
        Array.from({ length: 5 }, (_, i) => ({
          cameraId: "fake-1",
          startMs: old + i * 1000,
          endMs: old + i * 1000 + 500,
          state: "analysing" as const,
        })),
      )
      .run();
    const result = await prune(2);
    expect(result.coverage).toBe(5);
    expect(db().select().from(analyticsCoverage).all()).toEqual([]);
  });

  it("holds the sample, track and coverage cutoffs back to a day pending a rollup rebuild", async () => {
    const holdBackMs = NOW - 401 * DAY;
    const before = insertTrack(db(), { startMs: NOW - 402 * DAY }).id;
    const pending = insertTrack(db(), { startMs: NOW - 400 * DAY }).id;
    insertSample(db(), pending, NOW - 400 * DAY);
    const recentTrack = insertTrack(db(), { startMs: NOW - 40 * DAY }).id;
    insertSample(db(), recentTrack, NOW - 40 * DAY);
    db()
      .insert(analyticsCoverage)
      .values([
        {
          cameraId: "fake-1",
          startMs: NOW - 403 * DAY,
          endMs: NOW - 402 * DAY,
          state: "analysing",
        },
        {
          cameraId: "fake-1",
          startMs: NOW - 400 * DAY,
          endMs: NOW - 399 * DAY,
          state: "analysing",
        },
      ])
      .run();

    const result = await pruneAnalytics({
      db: services.db,
      thumbnailsDir: thumbsDir,
      nowMs: NOW,
      settings: defaultAnalyticsSettings(),
      log: services.log,
      holdBackMs,
    });
    // Only what ended before the pending day's start goes.
    expect(result).toMatchObject({ tracks: 1, samples: 0, coverage: 1 });
    // The statistics watermark records the cutoffs actually applied (the held-back ones).
    expect(readPrunedThrough(db())).toEqual({
      tracks: holdBackMs,
      analysed: holdBackMs,
      samples: holdBackMs,
    });
    const ids = db().select({ id: tracks.id }).from(tracks).orderBy(asc(tracks.id)).all();
    expect(ids.map((r) => r.id)).toEqual([pending, recentTrack]);
    expect(ids.map((r) => r.id)).not.toContain(before);
    expect(db().select().from(trackSamples).all()).toHaveLength(2);
    expect(db().select({ endMs: analyticsCoverage.endMs }).from(analyticsCoverage).all()).toEqual([
      { endMs: NOW - 399 * DAY },
    ]);

    // Without the hold-back the usual retention applies again.
    const next = await prune();
    expect(next).toMatchObject({ tracks: 1, samples: 2, coverage: 1 });
    expect(db().select({ id: tracks.id }).from(tracks).all()).toEqual([{ id: recentTrack }]);
    const s = defaultAnalyticsSettings();
    expect(readPrunedThrough(db())).toEqual({
      tracks: NOW - s.trackRetentionDays * DAY,
      analysed: NOW - s.trackRetentionDays * DAY,
      samples: NOW - s.sampleRetentionDays * DAY,
    });
    // It never moves back (retention raised later).
    await prune(undefined, { ...s, trackRetentionDays: 3650, sampleRetentionDays: 365 });
    expect(readPrunedThrough(db()).tracks).toBe(NOW - s.trackRetentionDays * DAY);
  });

  it("the retention service schedules it hourly and runs it on demand", async () => {
    const { id } = insertTrack(db(), { startMs: NOW - 40 * DAY });
    insertSample(db(), id, NOW - 31 * DAY);
    const retention = createRetention(
      {
        ...services,
        clock: { now: () => NOW },
        recorder: fakeRecorder(),
        notify: fakeNotify(),
      },
      { statfs: roomyVolume },
    );
    await retention.start();
    expect(services.scheduler.names).toEqual(
      expect.arrayContaining(["retention", "analytics.prune", "analytics.thumbnails"]),
    );
    expect((await retention.pruneAnalytics()).samples).toBe(1);
    await retention.stop();
    expect(services.scheduler.names).not.toContain("analytics.prune");
    expect(services.scheduler.names).not.toContain("analytics.thumbnails");
  });
});

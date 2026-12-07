import { existsSync, mkdirSync, rmSync } from "node:fs";
import { analyticsCoverage, motionSpans, notifications, rollupDirty, tracks } from "@doggodash/db";
import type { ServerEvent } from "@doggodash/shared";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNotify } from "../../src/notify/index.js";
import { VOLUME_MISSING } from "../../src/recorder/index.js";
import {
  createRetention,
  type RetentionOptions,
  type RetentionService,
} from "../../src/retention/index.js";
import { HOLD_BACK_MAX_AGE_MS } from "../../src/retention/stats-guard.js";
import type { Services } from "../../src/services.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { tempDir, testServices } from "../helpers.js";
import { ntfyYaml } from "../notify/fakes.js";
import {
  addSegment,
  DAY,
  fakeNotify,
  fakeRecorder,
  fakeVolume,
  insertCamera,
  MIN,
  roomyVolume,
  segmentIds,
} from "./helpers.js";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

describe("retention service", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let recDir: string;
  let notify: ReturnType<typeof fakeNotify>;
  let events: ServerEvent[];
  let retention: RetentionService | null;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-retention-svc-"));
    services = testServices(dir);
    recDir = services.config.recordings.dir;
    mkdirSync(recDir, { recursive: true });
    insertCamera(services.db.db, "fake-1");
    insertCamera(services.db.db, "fake-2");
    notify = fakeNotify();
    events = [];
    services.events.subscribe((e) => events.push(e));
    retention = null;
  });
  afterEach(async () => {
    await retention?.stop();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  const create = (
    overrides: Partial<RetentionOptions> = {},
    extra: { open?: ReadonlySet<string>; requireMount?: string } = {},
  ) => {
    const config =
      extra.requireMount === undefined
        ? services.config
        : {
            ...services.config,
            recordings: { ...services.config.recordings, require_mount: extra.requireMount },
          };
    retention = createRetention(
      {
        ...services,
        config,
        clock: { now: () => NOW },
        recorder: fakeRecorder(extra.open),
        notify,
      },
      { statfs: roomyVolume, ...overrides },
    );
    return retention;
  };

  const seg = (spec: Parameters<typeof addSegment>[2]) => addSegment(services.db.db, recDir, spec);

  it("runOnce deletes expired footage, records the run and emits storage.updated", async () => {
    const s = seg({ startMs: NOW - 15 * DAY, bytes: 1234 });
    const r = create();
    expect(r.lastRun()).toBeNull();
    const run = await r.runOnce();
    expect(run).toEqual({ atMs: NOW, deletedSegments: 1, freedBytes: 1234 });
    expect(r.lastRun()).toEqual(run);
    expect(existsSync(s.abs)).toBe(false);
    expect(events).toEqual([{ type: "storage.updated" }]);
    expect(notify.sent).toEqual([]);

    await r.runOnce();
    expect(events).toHaveLength(1); // nothing deleted: no event
  });

  it("uses retention_days from the settings table", async () => {
    seg({ startMs: NOW - 3 * DAY });
    const r = create();
    expect((await r.runOnce()).deletedSegments).toBe(0);
    services.settings.patch({ retentionDays: 2 });
    expect((await r.runOnce()).deletedSegments).toBe(1);
  });

  it("runs a pass when the settings change after start()", async () => {
    seg({ startMs: NOW - 3 * DAY });
    const r = create({ initialDelayMs: 60 * 60_000 });
    await r.start();
    expect(r.status().state).toBe("running");
    services.settings.patch({ retentionDays: 1 });
    await vi.waitFor(() => expect(r.lastRun()?.deletedSegments).toBe(1));
  });

  it("does not run two passes at once", async () => {
    for (let i = 0; i < 4; i++) seg({ startMs: NOW - 20 * DAY + i * MIN });
    const r = create();
    const [a, b] = await Promise.all([r.runOnce(), r.runOnce()]);
    expect(a.deletedSegments + b.deletedSegments).toBe(4);
    expect(b.deletedSegments).toBe(0);
  });

  it("skips the file the recorder is writing", async () => {
    const open = seg({ startMs: NOW - 15 * DAY });
    const r = create({}, { open: new Set([open.abs]) });
    expect((await r.runOnce()).deletedSegments).toBe(0);
    expect(existsSync(open.abs)).toBe(true);
  });

  it("sends disk_low when the guard deletes footage younger than retention", async () => {
    for (let i = 0; i < 10; i++) seg({ startMs: NOW - 2 * DAY + i * MIN, bytes: 1000 });
    services.settings.patch({ minFreeGib: 0, minFreePercent: 5 });
    const r = create({ statfs: fakeVolume(recDir, 100_000, 87_000), hysteresisBytes: 2000 });
    const run = await r.runOnce();
    expect(run.deletedSegments).toBe(4);
    expect(notify.sent).toHaveLength(1);
    const sent = notify.sent[0];
    expect(sent).toMatchObject({ kind: "disk_low", dedupeKey: "disk_low" });
    expect(sent?.body).toContain("4 recordings");
    expect(sent?.body).not.toContain(dir);
    expect(r.status().state).toBe("running");
  });

  it("always sends disk_low when the guard reaches dog footage, and records the tier", async () => {
    // Two-day-old dog footage only: younger than retention would also notify, so use old
    // footage kept by the dog policy (eventRetentionDays 90 > retentionDays 14).
    for (let i = 0; i < 3; i++) seg({ startMs: NOW - 20 * DAY + i * MIN, bytes: 1000 });
    insertTrack(services.db.db, { startMs: NOW - 20 * DAY, endMs: NOW - 20 * DAY + 3 * MIN });
    services.settings.patch({ minFreeGib: 0, minFreePercent: 5 });
    const r = create({ statfs: fakeVolume(recDir, 100_000, 95_000), hysteresisBytes: 1000 });
    const run = await r.runOnce();
    expect(run.deletedSegments).toBe(3);
    expect(run.guardTier).toBe("dog");
    expect(r.lastGuard()).toEqual({ tier: "dog", atMs: NOW });
    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]?.body).toContain("dog footage");
  });

  it("sends the dog-tier alert even right after an ordinary disk_low (review R4)", async () => {
    // A real outbox over ntfy: the dedupe decision is made when the row is stored.
    const { dir: ntfyDir, cleanup: ntfyCleanup } = tempDir("dd-retention-ntfy-");
    const svc = testServices(ntfyDir, { extraServerYaml: ntfyYaml("http://127.0.0.1:9") });
    try {
      const rec = svc.config.recordings.dir;
      mkdirSync(rec, { recursive: true });
      insertCamera(svc.db.db, "fake-1");
      let now = NOW;
      const clock = { now: () => now };
      const outbox = createNotify(
        { ...svc, clock },
        {
          env: { DOGGODASH_NTFY_TOKEN: "token" },
          fetch: async () => new Response('{"id":"x","event":"message"}', { status: 200 }),
        },
      );
      // Young footage the guard takes first, then old footage the dog policy keeps.
      for (let i = 0; i < 4; i++) {
        addSegment(svc.db.db, rec, { startMs: NOW - 2 * DAY + i * MIN, bytes: 1000 });
      }
      for (let i = 0; i < 3; i++) {
        addSegment(svc.db.db, rec, { startMs: NOW - 20 * DAY + i * MIN, bytes: 1000 });
      }
      insertTrack(svc.db.db, { startMs: NOW - 20 * DAY, endMs: NOW - 20 * DAY + 3 * MIN });
      svc.settings.patch({ minFreeGib: 0, minFreePercent: 5 });
      let other = 89_000;
      const r = createRetention(
        { ...svc, clock, recorder: fakeRecorder(), notify: outbox },
        {
          statfs: async (path) => fakeVolume(rec, 100_000, other)(path),
          hysteresisBytes: 1000,
        },
      );
      const first = await r.runOnce();
      expect(first.deletedSegments).toBe(2);
      expect(first.guardTier).toBe("motion");
      // Five minutes later the disk is short again and only dog footage is left past the young.
      now = NOW + 5 * MIN;
      other = 92_000;
      const second = await r.runOnce();
      expect(second.guardTier).toBe("dog");
      await new Promise((resolve) => setTimeout(resolve, 0));
      const rows = svc.db.db.select().from(notifications).orderBy(asc(notifications.id)).all();
      expect(rows.map((row) => [row.kind, row.dedupeKey, row.error])).toEqual([
        ["disk_low", "disk_low", null],
        ["disk_low", "disk_low_dog", null],
      ]);
      expect(rows[1]?.body).toContain("dog footage");
      await outbox.deliverDue();
      const sent = svc.db.db.select().from(notifications).all();
      expect(sent.every((row) => row.sentMs !== null)).toBe(true);
      await svc.scheduler.stop();
    } finally {
      svc.db.sqlite.close();
      ntfyCleanup();
    }
  });

  it("never deletes segments a clip export reads", async () => {
    const pinned = seg({ startMs: NOW - 15 * DAY });
    const other = seg({ startMs: NOW - 15 * DAY + MIN });
    retention = createRetention(
      {
        ...services,
        clock: { now: () => NOW },
        recorder: fakeRecorder(),
        notify,
        clipsInUse: () => new Set([pinned.id]),
      },
      { statfs: roomyVolume },
    );
    expect((await retention.runOnce()).deletedSegments).toBe(1);
    expect(existsSync(pinned.abs)).toBe(true);
    expect(existsSync(other.abs)).toBe(false);
  });

  it("applies saved retention profiles on the next pass; summarise() describes segments", async () => {
    const t = NOW - 10 * DAY;
    const quiet = seg({ startMs: t });
    const unknown = seg({ startMs: t + MIN });
    const r = create();
    services.db.db
      .insert(analyticsCoverage)
      .values({ cameraId: "fake-1", startMs: t - MIN, endMs: t + 2 * MIN, state: "analysing" })
      .run();
    // The daemon has been sending motion since the day before.
    services.db.db
      .insert(motionSpans)
      .values({
        cameraId: "fake-1",
        startMs: t - DAY,
        endMs: t - DAY + 10_000,
        activeMs: 1000,
        peak: 0.1,
      })
      .run();
    // Only the first segment gets facts (analysed, nothing happened): quiet.
    services.db.sqlite.exec(`DELETE FROM recording_segments WHERE id = ${unknown.id}`);
    expect((await r.summarise()).summarised).toBe(1);
    const again = seg({ startMs: t + MIN });
    services.settings.setRoot("retention", {
      default: { continuousDays: 3, mode: "motion", modeDays: 30 },
      cameras: {},
      activeClasses: ["dog"],
    });
    expect((await r.runOnce()).deletedSegments).toBe(1);
    expect(existsSync(quiet.abs)).toBe(false);
    expect(existsSync(again.abs)).toBe(true); // unknown counts as motion
  });

  it("reports degraded when the guard runs out of footage to delete", async () => {
    seg({ startMs: NOW - 2 * DAY, bytes: 1000 });
    services.settings.patch({ minFreeGib: 0, minFreePercent: 50 });
    let otherBytes = 90_000;
    const full = fakeVolume(recDir, 100_000, 0);
    const statfs = async (path: string) => {
      const space = await full(path);
      return { ...space, freeBytes: space.freeBytes - otherBytes };
    };
    const r = create({ statfs, hysteresisBytes: 0 });
    await r.runOnce();
    expect(r.status()).toEqual({
      name: "retention",
      state: "degraded",
      detail: "free space below threshold",
    });
    expect(notify.sent.map((n) => n.kind)).toEqual(["disk_low"]);

    // Still full with nothing left to delete: no new alert every 5 min.
    await r.runOnce();
    expect(notify.sent).toHaveLength(1);

    // Space comes back, then runs out again: a new alert.
    otherBytes = 0;
    await r.runOnce();
    expect(r.status().state).toBe("running");
    otherBytes = 90_000;
    await r.runOnce();
    expect(notify.sent).toHaveLength(2);
  });

  it("touches nothing while the recordings volume is not mounted", async () => {
    const s = seg({ startMs: NOW - 15 * DAY });
    const statfs = vi.fn(roomyVolume);
    const r = create(
      { isMountPoint: () => false, statfs },
      { requireMount: "/Volumes/DoggoDashTest" },
    );
    const run = await r.runOnce();
    expect(run.deletedSegments).toBe(0);
    expect(existsSync(s.abs)).toBe(true);
    expect(segmentIds(services.db.db)).toEqual([s.id]);
    expect(statfs).not.toHaveBeenCalled();
    expect(r.status()).toMatchObject({ state: "error", detail: VOLUME_MISSING });
  });

  it("treats a missing recordings dir like a missing volume", async () => {
    seg({ startMs: NOW - 15 * DAY, file: false });
    rmSync(recDir, { recursive: true });
    const r = create();
    expect((await r.runOnce()).deletedSegments).toBe(0);
    expect(segmentIds(services.db.db)).toHaveLength(1);
    expect(r.status().state).toBe("error");
  });

  describe("analytics prune", () => {
    /** A retention service whose stats days are UTC days, with a spy on its log. */
    const createUtc = () => {
      // One child logger for every area child, so its info calls can be read back.
      const log = services.log.child({});
      const info = vi.spyOn(log, "info");
      // pino types a child as Logger<never>; the parent's child() wants Logger<string>.
      vi.spyOn(services.log, "child").mockReturnValue(log as never);
      retention = createRetention(
        {
          ...services,
          config: { ...services.config, stats: { timezone: "UTC" } },
          clock: { now: () => NOW },
          recorder: fakeRecorder(),
          notify,
        },
        { statfs: roomyVolume },
      );
      const heldBackLogs = () =>
        info.mock.calls.filter((c) => c.includes("prune held back for pending statistics"));
      return { r: retention, heldBackLogs };
    };
    const trackIds = () =>
      services.db.db
        .select({ id: tracks.id })
        .from(tracks)
        .orderBy(asc(tracks.id))
        .all()
        .map((t) => t.id);

    it("returns freed pages after a prune that deleted rows, and not after an empty one", async () => {
      const { r } = createUtc();
      const exec = vi.spyOn(services.db.sqlite, "exec");
      const vacuums = () =>
        exec.mock.calls.filter((c) => c[0] === "PRAGMA incremental_vacuum(500)").length;
      await r.pruneAnalytics();
      expect(vacuums()).toBe(0);
      insertTrack(services.db.db, { startMs: NOW - 400 * DAY });
      expect((await r.pruneAnalytics()).tracks).toBe(1);
      expect(vacuums()).toBe(1);
    });

    it("holds the prune back for a day pending a rollup rebuild, then catches up", async () => {
      const { r, heldBackLogs } = createUtc();
      // The pending day is the UTC day 400 days ago; its track ended after the day began.
      const pendingDay = new Date(NOW - 400 * DAY).toISOString().slice(0, 10);
      services.db.db
        .insert(rollupDirty)
        .values({ day: pendingDay, firstMarkedMs: NOW, lastMarkedMs: NOW, reasons: "test" })
        .run();
      const older = insertTrack(services.db.db, { startMs: NOW - 402 * DAY }).id;
      const pending = insertTrack(services.db.db, { startMs: NOW - 400 * DAY }).id;
      const recent = insertTrack(services.db.db, { startMs: NOW - DAY }).id;

      expect((await r.pruneAnalytics()).tracks).toBe(1);
      expect(trackIds()).toEqual([pending, recent]);
      expect(trackIds()).not.toContain(older);
      // Logged once for the day, not on every hourly prune.
      await r.pruneAnalytics();
      expect(trackIds()).toEqual([pending, recent]);
      expect(heldBackLogs()).toHaveLength(1);

      // The stats runner rebuilt the day: the next prune deletes its raw rows.
      services.db.sqlite.prepare("DELETE FROM rollup_dirty").run();
      expect((await r.pruneAnalytics()).tracks).toBe(1);
      expect(trackIds()).toEqual([recent]);
    });

    it("stops holding back for a day pending longer than the bound, and says so (F8)", async () => {
      const { r, heldBackLogs } = createUtc();
      const warn = vi.spyOn(services.log.child({}), "warn");
      await r.start();
      const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      // Marked 49 h ago and never rebuilt (its build keeps failing): no longer waited for.
      services.db.db
        .insert(rollupDirty)
        .values({
          day: day(NOW - 400 * DAY),
          firstMarkedMs: NOW - HOLD_BACK_MAX_AGE_MS - 60 * MIN,
          lastMarkedMs: NOW,
        })
        .run();
      const older = insertTrack(services.db.db, { startMs: NOW - 402 * DAY }).id;
      const stuck = insertTrack(services.db.db, { startMs: NOW - 400 * DAY }).id;
      const recent = insertTrack(services.db.db, { startMs: NOW - DAY }).id;

      expect((await r.pruneAnalytics()).tracks).toBe(2);
      expect(trackIds()).toEqual([recent]);
      expect(trackIds()).not.toContain(older);
      expect(trackIds()).not.toContain(stuck);
      expect(heldBackLogs()).toEqual([]);
      const stuckWarnings = () =>
        warn.mock.calls.filter((c) =>
          c.includes("statistics rebuild pending too long; prune no longer held back for it"),
        );
      expect(stuckWarnings()).toHaveLength(1);
      expect(r.status()).toEqual({
        name: "retention",
        state: "degraded",
        detail: `statistics rebuild of ${day(NOW - 400 * DAY)} pending too long; prune no longer waits`,
      });
      // Warned once per day, not on every hourly prune.
      await r.pruneAnalytics();
      expect(stuckWarnings()).toHaveLength(1);

      // The stuck row is gone (the day was rebuilt): the status recovers.
      services.db.sqlite.prepare("DELETE FROM rollup_dirty").run();
      await r.pruneAnalytics();
      expect(r.status().state).toBe("running");
    });

    it("does not hold back for a recent dirty day", async () => {
      const { r, heldBackLogs } = createUtc();
      const today = new Date(NOW).toISOString().slice(0, 10);
      services.db.db
        .insert(rollupDirty)
        .values({ day: today, firstMarkedMs: NOW, lastMarkedMs: NOW })
        .run();
      insertTrack(services.db.db, { startMs: NOW - 400 * DAY });
      expect((await r.pruneAnalytics()).tracks).toBe(1);
      expect(heldBackLogs()).toEqual([]);
    });
  });

  it("start() schedules the pass and stop() cancels it", async () => {
    const r = create();
    await r.start();
    expect(services.scheduler.names).toContain("retention");
    await r.stop();
    expect(services.scheduler.names).not.toContain("retention");
    expect(r.status().state).toBe("stopped");
  });
});

import { existsSync, mkdirSync, rmSync } from "node:fs";
import type { ServerEvent } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VOLUME_MISSING } from "../../src/recorder/index.js";
import {
  createRetention,
  type RetentionOptions,
  type RetentionService,
} from "../../src/retention/index.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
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

  it("start() schedules the pass and stop() cancels it", async () => {
    const r = create();
    await r.start();
    expect(services.scheduler.names).toContain("retention");
    await r.stop();
    expect(services.scheduler.names).not.toContain("retention");
    expect(r.status().state).toBe("stopped");
  });
});

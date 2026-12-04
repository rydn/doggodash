import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  anyPolicy,
  eventAwarePolicy,
  type ProtectionSettings,
} from "../../src/analytics/retention-policy.js";
import { createRetention, retainUntilPolicy, type SegmentRef } from "../../src/retention/index.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import {
  addSegment,
  DAY,
  fakeNotify,
  fakeRecorder,
  insertCamera,
  MIN,
  roomyVolume,
  segmentIds,
} from "../retention/helpers.js";
import { insertTrack } from "./tracks-fixture.js";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const PAD = 10_000;

describe("eventAwarePolicy", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let settings: ProtectionSettings;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-policy-"));
    services = testServices(dir);
    insertCamera(services.db.db, "fake-1");
    insertCamera(services.db.db, "fake-2");
    settings = { protectedClasses: ["dog"], eventRetentionDays: 90 };
  });
  afterEach(async () => {
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  const policy = () => eventAwarePolicy(services.db, () => settings);
  const seg = (startMs: number, cameraId = "fake-1"): SegmentRef => ({
    id: 1,
    cameraId,
    path: "x.mp4",
    startMs,
    endMs: startMs + MIN,
    bytes: 1,
    retainUntilMs: null,
  });
  const T = NOW - 20 * DAY;

  it("protects segments overlapping a dog track, padded by 10 s on both sides", () => {
    insertTrack(services.db.db, { startMs: T, endMs: T + 30_000 });
    const p = policy();
    expect(p.isProtected(seg(T - MIN / 2), NOW)).toBe(true); // overlaps the start
    expect(p.isProtected(seg(T + 20_000), NOW)).toBe(true); // overlaps the end
    // Segment ends exactly PAD before the track: still inside the padding.
    expect(p.isProtected(seg(T - PAD - MIN), NOW)).toBe(true);
    expect(p.isProtected(seg(T - PAD - MIN - 1), NOW)).toBe(false);
    // Segment starts exactly PAD after the end.
    expect(p.isProtected(seg(T + 30_000 + PAD), NOW)).toBe(true);
    expect(p.isProtected(seg(T + 30_000 + PAD + 1), NOW)).toBe(false);
    // Another camera's footage is not protected by it.
    expect(p.isProtected(seg(T, "fake-2"), NOW)).toBe(false);
  });

  it("only protected classes count, and a class change applies retroactively", () => {
    insertTrack(services.db.db, { class: "cat", startMs: T });
    insertTrack(services.db.db, { class: "person", startMs: T + 5 * MIN });
    const p = policy();
    expect(p.isProtected(seg(T), NOW)).toBe(false);
    expect(p.isProtected(seg(T + 5 * MIN), NOW)).toBe(false);
    settings = { ...settings, protectedClasses: ["dog", "person"] };
    expect(p.isProtected(seg(T), NOW)).toBe(false);
    expect(p.isProtected(seg(T + 5 * MIN), NOW)).toBe(true);
    settings = { ...settings, protectedClasses: [] };
    expect(p.isProtected(seg(T + 5 * MIN), NOW)).toBe(false);
  });

  it("keeps footage eventRetentionDays after the track ended; shorter days apply at once", () => {
    const old = NOW - 89 * DAY;
    insertTrack(services.db.db, { startMs: old, endMs: old + 30_000 });
    const p = policy();
    expect(p.isProtected(seg(old), NOW)).toBe(true);
    expect(p.isProtected(seg(old), NOW + 2 * DAY)).toBe(false);
    settings = { ...settings, eventRetentionDays: 30 };
    expect(p.isProtected(seg(old), NOW)).toBe(false);
  });

  it("an open track counts as ending at its last sighting, not now", () => {
    insertTrack(services.db.db, { startMs: T, endMs: null, lastSeenMs: T + 1000 });
    const p = policy();
    expect(p.isProtected(seg(T), T + 5 * MIN)).toBe(true);
    // An orphaned open track must not protect the footage that came after it.
    expect(p.isProtected(seg(T + 3 * MIN), T + 5 * MIN)).toBe(false);
    expect(p.isProtected(seg(T - 5 * MIN), T + 5 * MIN)).toBe(false);
  });

  it("anyPolicy combines retain_until_ms with the event policy", () => {
    insertTrack(services.db.db, { startMs: T });
    const p = anyPolicy(retainUntilPolicy, policy());
    expect(p.isProtected(seg(T), NOW)).toBe(true);
    expect(p.isProtected({ ...seg(T + DAY), retainUntilMs: NOW + 1 }, NOW)).toBe(true);
    expect(p.isProtected(seg(T + DAY), NOW)).toBe(false);
  });

  it("the retention service keeps dog footage past retention_days by default", async () => {
    const recDir = services.config.recordings.dir;
    mkdirSync(recDir, { recursive: true });
    const old = NOW - 30 * DAY; // retentionDays defaults to 14
    const kept = addSegment(services.db.db, recDir, { startMs: old });
    addSegment(services.db.db, recDir, { startMs: old + 10 * MIN }); // cat only
    addSegment(services.db.db, recDir, { startMs: old + 20 * MIN }); // nothing
    insertTrack(services.db.db, { startMs: old + 20_000 });
    insertTrack(services.db.db, { class: "cat", startMs: old + 10 * MIN + 5000 });
    const retention = createRetention(
      {
        ...services,
        clock: { now: () => NOW },
        recorder: fakeRecorder(),
        notify: fakeNotify(),
      },
      { statfs: roomyVolume },
    );
    const run = await retention.runOnce();
    expect(run.deletedSegments).toBe(2);
    expect(segmentIds(services.db.db)).toEqual([kept.id]);
    // A shorter event retention applies retroactively on the next pass.
    services.settings.patch({ analytics: { eventRetentionDays: 7 } });
    await retention.runOnce();
    expect(segmentIds(services.db.db)).toEqual([]);
    await retention.stop();
  });
});

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { audioLabelSpans, barkEpisodes } from "@doggodash/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BarkProtectionSettings,
  barkPolicy,
  labelSpanPolicy,
} from "../../src/audio/retention-policy.js";
import { createRetention, type SegmentRef } from "../../src/retention/index.js";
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

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const PAD = 10_000;

describe("audio retention policies", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-audio-policy-"));
    services = testServices(dir);
    insertCamera(services.db.db, "fake-1");
    insertCamera(services.db.db, "fake-2");
  });
  afterEach(async () => {
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  const seg = (startMs: number, cameraId = "fake-1"): SegmentRef => ({
    id: 1,
    cameraId,
    path: "x.mp4",
    startMs,
    endMs: startMs + MIN,
    bytes: 1,
    retainUntilMs: null,
  });

  function span(startMs: number, endMs: number, cameraId = "fake-1") {
    return services.db.db
      .insert(audioLabelSpans)
      .values({ cameraId, startMs, endMs, createdMs: NOW, updatedMs: NOW })
      .returning({ id: audioLabelSpans.id })
      .get();
  }

  function episode(
    startMs: number,
    endMs: number | null,
    overrides: { cameraId?: string; review?: "rejected" | "confirmed" } = {},
  ) {
    services.db.db
      .insert(barkEpisodes)
      .values({
        uuid: randomUUID(),
        cameraId: overrides.cameraId ?? "fake-1",
        bootId: "boot",
        startMs,
        endMs,
        endReason: endMs === null ? null : "quiet",
        kind: "bark",
        tagger: "tone",
        review: overrides.review ?? "unreviewed",
        createdMs: NOW,
      })
      .run();
  }

  it("labelSpanPolicy keeps segments overlapping a span of the camera, at any age", () => {
    const T = NOW - 400 * DAY;
    span(T, T + 3_600_000);
    const p = labelSpanPolicy(services.db);
    expect(p.isProtected(seg(T - MIN / 2), NOW)).toBe(true);
    expect(p.isProtected(seg(T + 3_600_000 - 1), NOW)).toBe(true);
    expect(p.isProtected(seg(T - MIN), NOW)).toBe(false); // ends where the span starts
    expect(p.isProtected(seg(T + 3_600_000), NOW)).toBe(false);
    expect(p.isProtected(seg(T, "fake-2"), NOW)).toBe(false);
  });

  it("barkPolicy protects only while protectBarkFootage is on, padded, for eventRetentionDays", () => {
    let settings: BarkProtectionSettings = {
      eventRetentionDays: 90,
      audio: { protectBarkFootage: false },
    };
    const T = NOW - 20 * DAY;
    episode(T, T + 30_000);
    const p = barkPolicy(services.db, () => settings);
    expect(p.isProtected(seg(T), NOW)).toBe(false);
    settings = { ...settings, audio: { protectBarkFootage: true } };
    expect(p.isProtected(seg(T), NOW)).toBe(true);
    expect(p.isProtected(seg(T - PAD - MIN), NOW)).toBe(true);
    expect(p.isProtected(seg(T - PAD - MIN - 1), NOW)).toBe(false);
    expect(p.isProtected(seg(T + 30_000 + PAD), NOW)).toBe(true);
    expect(p.isProtected(seg(T + 30_000 + PAD + 1), NOW)).toBe(false);
    expect(p.isProtected(seg(T, "fake-2"), NOW)).toBe(false);
    // Older than eventRetentionDays: released.
    expect(p.isProtected(seg(T), T + 91 * DAY)).toBe(false);
    // An open episode counts as ending at its start; a rejected one protects nothing.
    const U = NOW - 10 * DAY;
    episode(U, null);
    expect(p.isProtected(seg(U + 2 * MIN), NOW)).toBe(false);
    expect(p.isProtected(seg(U - MIN / 2), NOW)).toBe(true);
    const V = NOW - 5 * DAY;
    episode(V, V + 5000, { review: "rejected" });
    expect(p.isProtected(seg(V), NOW)).toBe(false);
  });

  it("the retention service keeps spans and (when asked) bark footage past retention_days", async () => {
    const recDir = services.config.recordings.dir;
    mkdirSync(recDir, { recursive: true });
    const old = NOW - 30 * DAY; // retentionDays defaults to 14
    const spanned = addSegment(services.db.db, recDir, { startMs: old });
    const barked = addSegment(services.db.db, recDir, { startMs: old + 10 * MIN });
    addSegment(services.db.db, recDir, { startMs: old + 20 * MIN }); // nothing
    span(old, old + MIN);
    episode(old + 10 * MIN + 5000, old + 10 * MIN + 9000);
    const retention = createRetention(
      {
        ...services,
        clock: { now: () => NOW },
        recorder: fakeRecorder(),
        notify: fakeNotify(),
      },
      { statfs: roomyVolume },
    );
    // A partial audio patch merges into the stored audio settings.
    services.settings.patch({ analytics: { audio: { protectBarkFootage: true } } });
    expect(services.settings.get().analytics.audio).toMatchObject({
      enabled: true,
      protectBarkFootage: true,
      thresholds: { bark: 0.35 },
    });
    await retention.runOnce();
    expect(segmentIds(services.db.db)).toEqual([spanned.id, barked.id]);
    services.settings.patch({ analytics: { audio: { protectBarkFootage: false } } });
    await retention.runOnce();
    expect(segmentIds(services.db.db)).toEqual([spanned.id]);
    await retention.stop();
  });
});

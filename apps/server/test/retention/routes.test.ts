import { mkdirSync } from "node:fs";
import { auditLog } from "@doggodash/db";
import {
  retentionResponseSchema,
  storageDailySchema,
  storageSchema,
  storageTiersSchema,
} from "@doggodash/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { buildHttpServer } from "../../src/http/server.js";
import { createRetention } from "../../src/retention/index.js";
import type { Core, Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { addSegment, DAY, fakeNotify, fakeRecorder, insertCamera, MIN } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const TODAY = Date.UTC(2026, 11, 4);
const GB = 1e9;
const TB = 1e12;

/** Auth stand-in (cookie dd_session=good) and retention over a fake 4 TB volume. */
function areas(core: Core) {
  return {
    auth: {
      ...createAuth(core),
      async authenticate(request: { headers: { cookie?: string | undefined } }) {
        return request.headers.cookie?.includes("dd_session=good")
          ? { id: 1, username: "admin" }
          : null;
      },
    },
    retention: createRetention(
      { ...core, recorder: fakeRecorder(), notify: fakeNotify() },
      { statfs: async () => ({ totalBytes: 4 * TB, freeBytes: 2 * TB }) },
    ),
  };
}

describe("storage routes", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    ({ dir, cleanup } = tempDir("dd-storage-"));
    services = testServices(dir, { areas });
    mkdirSync(services.config.recordings.dir, { recursive: true });
    insertCamera(services.db.db, "fake-1");
    insertCamera(services.db.db, "fake-2");
    const seg = (cameraId: string, startMs: number, bytes: number) =>
      addSegment(services.db.db, services.config.recordings.dir, {
        cameraId,
        startMs,
        bytes,
        file: false,
      });
    for (let d = 1; d <= 7; d++) {
      seg("fake-1", TODAY - d * DAY, 20 * GB);
      seg("fake-2", TODAY - d * DAY + MIN, 10 * GB);
    }
    seg("fake-1", TODAY + MIN, 5 * GB);
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
    vi.useRealTimers();
  });

  const get = (url: string) =>
    app.inject({ method: "GET", url, headers: { cookie: "dd_session=good" } });

  it("needs a session", async () => {
    for (const url of [
      "/api/storage",
      "/api/storage/daily",
      "/api/storage/retention",
      "/api/storage/tiers",
    ]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    }
  });

  it("GET /api/storage reports volume, threshold, per-camera rates and the projection", async () => {
    const before = await get("/api/storage");
    expect(before.statusCode).toBe(200);
    expect(before.json().lastRetentionRun).toBeNull();

    await services.retention.runOnce();
    const res = await get("/api/storage");
    const body = storageSchema.parse(res.json());
    // Defaults: 14 days, 100 GiB or 10 % (400 GB of 4 TB) -> 400 GB.
    expect(body).toEqual({
      volume: {
        path: services.config.recordings.dir,
        mounted: true,
        totalBytes: 4 * TB,
        freeBytes: 2 * TB,
      },
      thresholdBytes: 400 * GB,
      retentionDays: 14,
      cameras: [
        { cameraId: "fake-1", bytes: 145 * GB, oldestMs: TODAY - 7 * DAY, gbPerDay7d: 20 },
        { cameraId: "fake-2", bytes: 70 * GB, oldestMs: TODAY - 7 * DAY + MIN, gbPerDay7d: 10 },
      ],
      // (215 GB used + 2000 GB free - 400 GB threshold) / 30 GB a day.
      projectedDaysLeft: 60.5,
      lastRetentionRun: { atMs: NOW, deletedSegments: 0, freedBytes: 0 },
      // Nothing summarised yet (phase 6): every closed segment waits.
      summariserBacklog: 15,
    });
    await services.retention.summarise();
    expect(storageSchema.parse((await get("/api/storage")).json()).summariserBacklog).toBe(0);
  });

  it("GET /api/storage/daily returns bytes per day and camera for the last N days", async () => {
    const res = await get("/api/storage/daily?days=2");
    expect(res.statusCode).toBe(200);
    expect(storageDailySchema.parse(res.json())).toEqual([
      { day: "2026-12-03", cameraId: "fake-1", bytes: 20 * GB },
      { day: "2026-12-03", cameraId: "fake-2", bytes: 10 * GB },
      { day: "2026-12-04", cameraId: "fake-1", bytes: 5 * GB },
    ]);
    const all = storageDailySchema.parse((await get("/api/storage/daily")).json());
    expect(all).toHaveLength(15);
    expect((await get("/api/storage/daily?days=0")).statusCode).toBe(400);
  });

  const patch = (body: unknown, cookie = "dd_session=good") =>
    app.inject({
      method: "PATCH",
      url: "/api/storage/retention",
      headers: { cookie, "x-doggodash": "1", "content-type": "application/json" },
      payload: JSON.stringify(body),
    });

  it("GET /api/storage/retention follows retentionDays until something is saved", async () => {
    const body = retentionResponseSchema.parse((await get("/api/storage/retention")).json());
    expect(body).toEqual({
      settings: {
        default: { continuousDays: 14, mode: "all", modeDays: 14 },
        cameras: {},
        activeClasses: ["person", "dog", "cat"],
      },
      custom: false,
      retentionDays: 14,
      eventRetentionDays: 90,
      protectBarkFootage: false,
    });
  });

  it("PATCH /api/storage/retention stores the merged settings and audits them", async () => {
    expect((await patch({ cameras: {} }, "")).statusCode).toBe(401);
    const res = await patch({
      default: { continuousDays: 3, mode: "active_objects", modeDays: 30 },
      cameras: { "fake-2": { continuousDays: 7, mode: "motion", modeDays: 14 } },
    });
    expect(res.statusCode).toBe(200);
    const body = retentionResponseSchema.parse(res.json());
    expect(body.custom).toBe(true);
    expect(body.settings.default).toEqual({
      continuousDays: 3,
      mode: "active_objects",
      modeDays: 30,
    });
    expect(services.settings.get().retention).toEqual(body.settings);
    // A camera override is removed with null; the rest stays.
    const removed = retentionResponseSchema.parse(
      (await patch({ cameras: { "fake-2": null } })).json(),
    );
    expect(removed.settings.cameras).toEqual({});
    expect(removed.settings.default.mode).toBe("active_objects");
    const audits = services.db.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "retention.update"))
      .all();
    expect(audits).toHaveLength(2);
    expect(JSON.parse(audits[0]?.detail ?? "{}").before).toBeNull();
  });

  it("PATCH /api/storage/retention refuses invalid profiles and days above the dog days", async () => {
    // modeDays below continuousDays (schema refine).
    expect(
      (await patch({ default: { continuousDays: 10, mode: "motion", modeDays: 5 } })).statusCode,
    ).toBe(400);
    // modeDays above eventRetentionDays (90).
    const res = await patch({
      cameras: { "fake-1": { continuousDays: 10, mode: "motion", modeDays: 120 } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain("modeDays");
    expect((await patch({})).statusCode).toBe(400);
    expect(services.settings.get().retention).toBeNull();
  });

  it("GET /api/storage/tiers reports bytes per tier and age, unsummarised as motion", async () => {
    const res = await get("/api/storage/tiers");
    expect(res.statusCode).toBe(200);
    const body = storageTiersSchema.parse(res.json());
    expect(body.cameras.map((c) => c.cameraId)).toEqual(["fake-1", "fake-2"]);
    const cam1 = body.cameras[0];
    // No summaries yet: everything is "motion" (unknown) and unsummarised.
    expect(cam1?.tiers.find((t) => t.tier === "motion")).toEqual({
      tier: "motion",
      bytes: 145 * GB,
      segments: 8,
    });
    expect(cam1?.unsummarised).toEqual({ bytes: 145 * GB, segments: 8 });
    // Age buckets: [0,1) holds today's 5 GB and the 1-day-old segment's end is 23 h 59 ago.
    expect(cam1?.byAge.map((b) => [b.fromDays, b.toDays])).toEqual([
      [0, 1],
      [1, 7],
      [7, 30],
      [30, 90],
      [90, 365],
      [365, null],
    ]);
    const bytesOf = (b: { tiers: { bytes: number }[] } | undefined) =>
      b?.tiers.reduce((sum, t) => sum + t.bytes, 0);
    expect(bytesOf(cam1?.byAge[0])).toBe(5 * GB);
    expect(bytesOf(cam1?.byAge[1])).toBe(120 * GB);
    expect(bytesOf(cam1?.byAge[2])).toBe(20 * GB);
    expect(cam1?.bytesPerDay7d).toBeGreaterThan(0);
    // Default profile: everything kept 14 days; plenty of space.
    expect(cam1?.projectedDays).toBe(14);
    expect(body.guard).toEqual({ reachedTier: null, atMs: null });

    const one = storageTiersSchema.parse((await get("/api/storage/tiers?cameraId=fake-2")).json());
    expect(one.cameras.map((c) => c.cameraId)).toEqual(["fake-2"]);
    expect(one.cameras[0]?.tiers.reduce((s, t) => s + t.bytes, 0)).toBe(70 * GB);
  });
});

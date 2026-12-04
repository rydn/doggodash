import { mkdirSync } from "node:fs";
import { storageDailySchema, storageSchema } from "@doggodash/shared";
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
    for (const url of ["/api/storage", "/api/storage/daily"]) {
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
    });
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
});

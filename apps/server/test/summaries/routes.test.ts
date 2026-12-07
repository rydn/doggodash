// apiRoutes.summaries over HTTP: recording, window and days answer behind auth, validate their
// ranges and 404 an unknown camera.
import { mkdirSync } from "node:fs";
import {
  recordingActivityDaysSchema,
  recordingActivitySchema,
  windowSummarySchema,
} from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { Core, Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { addSegment, DAY, insertCamera, MIN } from "../retention/helpers.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);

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
  };
}

describe("summary routes", () => {
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    let dir: string;
    ({ dir, cleanup } = tempDir("dd-summaries-routes-"));
    services = testServices(dir, { areas });
    mkdirSync(services.config.recordings.dir, { recursive: true });
    insertCamera(services.db.db, "fake-1");
    for (let i = 0; i < 5; i++) {
      addSegment(services.db.db, services.config.recordings.dir, {
        startMs: NOW - 2 * 60 * MIN + i * MIN,
        file: false,
      });
    }
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
    vi.useRealTimers();
  });

  const get = (url: string, cookie = "dd_session=good") =>
    app.inject({ method: "GET", url, headers: { cookie } });

  it("serves the recording activity of a camera", async () => {
    const from = NOW - 3 * 60 * MIN;
    const res = await get(`/api/summaries/cameras/fake-1/recording?from=${from}&to=${NOW}`);
    expect(res.statusCode).toBe(200);
    const body = recordingActivitySchema.parse(res.json());
    expect(body.step).toBe("5m");
    expect(body.buckets).toHaveLength(1);
    expect(body.buckets[0]?.recordedMs).toBe(5 * MIN);
    expect(body.buckets[0]?.summarised).toBe(false);

    const segs = await get(
      `/api/summaries/cameras/fake-1/recording?from=${from}&to=${NOW}&step=segment`,
    );
    expect(recordingActivitySchema.parse(segs.json()).buckets).toHaveLength(5);
    expect(
      (await get(`/api/summaries/cameras/nope/recording?from=${from}&to=${NOW}`)).statusCode,
    ).toBe(404);
    expect(
      (await get(`/api/summaries/cameras/fake-1/recording?from=${NOW - 3 * DAY}&to=${NOW}`))
        .statusCode,
    ).toBe(400);
    expect(
      (await get(`/api/summaries/cameras/fake-1/recording?from=${from}&to=${NOW}`, "x=1"))
        .statusCode,
    ).toBe(401);
  });

  it("serves the window summary", async () => {
    const from = NOW - 3 * 60 * MIN;
    const res = await get(`/api/summaries/window?from=${from}&to=${NOW}`);
    expect(res.statusCode).toBe(200);
    const body = windowSummarySchema.parse(res.json());
    expect(body.cameraId).toBeNull();
    expect(body.recording.recordedMs).toBe(5 * MIN);
    const one = await get(`/api/summaries/window?from=${from}&to=${NOW}&cameraId=fake-1`);
    expect(windowSummarySchema.parse(one.json()).cameraId).toBe("fake-1");
    expect(
      (await get(`/api/summaries/window?from=${from}&to=${NOW}&cameraId=nope`)).statusCode,
    ).toBe(404);
    expect((await get(`/api/summaries/window?from=${NOW - 2 * DAY}&to=${NOW}`)).statusCode).toBe(
      400,
    );
  });

  it("serves the recording days", async () => {
    const res = await get("/api/summaries/recording-days?days=2");
    expect(res.statusCode).toBe(200);
    const body = recordingActivityDaysSchema.parse(res.json());
    expect(body.days.map((d) => d.cameraId)).toEqual(["fake-1"]);
    expect(body.days[0]?.recordedMs).toBe(5 * MIN);
    expect((await get("/api/summaries/recording-days?days=40")).statusCode).toBe(400);
    expect((await get("/api/summaries/recording-days?cameraId=nope")).statusCode).toBe(404);
  });
});

import { users } from "@doggodash/db";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { buildHttpServer } from "../../src/http/server.js";
import { createPtz, FakePtzAdapter, type PoseChange } from "../../src/ptz/index.js";
import type { Core, Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";

const headers = { "x-doggodash": "1" };
const cookies = { dd_session: "good" };

describe("PTZ service and routes", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;
  let adapters: Map<string, FakePtzAdapter>;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    adapters = new Map();
    services = testServices(dir, {
      areas: (core: Core) => ({
        auth: {
          ...createAuth(core),
          authenticate: async (request: { headers: { cookie?: string | undefined } }) =>
            request.headers.cookie?.includes("dd_session=good")
              ? { id: 1, username: "admin" }
              : null,
        },
        ptz: createPtz({
          ...core,
          adapterFactory: (camera) => {
            const adapter = new FakePtzAdapter({ gotoMs: 100 });
            adapter.offline = camera.id === "fake-2";
            adapters.set(camera.id, adapter);
            return adapter;
          },
          timing: { pollMs: 20, startGraceMs: 100 },
        }),
      }),
    });
    const now = Date.now();
    reconcileCameras(services.db.db, services.cameras, now);
    services.db.db
      .insert(users)
      .values({
        username: "admin",
        passwordHash: "x",
        createdMs: now,
        updatedMs: now,
        passwordChangedMs: now,
      })
      .run();
    await services.ptz.start();
    await services.ptz
      .camera?.("fake-1")
      ?.ensureReady()
      .catch(() => {});
    app = await buildHttpServer(services, { webRoot: null });
  });

  afterEach(async () => {
    await app.close();
    await services.ptz.stop();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  const call = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      cookies,
      headers: payload === undefined ? headers : { ...headers, "content-type": "application/json" },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });

  it("reports availability and status per camera", async () => {
    expect(services.ptz.available("fake-1")).toBe(true);
    expect(services.ptz.available("fake-2")).toBe(false);
    expect(services.ptz.available("nope")).toBe(false);
    expect(services.ptz.status()).toEqual({
      name: "ptz",
      state: "degraded",
      detail: "PTZ unavailable: fake-2",
    });
  });

  it("GET state, move/stop, presets and the pose log", async () => {
    const changes: PoseChange[] = [];
    const off = services.ptz.onPoseChange((c) => changes.push(c));

    const state = await call("GET", "/api/cameras/fake-1/ptz");
    expect(state.statusCode).toBe(200);
    expect(state.json()).toEqual({
      position: { pan: 0, tilt: 0, zoom: 0 },
      moving: false,
      presets: [
        { id: 1, name: "Viewpoint 1", position: { pan: -0.3, tilt: -0.5, zoom: 0 } },
        { id: 2, name: "Viewpoint 2", position: { pan: 0.4, tilt: -0.75, zoom: 0 } },
      ],
    });

    const move = await call("POST", "/api/cameras/fake-1/ptz/move", { pan: 1, tilt: 0 });
    expect(move.statusCode).toBe(204);
    expect(services.ptz.isMoving("fake-1")).toBe(true);
    expect((await call("GET", "/api/cameras/fake-1/ptz")).json().moving).toBe(true);
    expect((await call("POST", "/api/cameras/fake-1/ptz/stop")).statusCode).toBe(204);
    await vi.waitFor(() => expect(services.ptz.isMoving("fake-1")).toBe(false), {
      timeout: 2000,
      interval: 10,
    });
    expect(changes.map((c) => c.moving)).toEqual([true, false]);

    const created = await call("POST", "/api/cameras/fake-1/ptz/presets", { name: " Lawn " });
    expect(created.statusCode).toBe(201);
    const preset = created.json();
    expect(preset).toMatchObject({ id: 3, name: "Lawn" });

    const goto = await call("POST", "/api/cameras/fake-1/ptz/presets/2/goto");
    expect(goto.statusCode).toBe(202);
    await vi.waitFor(() => expect(services.ptz.isMoving("fake-1")).toBe(false), {
      timeout: 2000,
      interval: 10,
    });
    expect(changes.at(-1)).toMatchObject({ moving: false, presetId: 2 });

    expect((await call("DELETE", "/api/cameras/fake-1/ptz/presets/3")).statusCode).toBe(204);
    const gone = await call("DELETE", "/api/cameras/fake-1/ptz/presets/3");
    expect(gone.statusCode).toBe(404);
    expect(gone.json().error.code).toBe("preset_not_found");

    const log = await call("GET", "/api/cameras/fake-1/pose-log?limit=10");
    expect(log.statusCode).toBe(200);
    const entries = log.json() as {
      event: string;
      userId: number | null;
      presetId: number | null;
    }[];
    expect(entries.map((e) => e.event)).toEqual([
      "move_end",
      "goto_preset",
      "move_end",
      "move_start",
      "startup",
    ]);
    expect(entries[0]).toMatchObject({ presetId: 2, userId: 1 });
    expect(entries.at(-1)).toMatchObject({ userId: null, presetId: null });
    const limited = await call("GET", "/api/cameras/fake-1/pose-log?limit=2");
    expect(limited.json()).toHaveLength(2);
    off();
  });

  it("answers 404 for unknown cameras, 503 when PTZ is unavailable, 400 for bad input", async () => {
    const unknown = await call("POST", "/api/cameras/nope/ptz/stop");
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe("camera_not_found");

    const down = await call("POST", "/api/cameras/fake-2/ptz/move", { pan: 1, tilt: 0 });
    expect(down.statusCode).toBe(503);
    expect(down.json().error.code).toBe("ptz_unavailable");
    const downState = await call("GET", "/api/cameras/fake-2/ptz");
    expect(downState.json()).toEqual({ position: null, moving: false, presets: [] });

    const bad = await call("POST", "/api/cameras/fake-1/ptz/move", { pan: 2, tilt: 0 });
    expect(bad.statusCode).toBe(400);
  });

  it("answers 502 when the camera rejects a command", async () => {
    const adapter = adapters.get("fake-1");
    if (!adapter) throw new Error("no adapter");
    adapter.failNext = "gotoPreset";
    const res = await call("POST", "/api/cameras/fake-1/ptz/presets/1/goto");
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("camera_error");
  });

  it("stop() closes the adapters and the component reports stopped", async () => {
    await services.ptz.stop();
    expect(adapters.get("fake-1")?.connected).toBe(false);
    expect(services.ptz.status().state).toBe("stopped");
    expect(services.ptz.isMoving("fake-1")).toBe(false);
  });
});

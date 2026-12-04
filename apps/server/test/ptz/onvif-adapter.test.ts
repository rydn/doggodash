// OnvifPtzAdapter against the fake ONVIF server of @doggodash/fake-camera (never a real camera).
import { createServer, type Server } from "node:net";
import { cameraPoseLog, type DbHandle } from "@doggodash/db";
import {
  fakeCameras,
  type OnvifServer,
  PtzSimulator,
  startOnvifServer,
} from "@doggodash/fake-camera";
import { parseCameraConfig } from "@doggodash/shared";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { EventBus } from "../../src/http/events.js";
import { CameraPtz, DEFAULT_PTZ_TIMING, OnvifPtzAdapter } from "../../src/ptz/index.js";
import { memoryDb, silentLogger, TEST_CAMERAS_YAML } from "../helpers.js";

const [camera] = fakeCameras();
if (!camera) throw new Error("no fake camera defined");

const VIEWPOINT_1 = { pan: -0.329365, tilt: -0.53125, zoom: 0 };
const VIEWPOINT_2 = { pan: 0.448413, tilt: -0.75, zoom: 0 };

describe("OnvifPtzAdapter with the fake ONVIF server", () => {
  let clock: number;
  let offline: boolean;
  let server: OnvifServer;
  let adapter: OnvifPtzAdapter;

  beforeEach(async () => {
    clock = 1_800_000_000_000;
    offline = false;
    server = await startOnvifServer({
      camera,
      rtspPort: 18554,
      ptz: new PtzSimulator({ now: () => clock }),
      port: 0,
      now: () => clock,
      isOffline: () => offline,
    });
    adapter = new OnvifPtzAdapter({
      host: "127.0.0.1",
      port: server.port,
      username: "dev",
      password: "dev",
      timeoutMs: 2000,
    });
  });

  afterEach(async () => {
    await adapter.close();
    await server.close();
  });

  it("connects lazily on the PTZ profile and reads position and presets", async () => {
    expect(await adapter.getPosition()).toEqual(VIEWPOINT_1);
    const presets = await adapter.getPresets();
    expect(presets.map((p) => [p.token, p.name])).toEqual([
      ["1", "Viewpoint 1"],
      ["2", "Viewpoint 2"],
      ["3", "Viewpoint 3"],
    ]);
    expect(presets[1]?.position).toEqual(VIEWPOINT_2);
    expect(server.calls.filter((c) => c === "GetSystemDateAndTime")).toHaveLength(1);
    expect(server.calls).toContain("GetStatus");
  });

  it("moves, stops and goes to presets (MoveStatus is never used)", async () => {
    await adapter.connect();
    await adapter.continuousMove({ pan: 0.5, tilt: 0 });
    clock += 1000;
    const moved = await adapter.getPosition();
    expect(moved.pan).toBeCloseTo(VIEWPOINT_1.pan + 0.1, 5);
    await adapter.stop();
    clock += 1000;
    expect((await adapter.getPosition()).pan).toBeCloseTo(moved.pan, 6);

    await adapter.gotoPreset("2");
    clock += 2000;
    expect(await adapter.getPosition()).toEqual(VIEWPOINT_2);
    expect(server.calls).toEqual(expect.arrayContaining(["ContinuousMove", "Stop", "GotoPreset"]));
  });

  it("saves and removes presets; a SOAP fault keeps the connection", async () => {
    const token = await adapter.setPreset("Lawn & gate");
    expect(token).toBe("4");
    expect((await adapter.getPresets()).map((p) => p.name)).toContain("Lawn & gate");
    await adapter.removePreset(token);
    expect(await adapter.getPresets()).toHaveLength(3);
    await expect(adapter.gotoPreset("99")).rejects.toThrow(/No such preset/);
    await adapter.getPosition();
    expect(server.calls.filter((c) => c === "GetSystemDateAndTime")).toHaveLength(1);
  });

  it("reconnects after the camera drops off the network", async () => {
    await adapter.getPosition();
    offline = true;
    await expect(adapter.getPosition()).rejects.toThrow();
    offline = false;
    expect(await adapter.getPosition()).toEqual(VIEWPOINT_1);
    expect(server.calls.filter((c) => c === "GetSystemDateAndTime")).toHaveLength(2);
  });

  it("fails fast when nothing listens, and times out on a silent camera", async () => {
    const closedPort = server.port;
    await server.close();
    const refused = new OnvifPtzAdapter({
      host: "127.0.0.1",
      port: closedPort,
      username: "dev",
      password: "dev",
      timeoutMs: 1000,
    });
    await expect(refused.getPosition()).rejects.toThrow();
    await refused.close();

    const sockets = new Set<import("node:net").Socket>();
    const silent: Server = createServer((s) => sockets.add(s)); // accepts, never answers
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const address = silent.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const slow = new OnvifPtzAdapter({
      host: "127.0.0.1",
      port,
      username: "dev",
      password: "dev",
      timeoutMs: 300,
    });
    const started = Date.now();
    await expect(slow.getPosition()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
    await slow.close();
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => silent.close(resolve));
    // Recreate so afterEach can close something.
    server = await startOnvifServer({
      camera,
      rtspPort: 18554,
      ptz: new PtzSimulator({ now: () => clock }),
      port: 0,
    });
  });
});

describe("CameraPtz over ONVIF (fake camera round trip)", () => {
  let server: OnvifServer;
  let db: DbHandle;
  let ptz: CameraPtz;

  beforeEach(async () => {
    server = await startOnvifServer({
      camera,
      rtspPort: 18554,
      ptz: new PtzSimulator({ gotoMs: 400 }),
      port: 0,
    });
    db = memoryDb();
    reconcileCameras(db.db, parseCameraConfig(TEST_CAMERAS_YAML), Date.now());
    ptz = new CameraPtz({
      cameraId: "fake-1",
      adapter: new OnvifPtzAdapter({
        host: "127.0.0.1",
        port: server.port,
        username: "dev",
        password: "dev",
        timeoutMs: 2000,
      }),
      db,
      events: new EventBus(),
      log: silentLogger(),
      clock: { now: () => Date.now() },
      timing: { ...DEFAULT_PTZ_TIMING, pollMs: 40, startGraceMs: 300 },
      onPoseChange: () => {},
    });
  });

  afterEach(async () => {
    await ptz.close();
    await server.close();
    db.sqlite.close();
  });

  it("goes to a preset, detects the end of the move and logs it on the preset", async () => {
    await ptz.ensureReady();
    expect(ptz.presets()).toHaveLength(3);
    const target = ptz.presets().find((p) => p.name === "Viewpoint 2");
    if (!target) throw new Error("Viewpoint 2 missing");
    await ptz.gotoPreset(target.id, null);
    expect(ptz.moving).toBe(true);
    await vi.waitFor(() => expect(ptz.moving).toBe(false), { timeout: 3000, interval: 20 });
    expect(ptz.position).toEqual(VIEWPOINT_2);
    const rows = db.db.select().from(cameraPoseLog).orderBy(asc(cameraPoseLog.id)).all();
    expect(rows.map((r) => [r.event, r.presetId])).toEqual([
      ["startup", ptz.presets().find((p) => p.name === "Viewpoint 1")?.id],
      ["goto_preset", target.id],
      ["move_end", target.id],
    ]);
  });
});

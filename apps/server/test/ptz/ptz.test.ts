import { cameraPoseLog, cameraPresets, type DbHandle, users } from "@doggodash/db";
import { parseCameraConfig, type ServerEvent } from "@doggodash/shared";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { EventBus } from "../../src/http/events.js";
import {
  CameraPtz,
  DEFAULT_PTZ_TIMING,
  FakePtzAdapter,
  type PoseChange,
  PtzError,
} from "../../src/ptz/index.js";
import { memoryDb, silentLogger, TEST_CAMERAS_YAML } from "../helpers.js";

const T0 = 1_800_000_000_000;
const clock = { now: () => Date.now() };

function poseRows(db: DbHandle) {
  return db.db
    .select()
    .from(cameraPoseLog)
    .orderBy(asc(cameraPoseLog.id))
    .all()
    .map((r) => ({ event: r.event, source: r.source, presetId: r.presetId, userId: r.userId }));
}

describe("CameraPtz", () => {
  let db: DbHandle;
  let adapter: FakePtzAdapter;
  let events: ServerEvent[];
  let changes: PoseChange[];
  let ptz: CameraPtz;
  let userId: number;

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
    db = memoryDb();
    reconcileCameras(db.db, parseCameraConfig(TEST_CAMERAS_YAML), T0);
    userId = db.db
      .insert(users)
      .values({
        username: "admin",
        passwordHash: "x",
        createdMs: T0,
        updatedMs: T0,
        passwordChangedMs: T0,
      })
      .returning({ id: users.id })
      .get().id;
    adapter = new FakePtzAdapter({ now: () => Date.now() });
    const bus = new EventBus();
    events = [];
    bus.subscribe((e) => events.push(e));
    changes = [];
    ptz = new CameraPtz({
      cameraId: "fake-1",
      adapter,
      db,
      events: bus,
      log: silentLogger(),
      clock,
      timing: DEFAULT_PTZ_TIMING,
      onPoseChange: (c) => changes.push(c),
    });
  });

  afterEach(async () => {
    await ptz.close();
    vi.useRealTimers();
    db.sqlite.close();
  });

  const presetIdOf = (token: string) =>
    db.db
      .select()
      .from(cameraPresets)
      .all()
      .find((r) => r.onvifToken === token && r.deletedMs === null)?.id;

  it("connects, mirrors the presets and logs a startup pose", async () => {
    await ptz.ensureReady();
    expect(ptz.ready).toBe(true);
    expect(ptz.position).toEqual({ pan: 0, tilt: 0, zoom: 0 });
    expect(ptz.presets().map((p) => p.name)).toEqual(["Viewpoint 1", "Viewpoint 2"]);
    expect(ptz.presets()[0]?.position).toEqual({ pan: -0.3, tilt: -0.5, zoom: 0 });
    expect(poseRows(db)).toEqual([
      { event: "startup", source: "system", presetId: null, userId: null },
    ]);
    // A second ensureReady does not log again.
    await ptz.ensureReady();
    expect(poseRows(db)).toHaveLength(1);
  });

  it("reports unavailable while the camera is unreachable and recovers later", async () => {
    adapter.offline = true;
    await expect(ptz.ensureReady()).rejects.toMatchObject({ code: "unavailable" });
    await expect(ptz.move({ pan: 1, tilt: 0 }, userId)).rejects.toBeInstanceOf(PtzError);
    expect(ptz.ready).toBe(false);
    adapter.offline = false;
    await ptz.backgroundPoll();
    expect(ptz.ready).toBe(true);
  });

  it("detects the end of a joystick move by polling the position", async () => {
    await ptz.ensureReady();
    await ptz.move({ pan: 1, tilt: 0 }, userId);
    expect(ptz.moving).toBe(true);
    expect(events).toEqual([{ type: "ptz.moving", cameraId: "fake-1" }]);
    expect(changes.at(-1)?.moving).toBe(true);

    // Held for 2 s with repeats every 300 ms: still moving, one ContinuousMove only.
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(300);
      await ptz.move({ pan: 1, tilt: 0 }, userId);
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(ptz.moving).toBe(true);
    expect(adapter.calls.filter((c) => c === "continuousMove")).toHaveLength(1);

    await ptz.stop();
    // Three unchanged polls (750 ms) after the stop end the move.
    await vi.advanceTimersByTimeAsync(500);
    expect(ptz.moving).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(ptz.moving).toBe(false);
    const stopped = events.at(-1);
    expect(stopped?.type).toBe("ptz.stopped");
    expect(stopped?.type === "ptz.stopped" && stopped.position?.pan).toBeCloseTo(0.4, 1);
    expect(changes.at(-1)).toMatchObject({ cameraId: "fake-1", moving: false, presetId: null });
    expect(poseRows(db).map((r) => [r.event, r.source, r.userId])).toEqual([
      ["startup", "system", null],
      ["move_start", "user", userId],
      ["move_end", "user", userId],
    ]);
  });

  it("sends a new ContinuousMove only when the vector changes", async () => {
    await ptz.ensureReady();
    await ptz.move({ pan: 1, tilt: 0 }, userId);
    await ptz.move({ pan: 1, tilt: 0 }, userId);
    await ptz.move({ pan: 0.5, tilt: -0.5 }, userId);
    expect(adapter.calls.filter((c) => c === "continuousMove")).toHaveLength(2);
    // A zero vector is a stop.
    await ptz.move({ pan: 0, tilt: 0 }, userId);
    expect(adapter.calls.at(-1)).toBe("stop");
  });

  it("deadman: stops 1200 ms after the last move repeat", async () => {
    await ptz.ensureReady();
    await ptz.move({ pan: -1, tilt: 0 }, userId);
    await vi.advanceTimersByTimeAsync(300);
    await ptz.move({ pan: -1, tilt: 0 }, userId);
    await vi.advanceTimersByTimeAsync(1199);
    expect(adapter.calls).not.toContain("stop");
    await vi.advanceTimersByTimeAsync(1);
    expect(adapter.calls.filter((c) => c === "stop")).toHaveLength(1);
    const panAtStop = (await adapter.getPosition()).pan;
    expect(panAtStop).toBeCloseTo(-0.2 * 1.5, 3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ptz.moving).toBe(false);
    expect((await adapter.getPosition()).pan).toBe(panAtStop);
  });

  it("goto preset: logs goto_preset and move_end on the preset", async () => {
    await ptz.ensureReady();
    const target = presetIdOf("2");
    if (target === undefined) throw new Error("preset 2 not mirrored");
    await ptz.gotoPreset(target, userId);
    expect(ptz.moving).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ptz.moving).toBe(true); // halfway through the 2 s animation
    await vi.advanceTimersByTimeAsync(2000);
    expect(ptz.moving).toBe(false);
    expect(ptz.position).toEqual({ pan: 0.4, tilt: -0.75, zoom: 0 });
    expect(events.at(-1)).toEqual({
      type: "ptz.stopped",
      cameraId: "fake-1",
      position: { pan: 0.4, tilt: -0.75, zoom: 0 },
      presetId: target,
    });
    expect(poseRows(db).slice(1)).toEqual([
      { event: "goto_preset", source: "user", presetId: target, userId },
      { event: "move_end", source: "user", presetId: target, userId },
    ]);
    await expect(ptz.gotoPreset(9999, userId)).rejects.toMatchObject({
      code: "preset_not_found",
    });
  });

  it("a goto to where the head already is ends after the start grace", async () => {
    adapter = new FakePtzAdapter({
      now: () => Date.now(),
      initial: { pan: -0.3, tilt: -0.5, zoom: 0 },
    });
    ptz = new CameraPtz({
      cameraId: "fake-1",
      adapter,
      db,
      events: new EventBus(),
      log: silentLogger(),
      clock,
      timing: DEFAULT_PTZ_TIMING,
      onPoseChange: () => {},
    });
    await ptz.ensureReady();
    const here = presetIdOf("1");
    if (here === undefined) throw new Error("preset 1 not mirrored");
    await ptz.gotoPreset(here, userId);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ptz.moving).toBe(true);
    await vi.advanceTimersByTimeAsync(1100);
    expect(ptz.moving).toBe(false);
    expect(poseRows(db).at(-1)).toMatchObject({ event: "move_end", presetId: here });
  });

  it("a held joystick never times out; the deadman ends it when the client goes away", async () => {
    await ptz.ensureReady();
    await ptz.move({ pan: 0.5, tilt: 0 }, userId);
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      await ptz.move({ pan: 0.5, tilt: 0 }, userId);
    }
    expect(ptz.moving).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ptz.moving).toBe(false);
  });

  it("a position that never settles ends the move after 30 s", async () => {
    class Jittery extends FakePtzAdapter {
      n = 0;
      override async getPosition() {
        const p = await super.getPosition();
        return { ...p, pan: p.pan + (this.n++ % 2) * 0.01 };
      }
    }
    adapter = new Jittery({ now: () => Date.now() });
    ptz = new CameraPtz({
      cameraId: "fake-1",
      adapter,
      db,
      events: new EventBus(),
      log: silentLogger(),
      clock,
      timing: DEFAULT_PTZ_TIMING,
      onPoseChange: () => {},
    });
    await ptz.ensureReady();
    const target = presetIdOf("1");
    if (target === undefined) throw new Error("preset 1 not mirrored");
    await ptz.gotoPreset(target, userId);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(ptz.moving).toBe(true);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(ptz.moving).toBe(false);
  });

  it("saves and deletes presets (camera first, then the mirror; soft delete)", async () => {
    await ptz.ensureReady();
    await ptz.move({ pan: 1, tilt: 0 }, userId);
    await vi.advanceTimersByTimeAsync(1000);
    await ptz.stop();
    await vi.advanceTimersByTimeAsync(1000);
    const saved = await ptz.savePreset("Lawn");
    expect(saved.name).toBe("Lawn");
    expect(saved.position?.pan).toBeCloseTo(0.2, 2);
    expect(adapter.presets.map((p) => p.name)).toContain("Lawn");
    expect(ptz.presets().map((p) => p.name)).toEqual(["Viewpoint 1", "Viewpoint 2", "Lawn"]);

    await ptz.deletePreset(saved.id);
    expect(adapter.presets.map((p) => p.name)).not.toContain("Lawn");
    expect(ptz.presets().map((p) => p.id)).not.toContain(saved.id);
    const row = db.db
      .select()
      .from(cameraPresets)
      .all()
      .find((r) => r.id === saved.id);
    expect(row?.deletedMs).toBe(Date.now());
    await expect(ptz.deletePreset(saved.id)).rejects.toMatchObject({ code: "preset_not_found" });
  });

  it("sync follows changes made on the camera (rename, new, removed)", async () => {
    await ptz.ensureReady();
    const firstId = presetIdOf("1");
    const p1 = adapter.presets.find((p) => p.token === "1");
    if (p1) p1.name = "Gate";
    adapter.presets.splice(
      adapter.presets.findIndex((p) => p.token === "2"),
      1,
    );
    adapter.presets.push({ token: "7", name: "Shed", position: { pan: 0.9, tilt: 0, zoom: 0 } });
    await ptz.savePreset("Here"); // any change re-syncs
    expect(ptz.presets().map((p) => p.name)).toEqual(["Gate", "Shed", "Here"]);
    expect(presetIdOf("1")).toBe(firstId); // renamed in place, id kept
  });

  it("a failed command answers camera_error and the next repeat retries", async () => {
    await ptz.ensureReady();
    adapter.failNext = "continuousMove";
    await expect(ptz.move({ pan: 1, tilt: 0 }, userId)).rejects.toMatchObject({
      code: "camera_error",
    });
    expect(ptz.moving).toBe(false);
    await ptz.move({ pan: 1, tilt: 0 }, userId);
    expect(adapter.calls.filter((c) => c === "continuousMove")).toHaveLength(2);
    expect(ptz.moving).toBe(true);
  });

  it("detects moves made outside DoggoDash (Tapo app)", async () => {
    await ptz.ensureReady();
    await ptz.backgroundPoll();
    expect(poseRows(db)).toHaveLength(1); // nothing moved
    adapter.externalMove({ pan: 0.4, tilt: -0.75, zoom: 0 });
    await vi.advanceTimersByTimeAsync(500);
    await ptz.backgroundPoll();
    expect(ptz.moving).toBe(true);
    expect(events).toEqual([{ type: "ptz.moving", cameraId: "fake-1" }]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ptz.moving).toBe(false);
    expect(poseRows(db).slice(1)).toEqual([
      { event: "external_move", source: "detected", presetId: null, userId: null },
      { event: "move_end", source: "detected", presetId: presetIdOf("2"), userId: null },
    ]);
  });

  it("close() stops a held move", async () => {
    await ptz.ensureReady();
    await ptz.move({ pan: 1, tilt: 0 }, userId);
    await ptz.close();
    expect(adapter.calls.at(-1)).toBe("stop");
    expect(adapter.connected).toBe(false);
  });
});

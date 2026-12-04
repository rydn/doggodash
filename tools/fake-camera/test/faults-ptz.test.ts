import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FaultController, parseFaultRequest } from "../src/faults.js";
import { PtzSimulator } from "../src/ptz-sim.js";

describe("fault requests", () => {
  const cams = ["fake-1", "fake-2"];
  it("accepts a valid request", () => {
    expect(parseFaultRequest({ camera: "fake-1", kind: "drop", seconds: 2.5 }, cams)).toEqual({
      camera: "fake-1",
      kind: "drop",
      seconds: 2.5,
    });
  });
  it("accepts a request for one stream of the camera", () => {
    expect(
      parseFaultRequest({ camera: "fake-1", kind: "drop", seconds: 9, stream: "main" }, cams),
    ).toEqual({ camera: "fake-1", kind: "drop", seconds: 9, stream: "main" });
  });
  it.each([
    [null, /JSON object/],
    [{ camera: "garden-1", kind: "drop", seconds: 1 }, /camera must be/],
    [{ camera: "fake-1", kind: "explode", seconds: 1 }, /kind must be/],
    [{ camera: "fake-1", kind: "freeze", seconds: 0 }, /positive/],
    [{ camera: "fake-1", kind: "freeze", seconds: "5" }, /positive/],
    [{ camera: "fake-1", kind: "refuse", seconds: 7200 }, /at most/],
    [{ camera: "fake-1", kind: "drop", seconds: 1, stream: "aux" }, /stream must be/],
    [{ camera: "fake-1", kind: "drop", seconds: 1, stream: null }, /stream must be/],
  ])("rejects %j", (body, message) => {
    expect(parseFaultRequest(body, cams)).toMatch(message);
  });
});

describe("FaultController", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it("expires faults and reports start and end once", () => {
    const changes: string[] = [];
    const f = new FaultController({
      cameras: ["fake-1", "fake-2"],
      now: () => Date.now(),
      onChange: (c, k, a) => changes.push(`${c} ${k} ${a}`),
    });
    f.inject({ camera: "fake-1", kind: "drop", seconds: 5 });
    f.inject({ camera: "fake-1", kind: "drop", seconds: 10 }); // extends, no second start
    f.inject({ camera: "fake-2", kind: "freeze", seconds: 3 });
    expect(f.isActive("fake-1", "drop")).toBe(true);
    expect(f.isActive("fake-1", "freeze")).toBe(false);
    expect(f.active("fake-1")).toHaveLength(1);
    vi.advanceTimersByTime(3000);
    expect(f.isActive("fake-2", "freeze")).toBe(false);
    vi.advanceTimersByTime(6000);
    expect(f.isActive("fake-1", "drop")).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(f.isActive("fake-1", "drop")).toBe(false);
    expect(changes).toEqual([
      "fake-1 drop true",
      "fake-2 freeze true",
      "fake-2 freeze false",
      "fake-1 drop false",
    ]);
  });

  it("hits one stream with a stream fault and every stream with a camera fault", () => {
    const changes: string[] = [];
    const f = new FaultController({
      cameras: ["fake-1", "fake-2"],
      now: () => Date.now(),
      onChange: (c, k, a, s) => changes.push(`${c} ${k} ${s ?? "camera"} ${a}`),
    });
    const fault = f.inject({ camera: "fake-1", kind: "drop", seconds: 5, stream: "main" });
    expect(fault).toMatchObject({ camera: "fake-1", kind: "drop", stream: "main" });
    expect(f.isActive("fake-1", "drop", "main")).toBe(true);
    expect(f.isActive("fake-1", "drop", "sub")).toBe(false);
    // Without a stream only a whole-camera fault counts: ONVIF stays up.
    expect(f.isActive("fake-1", "drop")).toBe(false);
    f.inject({ camera: "fake-1", kind: "refuse", seconds: 3 });
    expect(f.isActive("fake-1", "refuse", "main")).toBe(true);
    expect(f.isActive("fake-1", "refuse", "sub")).toBe(true);
    expect(f.isActive("fake-1", "refuse")).toBe(true);
    expect(f.active("fake-1").map((x) => `${x.kind}/${x.stream ?? "camera"}`)).toEqual([
      "drop/main",
      "refuse/camera",
    ]);
    vi.advanceTimersByTime(5000);
    expect(f.isActive("fake-1", "drop", "main")).toBe(false);
    expect(changes).toEqual([
      "fake-1 drop main true",
      "fake-1 refuse camera true",
      "fake-1 refuse camera false",
      "fake-1 drop main false",
    ]);
  });

  it("clears stream faults by stream, and with the camera", () => {
    const f = new FaultController({ cameras: ["fake-1", "fake-2"], now: () => Date.now() });
    f.inject({ camera: "fake-1", kind: "drop", seconds: 5, stream: "main" });
    f.inject({ camera: "fake-1", kind: "drop", seconds: 5, stream: "sub" });
    f.inject({ camera: "fake-1", kind: "drop", seconds: 5 });
    expect(f.clear("fake-1", "drop", "sub")).toBe(1);
    expect(f.active().map((x) => x.stream ?? "camera")).toEqual(["main", "camera"]);
    expect(f.clear("fake-1", "drop")).toBe(2);
    expect(f.active()).toEqual([]);
  });

  it("clears by camera and kind", () => {
    const f = new FaultController({ cameras: ["fake-1", "fake-2"], now: () => Date.now() });
    f.inject({ camera: "fake-1", kind: "drop", seconds: 5 });
    f.inject({ camera: "fake-1", kind: "refuse", seconds: 5 });
    f.inject({ camera: "fake-2", kind: "refuse", seconds: 5 });
    expect(f.clear("fake-1", "refuse")).toBe(1);
    expect(f.clear("fake-1")).toBe(1);
    expect(f.active().map((x) => `${x.camera}/${x.kind}`)).toEqual(["fake-2/refuse"]);
    expect(() => f.inject({ camera: "nope", kind: "drop", seconds: 1 })).toThrow();
  });
});

describe("PtzSimulator", () => {
  let now = 0;
  const sim = () =>
    new PtzSimulator({ now: () => now, initial: { x: 0, y: 0 }, speed: 0.2, gotoMs: 2000 });
  beforeEach(() => {
    now = 0;
  });

  it("integrates velocity and stops where it is", () => {
    const p = sim();
    p.continuousMove(1, -0.5);
    now = 2000;
    expect(p.position()).toEqual({ x: 0.4, y: -0.2 });
    expect(p.isMoving()).toBe(true);
    p.stop();
    now = 5000;
    expect(p.position()).toEqual({ x: 0.4, y: -0.2 });
    expect(p.isMoving()).toBe(false);
  });

  it("clamps at the limits and counts a pinned head as stopped", () => {
    const p = sim();
    p.continuousMove(1, 0);
    now = 60_000;
    expect(p.position()).toEqual({ x: 1, y: 0 });
    expect(p.isMoving()).toBe(false);
  });

  it("animates GotoPreset over 2 s and edits presets", () => {
    const p = sim();
    expect(p.gotoPreset("2")).toBe(true);
    now = 1000;
    expect(p.position().x).toBeCloseTo(0.448413 / 2, 5);
    expect(p.position().y).toBe(-0.375);
    now = 2000;
    expect(p.position()).toEqual({ x: 0.448413, y: -0.75 });
    expect(p.isMoving()).toBe(false);
    expect(p.gotoPreset("42")).toBe(false);
    const token = p.setPreset("Gate");
    expect(token).toBe("4");
    expect(p.presets().find((x) => x.token === "4")?.position).toEqual({ x: 0.448413, y: -0.75 });
    expect(p.setPreset("Renamed", "1")).toBe("1");
    expect(p.presets().find((x) => x.token === "1")?.name).toBe("Renamed");
    expect(p.removePreset("2")).toBe(true);
    expect(p.removePreset("2")).toBe(false);
    expect(p.setPreset("Reuses 2")).toBe("2");
  });

  it("stops by itself after a ContinuousMove timeout", () => {
    const p = sim();
    p.continuousMove(-1, 0, 500);
    now = 10_000;
    expect(p.position()).toEqual({ x: -0.1, y: 0 });
    expect(p.isMoving()).toBe(false);
  });
});

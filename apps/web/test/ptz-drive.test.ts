import { PTZ_MOVE_REPEAT_MS, ptzMoveRequestSchema } from "@doggodash/shared/api";
import { describe, expect, it, vi } from "vitest";
import {
  JOYSTICK_DEADZONE,
  joystickVector,
  offsetFromCentre,
  PtzDrive,
} from "../src/components/ptz/ptz-drive.js";

describe("joystickVector", () => {
  it("is zero at the centre and inside the dead zone", () => {
    expect(joystickVector(0, 0, 80)).toEqual({ pan: 0, tilt: 0 });
    expect(joystickVector(80 * JOYSTICK_DEADZONE * 0.9, 0, 80)).toEqual({ pan: 0, tilt: 0 });
  });

  it("maps the rim to full speed: right is pan +1, screen up is tilt +1", () => {
    expect(joystickVector(80, 0, 80)).toEqual({ pan: 1, tilt: 0 });
    expect(joystickVector(-80, 0, 80)).toEqual({ pan: -1, tilt: 0 });
    expect(joystickVector(0, -80, 80)).toEqual({ pan: 0, tilt: 1 });
    expect(joystickVector(0, 80, 80)).toEqual({ pan: 0, tilt: -1 });
  });

  it("clamps outside the rim and keeps the direction", () => {
    const v = joystickVector(400, -400, 80);
    expect(Math.hypot(v.pan, v.tilt)).toBeCloseTo(1, 1);
    expect(v.pan).toBeCloseTo(0.71, 2);
    expect(v.tilt).toBeCloseTo(0.71, 2);
  });

  it("grows linearly from the dead zone edge", () => {
    const half = 80 * (JOYSTICK_DEADZONE + (1 - JOYSTICK_DEADZONE) / 2);
    expect(joystickVector(half, 0, 80).pan).toBeCloseTo(0.5, 2);
  });

  it("always yields a valid move request", () => {
    for (const [dx, dy] of [
      [13, -77],
      [-500, 3],
      [0.1, 0.1],
      [79, 79],
    ] as const) {
      expect(ptzMoveRequestSchema.safeParse(joystickVector(dx, dy, 80)).success).toBe(true);
    }
  });

  it("guards against a zero-size pad and NaN", () => {
    expect(joystickVector(10, 10, 0)).toEqual({ pan: 0, tilt: 0 });
    expect(joystickVector(Number.NaN, 10, 80)).toEqual({ pan: 0, tilt: 0 });
  });
});

describe("offsetFromCentre", () => {
  it("measures from the box centre with the smaller half side as radius", () => {
    expect(offsetFromCentre(150, 40, { left: 100, top: 0, width: 100, height: 80 })).toEqual({
      dx: 0,
      dy: 0,
      radius: 40,
    });
  });
});

function harness() {
  let now = 0;
  let tick: (() => void) | null = null;
  const move = vi.fn(async () => undefined);
  const stop = vi.fn(async () => undefined);
  const drive = new PtzDrive({
    move,
    stop,
    now: () => now,
    setInterval: (fn, ms) => {
      expect(ms).toBe(PTZ_MOVE_REPEAT_MS);
      tick = fn;
      return 1;
    },
    clearInterval: () => {
      tick = null;
    },
  });
  return {
    drive,
    move,
    stop,
    advance: (ms: number) => {
      now += ms;
    },
    tick: () => tick?.(),
    get ticking() {
      return tick !== null;
    },
  };
}

describe("PtzDrive", () => {
  it("sends the move at once, repeats it while held and stops on release", () => {
    const h = harness();
    h.drive.set({ pan: 0.5, tilt: 0 });
    expect(h.move).toHaveBeenCalledTimes(1);
    h.advance(PTZ_MOVE_REPEAT_MS);
    h.tick();
    h.tick();
    expect(h.move).toHaveBeenCalledTimes(3);
    h.drive.release();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.ticking).toBe(false);
    h.drive.release();
    expect(h.stop).toHaveBeenCalledTimes(1);
  });

  it("throttles changed vectors but never a stop", () => {
    const h = harness();
    h.drive.set({ pan: 0.5, tilt: 0 });
    h.advance(20);
    h.drive.set({ pan: 0.6, tilt: 0 });
    expect(h.move).toHaveBeenCalledTimes(1);
    h.tick();
    expect(h.move).toHaveBeenLastCalledWith({ pan: 0.6, tilt: 0 });
    h.advance(20);
    h.drive.set({ pan: 0, tilt: 0 });
    expect(h.stop).toHaveBeenCalledTimes(1);
    h.tick();
    expect(h.move).toHaveBeenCalledTimes(2);
    // Already stopped: release does not send a second stop.
    h.drive.release();
    expect(h.stop).toHaveBeenCalledTimes(1);
  });

  it("does not resend an unchanged vector outside the repeat tick", () => {
    const h = harness();
    h.drive.set({ pan: 0, tilt: 0, zoom: 0.5 });
    h.advance(500);
    h.drive.set({ pan: 0, tilt: 0, zoom: 0.5 });
    expect(h.move).toHaveBeenCalledTimes(1);
  });

  it("a release without a move sends nothing", () => {
    const h = harness();
    h.drive.release();
    h.drive.set({ pan: 0, tilt: 0 });
    h.drive.release();
    expect(h.move).not.toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
  });

  it("reports request errors without throwing", async () => {
    const onError = vi.fn();
    const drive = new PtzDrive({
      move: () => Promise.reject(new Error("offline")),
      stop: async () => undefined,
      now: () => 0,
      setInterval: () => 1,
      clearInterval: () => undefined,
      onError,
    });
    drive.set({ pan: 1, tilt: 0 });
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledWith(new Error("offline"));
  });
});

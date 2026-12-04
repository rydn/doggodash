// Joystick math and the move/stop drive loop, kept free of React and the DOM so they can be
// unit tested. The pad maps a pointer offset from its centre to a PTZ velocity in -1..1.
import { PTZ_MOVE_REPEAT_MS, type PtzMoveRequest } from "@doggodash/shared/api";

/** Offsets inside this fraction of the radius are treated as zero (no creeping). */
export const JOYSTICK_DEADZONE = 0.15;

export interface Vector {
  pan: number;
  tilt: number;
}

const round2 = (n: number) => {
  const r = Math.round(n * 100) / 100;
  return r === 0 ? 0 : r; // no -0
};

/**
 * Pointer offset (screen px, y down) from the pad centre -> velocity. The magnitude is clamped
 * to the radius, rescaled so it grows from 0 at the dead zone edge to 1 at the rim, and the
 * direction is kept. Screen up is tilt up (positive).
 */
export function joystickVector(
  dx: number,
  dy: number,
  radius: number,
  deadzone = JOYSTICK_DEADZONE,
): Vector {
  if (!(radius > 0) || !Number.isFinite(dx) || !Number.isFinite(dy)) return { pan: 0, tilt: 0 };
  const x = dx / radius;
  const y = -dy / radius;
  const magnitude = Math.hypot(x, y);
  if (magnitude <= deadzone) return { pan: 0, tilt: 0 };
  const clamped = Math.min(magnitude, 1);
  const scaled = (clamped - deadzone) / (1 - deadzone);
  return { pan: round2((x / magnitude) * scaled), tilt: round2((y / magnitude) * scaled) };
}

/** Pointer position inside an element's box -> offset from the box centre. */
export function offsetFromCentre(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): { dx: number; dy: number; radius: number } {
  return {
    dx: clientX - (rect.left + rect.width / 2),
    dy: clientY - (rect.top + rect.height / 2),
    radius: Math.min(rect.width, rect.height) / 2,
  };
}

/** Changed vectors are sent at most this often; the repeat tick sends the latest anyway. */
export const PTZ_MIN_SEND_GAP_MS = 100;

export const isZero = (v: PtzMoveRequest) => v.pan === 0 && v.tilt === 0 && !v.zoom;

export interface PtzDriveDeps {
  move: (v: PtzMoveRequest) => Promise<unknown>;
  stop: () => Promise<unknown>;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  now: () => number;
  onError?: (error: unknown) => void;
}

/**
 * Drives a held control: sends the move at once, repeats it every PTZ_MOVE_REPEAT_MS while held
 * (the server stops the camera when repeats stop for PTZ_DEADMAN_MS), sends new vectors as they
 * change and Stop on release. A zero vector while held sends Stop once and pauses repeats.
 */
export class PtzDrive {
  #deps: PtzDriveDeps;
  #vector: PtzMoveRequest | null = null;
  #timer: unknown = null;
  #stopped = true;
  #lastSentMs = Number.NEGATIVE_INFINITY;

  constructor(deps: PtzDriveDeps) {
    this.#deps = deps;
  }

  get active(): boolean {
    return this.#vector !== null;
  }

  /** Start or change the held vector. */
  set(vector: PtzMoveRequest): void {
    const prev = this.#vector;
    this.#vector = vector;
    if (this.#timer === null) {
      this.#timer = this.#deps.setInterval(() => this.#tick(), PTZ_MOVE_REPEAT_MS);
    }
    if (prev && sameVector(prev, vector)) return;
    const throttled = this.#deps.now() - this.#lastSentMs < PTZ_MIN_SEND_GAP_MS;
    if (!prev || isZero(vector) || !throttled) this.#send();
  }

  /** Release: stop repeating and send Stop (unless the camera was already told to stop). */
  release(): void {
    if (this.#timer !== null) this.#deps.clearInterval(this.#timer);
    this.#timer = null;
    const wasActive = this.#vector !== null;
    this.#vector = null;
    if (wasActive && !this.#stopped) this.#sendStop();
  }

  #tick(): void {
    if (this.#vector && !isZero(this.#vector)) this.#send();
  }

  #send(): void {
    const v = this.#vector;
    if (!v) return;
    if (isZero(v)) {
      if (!this.#stopped) this.#sendStop();
      return;
    }
    this.#stopped = false;
    this.#lastSentMs = this.#deps.now();
    this.#deps.move(v).catch((e: unknown) => this.#deps.onError?.(e));
  }

  #sendStop(): void {
    this.#stopped = true;
    this.#deps.stop().catch((e: unknown) => this.#deps.onError?.(e));
  }
}

function sameVector(a: PtzMoveRequest, b: PtzMoveRequest): boolean {
  return a.pan === b.pan && a.tilt === b.tilt && (a.zoom ?? 0) === (b.zoom ?? 0);
}

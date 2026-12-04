// The camera side of PTZ: one adapter per camera. OnvifPtzAdapter talks to the real cameras (and
// the fake ONVIF server); FakePtzAdapter simulates a head in memory for unit tests.

import type { PtzPosition } from "@doggodash/shared";

export type { PtzPosition };

/** Velocity, -1..1 per axis. */
export interface PtzVector {
  pan: number;
  tilt: number;
  zoom?: number;
}

export interface PtzPresetInfo {
  token: string;
  name: string;
  position?: PtzPosition;
}

export interface PtzAdapter {
  connect(): Promise<void>;
  continuousMove(v: PtzVector): Promise<void>;
  stop(): Promise<void>;
  gotoPreset(token: string): Promise<void>;
  /** Saves the current position; returns the preset token. */
  setPreset(name: string, token?: string): Promise<string>;
  removePreset(token: string): Promise<void>;
  getPresets(): Promise<PtzPresetInfo[]>;
  getPosition(): Promise<PtzPosition>;
  close(): Promise<void>;
}

/** The camera has no usable PTZ profile (not a connection problem). */
export class PtzUnsupportedError extends Error {
  override name = "PtzUnsupportedError";
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

export interface FakePtzOptions {
  now?: () => number;
  initial?: PtzPosition;
  presets?: { token: string; name: string; position: PtzPosition }[];
  /** Generic-space units per second at velocity 1. */
  speed?: number;
  /** Duration of a GotoPreset move. */
  gotoMs?: number;
}

type Motion =
  | { kind: "idle" }
  | { kind: "velocity"; from: PtzPosition; start: number; v: Required<PtzVector> }
  | { kind: "goto"; from: PtzPosition; to: PtzPosition; start: number };

/**
 * In-memory head: the position integrates the commanded velocity, GotoPreset animates linearly
 * over `gotoMs`. Like the real cameras it never reports whether it moves. `failNext` and
 * `offline` let tests simulate camera errors.
 */
export class FakePtzAdapter implements PtzAdapter {
  readonly #now: () => number;
  readonly #speed: number;
  readonly #gotoMs: number;
  #motion: Motion = { kind: "idle" };
  #resting: PtzPosition;
  readonly presets: { token: string; name: string; position: PtzPosition }[];
  /** Commands received, in order (for tests). */
  readonly calls: string[] = [];
  connected = false;
  /** While true every call fails like an unreachable camera. */
  offline = false;
  /** When set, the next call of this name fails once. */
  failNext: string | null = null;

  constructor(options: FakePtzOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#speed = options.speed ?? 0.2;
    this.#gotoMs = options.gotoMs ?? 2000;
    this.presets = (
      options.presets ?? [
        { token: "1", name: "Viewpoint 1", position: { pan: -0.3, tilt: -0.5, zoom: 0 } },
        { token: "2", name: "Viewpoint 2", position: { pan: 0.4, tilt: -0.75, zoom: 0 } },
      ]
    ).map((p) => ({ ...p, position: { ...p.position } }));
    this.#resting = { ...(options.initial ?? { pan: 0, tilt: 0, zoom: 0 }) };
  }

  #check(name: string): void {
    this.calls.push(name);
    if (this.offline) throw new Error(`${name}: connect ECONNREFUSED`);
    if (this.failNext === name) {
      this.failNext = null;
      throw new Error(`${name}: simulated failure`);
    }
  }

  #exact(): PtzPosition {
    const m = this.#motion;
    const t = this.#now();
    if (m.kind === "idle") return { ...this.#resting };
    if (m.kind === "goto") {
      const f = clamp((t - m.start) / this.#gotoMs, 0, 1);
      return {
        pan: m.from.pan + (m.to.pan - m.from.pan) * f,
        tilt: m.from.tilt + (m.to.tilt - m.from.tilt) * f,
        zoom: m.from.zoom + (m.to.zoom - m.from.zoom) * f,
      };
    }
    const s = (Math.max(0, t - m.start) / 1000) * this.#speed;
    return {
      pan: clamp(m.from.pan + m.v.pan * s, -1, 1),
      tilt: clamp(m.from.tilt + m.v.tilt * s, -1, 1),
      zoom: clamp(m.from.zoom + m.v.zoom * s, 0, 1),
    };
  }

  /** Moves the head as if someone used the Tapo app (no command through this adapter). */
  externalMove(to: PtzPosition): void {
    this.#motion = { kind: "goto", from: this.#exact(), to: { ...to }, start: this.#now() };
  }

  async connect(): Promise<void> {
    this.#check("connect");
    this.connected = true;
  }

  async continuousMove(v: PtzVector): Promise<void> {
    this.#check("continuousMove");
    this.#motion = {
      kind: "velocity",
      from: this.#exact(),
      start: this.#now(),
      v: { pan: clamp(v.pan, -1, 1), tilt: clamp(v.tilt, -1, 1), zoom: clamp(v.zoom ?? 0, -1, 1) },
    };
  }

  async stop(): Promise<void> {
    this.#check("stop");
    this.#resting = this.#exact();
    this.#motion = { kind: "idle" };
  }

  async gotoPreset(token: string): Promise<void> {
    this.#check("gotoPreset");
    const preset = this.presets.find((p) => p.token === token);
    if (!preset) throw new Error("No such preset");
    this.#motion = {
      kind: "goto",
      from: this.#exact(),
      to: { ...preset.position },
      start: this.#now(),
    };
  }

  async setPreset(name: string, token?: string): Promise<string> {
    this.#check("setPreset");
    const position = await this.#positionNow();
    const existing = token === undefined ? undefined : this.presets.find((p) => p.token === token);
    if (existing) {
      existing.name = name;
      existing.position = position;
      return existing.token;
    }
    const used = new Set(this.presets.map((p) => p.token));
    let next = 1;
    while (used.has(String(next))) next++;
    const newToken = token ?? String(next);
    this.presets.push({ token: newToken, name, position });
    return newToken;
  }

  async removePreset(token: string): Promise<void> {
    this.#check("removePreset");
    const i = this.presets.findIndex((p) => p.token === token);
    if (i < 0) throw new Error("No such preset");
    this.presets.splice(i, 1);
  }

  async getPresets(): Promise<PtzPresetInfo[]> {
    this.#check("getPresets");
    return this.presets.map((p) => ({ token: p.token, name: p.name, position: { ...p.position } }));
  }

  async #positionNow(): Promise<PtzPosition> {
    const p = this.#exact();
    return { pan: round6(p.pan), tilt: round6(p.tilt), zoom: round6(p.zoom) };
  }

  async getPosition(): Promise<PtzPosition> {
    this.#check("getPosition");
    return this.#positionNow();
  }

  async close(): Promise<void> {
    this.connected = false;
  }
}

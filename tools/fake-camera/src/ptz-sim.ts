// Simulated pan/tilt head of a fake camera. Position integrates the commanded velocity over
// time; GotoPreset animates linearly. Like the C530WS there is no zoom, positions are in the
// ONVIF generic space (-1..1) with 6 decimals, and the head never reports whether it moves
// (the ONVIF server always answers MoveStatus UNKNOWN), so clients must poll the position.

export interface PanTilt {
  x: number;
  y: number;
}

export interface SimPreset {
  token: string;
  name: string;
  position: PanTilt;
}

type Motion =
  | { kind: "idle" }
  | { kind: "velocity"; from: PanTilt; start: number; vx: number; vy: number; until?: number }
  | { kind: "goto"; from: PanTilt; to: PanTilt; start: number; durationMs: number };

export interface PtzSimulatorOptions {
  now?: () => number;
  initial?: PanTilt;
  presets?: SimPreset[];
  /** Generic-space units per second at velocity 1 (the C530WS pans about 0.17/s). */
  speed?: number;
  /** Duration of a GotoPreset move. */
  gotoMs?: number;
}

/** Presets as the camera-probe fixture recorded them (fixtures/garden-1.onvif.json). */
export const DEFAULT_PRESETS: SimPreset[] = [
  { token: "1", name: "Viewpoint 1", position: { x: -0.329365, y: -0.53125 } },
  { token: "2", name: "Viewpoint 2", position: { x: 0.448413, y: -0.75 } },
  { token: "3", name: "Viewpoint 3", position: { x: -0.742064, y: -0.28125 } },
];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

export class PtzSimulator {
  private readonly now: () => number;
  private readonly speed: number;
  private readonly gotoMs: number;
  private readonly presetList: SimPreset[];
  private motion: Motion;
  private resting: PanTilt;

  constructor(opts: PtzSimulatorOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.speed = opts.speed ?? 0.2;
    this.gotoMs = opts.gotoMs ?? 2000;
    this.presetList = (opts.presets ?? DEFAULT_PRESETS).map((p) => ({
      ...p,
      position: { ...p.position },
    }));
    this.resting = { ...(opts.initial ?? this.presetList[0]?.position ?? { x: 0, y: 0 }) };
    this.motion = { kind: "idle" };
  }

  /** Current position, rounded like the camera reports it. */
  position(): PanTilt {
    const p = this.exactPosition();
    return { x: round6(p.x), y: round6(p.y) };
  }

  /** True while a move is in progress (for status/debugging; ONVIF never reports it). */
  isMoving(): boolean {
    const m = this.motion;
    const t = this.now();
    if (m.kind === "idle") return false;
    if (m.kind === "goto") return t < m.start + m.durationMs;
    if (m.until !== undefined && t >= m.until) return false;
    // Pinned against a limit on every moving axis counts as stopped.
    const p = this.exactPosition();
    const xMoving = m.vx !== 0 && Math.abs(p.x) < 1;
    const yMoving = m.vy !== 0 && Math.abs(p.y) < 1;
    return xMoving || yMoving;
  }

  /** Velocity -1..1 per axis; moves until stop(), another command or the optional timeout. */
  continuousMove(vx: number, vy: number, timeoutMs?: number): void {
    const from = this.exactPosition();
    const start = this.now();
    this.motion = {
      kind: "velocity",
      from,
      start,
      vx: clamp(vx, -1, 1),
      vy: clamp(vy, -1, 1),
      ...(timeoutMs !== undefined && timeoutMs > 0 ? { until: start + timeoutMs } : {}),
    };
  }

  stop(): void {
    this.resting = this.exactPosition();
    this.motion = { kind: "idle" };
  }

  /** Returns false for an unknown token. */
  gotoPreset(token: string): boolean {
    const preset = this.presetList.find((p) => p.token === token);
    if (!preset) return false;
    this.motion = {
      kind: "goto",
      from: this.exactPosition(),
      to: { ...preset.position },
      start: this.now(),
      durationMs: this.gotoMs,
    };
    return true;
  }

  /** Saves the current position; with a known token it overwrites that preset. */
  setPreset(name: string, token?: string): string {
    const position = this.position();
    const existing =
      token === undefined ? undefined : this.presetList.find((p) => p.token === token);
    if (existing) {
      existing.name = name;
      existing.position = position;
      return existing.token;
    }
    const used = new Set(this.presetList.map((p) => p.token));
    let next = 1;
    while (used.has(String(next))) next++;
    const newToken = token ?? String(next);
    this.presetList.push({ token: newToken, name, position });
    return newToken;
  }

  /** Returns false for an unknown token. */
  removePreset(token: string): boolean {
    const i = this.presetList.findIndex((p) => p.token === token);
    if (i < 0) return false;
    this.presetList.splice(i, 1);
    return true;
  }

  presets(): SimPreset[] {
    return this.presetList.map((p) => ({ ...p, position: { ...p.position } }));
  }

  private exactPosition(): PanTilt {
    const m = this.motion;
    const t = this.now();
    if (m.kind === "idle") return { ...this.resting };
    if (m.kind === "goto") {
      const f = m.durationMs <= 0 ? 1 : clamp((t - m.start) / m.durationMs, 0, 1);
      return { x: m.from.x + (m.to.x - m.from.x) * f, y: m.from.y + (m.to.y - m.from.y) * f };
    }
    const end = m.until === undefined ? t : Math.min(t, m.until);
    const s = (Math.max(0, end - m.start) / 1000) * this.speed;
    return {
      x: clamp(m.from.x + m.vx * s, -1, 1),
      y: clamp(m.from.y + m.vy * s, -1, 1),
    };
  }
}

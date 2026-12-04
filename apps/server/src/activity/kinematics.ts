// Pure activity segmentation from 1 Hz track samples. No DB access.
// Boxes are unit-space {x, y, w, h} with (x, y) the top-left corner. Speeds are
// in body lengths per second (BL/s).

export type ActivityState = "stationary" | "walking" | "running";
export type Posture = "lying" | "sitting" | "standing" | "other";
export const POSTURES: readonly Posture[] = ["lying", "sitting", "standing", "other"];

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface KinSample extends Box {
  tsMs: number;
  stationary: boolean;
  /** BL/s from the daemon; null on rows from before protocol v4. */
  speed: number | null;
}

export interface PostureSample {
  tsMs: number;
  probs: Partial<Record<Posture, number>>;
}

export interface KinematicsSettings {
  walkSpeed: number;
  runSpeed: number;
  minSegmentMs: number;
  /** Samples further apart than this are never bridged. */
  maxGapMs: number;
  /** Relative margin a speed must cross a threshold by to change state. */
  hysteresis: number;
  /** Frame width / height, to make unit distances isotropic. */
  aspect: number;
  /** A posture sample counts when its best probability is at least this. */
  postureMinProb: number;
}

export const DEFAULT_KINEMATICS_SETTINGS: KinematicsSettings = {
  walkSpeed: 0.3,
  runSpeed: 2.0,
  minSegmentMs: 3000,
  maxGapMs: 5000,
  hysteresis: 0.1,
  aspect: 16 / 9,
  postureMinProb: 0.5,
};

export interface Segment {
  startMs: number;
  endMs: number;
  state: ActivityState;
  posture: Posture | null;
  meanSpeed: number;
  samples: number;
}

export function centre(b: Box): { x: number; y: number } {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

/** Body length in unit-height coordinates: the longer side of the box. */
export function bodyLength(b: Box, aspect: number): number {
  return Math.max(b.w * aspect, b.h);
}

/**
 * Speed per sample: the stored speed, else derived from the centre movement to
 * the previous sample (or the next one at a start or after a gap).
 */
export function sampleSpeeds(
  samples: readonly KinSample[],
  s: Pick<KinematicsSettings, "aspect" | "maxGapMs"> = DEFAULT_KINEMATICS_SETTINGS,
): number[] {
  const pair = (a: KinSample, b: KinSample): number | null => {
    const dt = (b.tsMs - a.tsMs) / 1000;
    if (dt <= 0 || b.tsMs - a.tsMs > s.maxGapMs) return null;
    const ca = centre(a);
    const cb = centre(b);
    const d = Math.hypot((cb.x - ca.x) * s.aspect, cb.y - ca.y);
    const body = (bodyLength(a, s.aspect) + bodyLength(b, s.aspect)) / 2;
    return body > 0 ? d / body / dt : 0;
  };
  return samples.map((cur, i) => {
    if (cur.speed !== null) return cur.speed;
    const prev = samples[i - 1];
    const next = samples[i + 1];
    return (prev && pair(prev, cur)) ?? (next && pair(cur, next)) ?? 0;
  });
}

function nextState(
  prev: ActivityState | null,
  speed: number,
  s: KinematicsSettings,
): ActivityState {
  if (prev === null) {
    return speed < s.walkSpeed ? "stationary" : speed < s.runSpeed ? "walking" : "running";
  }
  let st = prev;
  if (st === "stationary" && speed >= s.walkSpeed * (1 + s.hysteresis)) st = "walking";
  if (st === "walking" && speed >= s.runSpeed * (1 + s.hysteresis)) st = "running";
  if (st === "running" && speed < s.runSpeed * (1 - s.hysteresis)) st = "walking";
  if (st === "walking" && speed < s.walkSpeed * (1 - s.hysteresis)) st = "stationary";
  return st;
}

interface Run {
  from: number;
  to: number; // inclusive
  state: ActivityState;
}

function majority(states: ActivityState[], own: ActivityState): ActivityState {
  const n: Record<ActivityState, number> = { stationary: 0, walking: 0, running: 0 };
  for (const st of states) n[st] += 1;
  let best = own;
  for (const st of ["stationary", "walking", "running"] as const) {
    if (n[st] > n[best]) best = st;
  }
  return best;
}

function pickPosture(
  postures: readonly PostureSample[],
  startMs: number,
  endMs: number,
  minProb: number,
): Posture | null {
  const n: Record<Posture, number> = { lying: 0, sitting: 0, standing: 0, other: 0 };
  for (const p of postures) {
    if (p.tsMs < startMs || p.tsMs > endMs) continue;
    let best: Posture | null = null;
    let bp = 0;
    for (const k of POSTURES) {
      const v = p.probs[k] ?? 0;
      if (v > bp) {
        bp = v;
        best = k;
      }
    }
    if (best !== null && bp >= minProb) n[best] += 1;
  }
  let winner: Posture | null = null;
  let top = 0;
  let tie = false;
  for (const k of POSTURES) {
    if (n[k] > top) {
      top = n[k];
      winner = k;
      tie = false;
    } else if (n[k] === top && top > 0) tie = true;
  }
  return tie ? null : winner;
}

/** Segments one track's samples into stationary / walking / running spans. */
export function segmentActivity(
  samplesIn: readonly KinSample[],
  posturesIn: readonly PostureSample[] = [],
  settings: Partial<KinematicsSettings> = {},
): Segment[] {
  const s: KinematicsSettings = { ...DEFAULT_KINEMATICS_SETTINGS, ...settings };
  const samples = [...samplesIn].sort((a, b) => a.tsMs - b.tsMs);
  if (samples.length === 0) return [];
  const speeds = sampleSpeeds(samples, s);
  const out: Segment[] = [];

  // Split into runs at gaps; each run is segmented on its own.
  let runStart = 0;
  for (let i = 1; i <= samples.length; i++) {
    const last = i === samples.length;
    if (
      !last &&
      (samples[i] as KinSample).tsMs - (samples[i - 1] as KinSample).tsMs <= s.maxGapMs
    ) {
      continue;
    }
    out.push(...segmentRun(samples, speeds, runStart, i - 1, posturesIn, s));
    runStart = i;
  }
  return out;
}

function segmentRun(
  samples: readonly KinSample[],
  speeds: readonly number[],
  from: number,
  to: number,
  postures: readonly PostureSample[],
  s: KinematicsSettings,
): Segment[] {
  // Raw state with hysteresis.
  const raw: ActivityState[] = [];
  let prev: ActivityState | null = null;
  for (let i = from; i <= to; i++) {
    const sample = samples[i] as KinSample;
    prev = sample.stationary ? "stationary" : nextState(prev, speeds[i] as number, s);
    raw.push(prev);
  }
  // Majority over a centred window of three.
  const smooth = raw.map((own, k) =>
    majority(raw.slice(Math.max(0, k - 1), Math.min(raw.length, k + 2)), own),
  );
  // Runs of equal state (indices relative to `from`).
  let runs: Run[] = [];
  for (let k = 0; k < smooth.length; k++) {
    const st = smooth[k] as ActivityState;
    const last = runs[runs.length - 1];
    if (last && last.state === st) last.to = k;
    else runs.push({ from: k, to: k, state: st });
  }
  const ts = (k: number) => (samples[from + k] as KinSample).tsMs;
  const dur = (r: Run, idx: number) =>
    (idx + 1 < runs.length ? ts((runs[idx + 1] as Run).from) : ts(r.to)) - ts(r.from);

  // Merge short runs into the longer neighbour, shortest first.
  for (;;) {
    if (runs.length < 2) break;
    let idx = -1;
    let shortest = s.minSegmentMs;
    runs.forEach((r, i) => {
      const d = dur(r, i);
      if (d < shortest) {
        shortest = d;
        idx = i;
      }
    });
    if (idx < 0) break;
    const before = runs[idx - 1];
    const after = runs[idx + 1];
    const durBefore = before ? dur(before, idx - 1) : -1;
    const durAfter = after ? dur(after, idx + 1) : -1;
    const target = durBefore >= durAfter ? idx - 1 : idx + 1;
    const t = runs[target] as Run;
    const r = runs[idx] as Run;
    t.from = Math.min(t.from, r.from);
    t.to = Math.max(t.to, r.to);
    runs.splice(idx, 1);
    // Coalesce equal neighbours.
    const merged: Run[] = [];
    for (const x of runs) {
      const l = merged[merged.length - 1];
      if (l && l.state === x.state) l.to = x.to;
      else merged.push({ ...x });
    }
    runs = merged;
  }

  const result: Segment[] = [];
  runs.forEach((r, idx) => {
    const startMs = ts(r.from);
    const endMs = idx + 1 < runs.length ? ts((runs[idx + 1] as Run).from) : ts(r.to);
    if (endMs <= startMs) return; // a lone sample has no extent
    let sum = 0;
    for (let k = r.from; k <= r.to; k++) sum += speeds[from + k] as number;
    const count = r.to - r.from + 1;
    result.push({
      startMs,
      endMs,
      state: r.state,
      posture:
        r.state === "stationary" ? pickPosture(postures, startMs, endMs, s.postureMinProb) : null,
      meanSpeed: sum / count,
      samples: count,
    });
  });
  return result;
}

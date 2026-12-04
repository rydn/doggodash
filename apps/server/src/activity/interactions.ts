// Pure play detection between two tracks on the same camera. No DB access.
// Two dogs play when they stay close and either move relative to each other
// (chase, wrestle, bow) or both move briskly together.

import {
  bodyLength,
  centre,
  DEFAULT_KINEMATICS_SETTINGS,
  type KinSample,
  sampleSpeeds,
} from "./kinematics.js";

export interface PlayingSettings {
  /** Maximum centre distance in mean body lengths. */
  closeBl: number;
  /** Relative speed (BL/s) that counts as play. */
  relSpeedBl: number;
  /** Both tracks at least walkSpeed * this also counts. */
  bothMovingFactor: number;
  walkSpeed: number;
  /** Samples of the two tracks align when at most this far apart. */
  alignToleranceMs: number;
  /** Aligned instants further apart than this are never bridged. */
  maxGapMs: number;
  windowSize: number;
  openPositives: number;
  /** The interval closes after this long with fewer than closePositives in the window. */
  closeAfterMs: number;
  closePositives: number;
  minPlayMs: number;
  mergeGapMs: number;
  minAligned: number;
  aspect: number;
}

export const DEFAULT_PLAYING_SETTINGS: PlayingSettings = {
  closeBl: 2.0,
  relSpeedBl: 1.0,
  bothMovingFactor: 3,
  walkSpeed: DEFAULT_KINEMATICS_SETTINGS.walkSpeed,
  alignToleranceMs: 600,
  maxGapMs: 5000,
  windowSize: 5,
  openPositives: 3,
  closeAfterMs: 3000,
  closePositives: 2,
  minPlayMs: 4000,
  mergeGapMs: 5000,
  minAligned: 3,
  aspect: DEFAULT_KINEMATICS_SETTINGS.aspect,
};

export interface PlayInterval {
  startMs: number;
  endMs: number;
  /** Share of the aligned instants inside the interval that were positive. */
  score: number;
}

interface Instant {
  ts: number;
  dist: number; // mean body lengths
  rel: number; // BL/s, relative speed
  both: number; // min(speedA, speedB) in BL/s
  positive: boolean;
}

function align(
  a: readonly KinSample[],
  b: readonly KinSample[],
  tol: number,
): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  let j = 0;
  let lastB = -1;
  for (let i = 0; i < a.length; i++) {
    const ta = (a[i] as KinSample).tsMs;
    while (
      j + 1 < b.length &&
      Math.abs((b[j + 1] as KinSample).tsMs - ta) <= Math.abs((b[j] as KinSample).tsMs - ta)
    ) {
      j += 1;
    }
    const cand = b[j];
    if (!cand || Math.abs(cand.tsMs - ta) > tol || j === lastB) continue;
    pairs.push([i, j]);
    lastB = j;
  }
  return pairs;
}

export function detectPlaying(
  aIn: readonly KinSample[],
  bIn: readonly KinSample[],
  settings: Partial<PlayingSettings> = {},
): PlayInterval[] {
  const s: PlayingSettings = { ...DEFAULT_PLAYING_SETTINGS, ...settings };
  const a = [...aIn].sort((x, y) => x.tsMs - y.tsMs);
  const b = [...bIn].sort((x, y) => x.tsMs - y.tsMs);
  const pairs = align(a, b, s.alignToleranceMs);
  if (pairs.length < s.minAligned) return [];
  const speedsA = sampleSpeeds(a, s);
  const speedsB = sampleSpeeds(b, s);

  // Geometry of every aligned instant.
  const geo = pairs.map(([i, j]) => {
    const sa = a[i] as KinSample;
    const sb = b[j] as KinSample;
    const ca = centre(sa);
    const cb = centre(sb);
    const rx = (ca.x - cb.x) * s.aspect;
    const ry = ca.y - cb.y;
    const body = (bodyLength(sa, s.aspect) + bodyLength(sb, s.aspect)) / 2;
    return {
      ts: Math.round((sa.tsMs + sb.tsMs) / 2),
      rx,
      ry,
      body,
      both: Math.min(speedsA[i] as number, speedsB[j] as number),
    };
  });
  const relBetween = (p: (typeof geo)[number], q: (typeof geo)[number]): number | null => {
    const dt = (q.ts - p.ts) / 1000;
    if (dt <= 0 || q.ts - p.ts > s.maxGapMs) return null;
    const body = (p.body + q.body) / 2;
    return body > 0 ? Math.hypot(q.rx - p.rx, q.ry - p.ry) / dt / body : 0;
  };

  const instants: Instant[] = geo.map((g, k) => {
    const prev = geo[k - 1];
    const next = geo[k + 1];
    const rel = (prev && relBetween(prev, g)) ?? (next && relBetween(g, next)) ?? 0;
    const dist = g.body > 0 ? Math.hypot(g.rx, g.ry) / g.body : Number.POSITIVE_INFINITY;
    const positive =
      dist <= s.closeBl && (rel >= s.relSpeedBl || g.both >= s.walkSpeed * s.bothMovingFactor);
    return { ts: g.ts, dist, rel, both: g.both, positive };
  });

  // Hysteresis state machine over a sliding window.
  const raw: Array<{ startMs: number; endMs: number }> = [];
  let open: { startMs: number; lastPos: number; weakSince: number | null } | null = null;
  let window: Instant[] = [];
  const close = () => {
    if (open) raw.push({ startMs: open.startMs, endMs: open.lastPos });
    open = null;
  };
  for (const inst of instants) {
    const prev = window[window.length - 1];
    if (prev && inst.ts - prev.ts > s.maxGapMs) {
      close();
      window = [];
    }
    window.push(inst);
    if (window.length > s.windowSize) window.shift();
    const positives = window.filter((w) => w.positive);
    if (!open) {
      if (positives.length >= s.openPositives) {
        open = {
          startMs: (positives[0] as Instant).ts,
          lastPos: inst.positive ? inst.ts : (positives[positives.length - 1] as Instant).ts,
          weakSince: null,
        };
      }
      continue;
    }
    if (inst.positive) open.lastPos = inst.ts;
    if (positives.length < s.closePositives) {
      open.weakSince ??= inst.ts;
      if (inst.ts - open.weakSince >= s.closeAfterMs) close();
    } else {
      open.weakSince = null;
    }
  }
  close();

  // Merge close intervals, then drop short ones.
  const merged: Array<{ startMs: number; endMs: number }> = [];
  for (const r of raw) {
    const last = merged[merged.length - 1];
    if (last && r.startMs - last.endMs < s.mergeGapMs) last.endMs = Math.max(last.endMs, r.endMs);
    else merged.push({ ...r });
  }
  return merged
    .filter((r) => r.endMs - r.startMs >= s.minPlayMs)
    .map((r) => {
      const inside = instants.filter((i) => i.ts >= r.startMs && i.ts <= r.endMs);
      const pos = inside.filter((i) => i.positive).length;
      return { startMs: r.startMs, endMs: r.endMs, score: inside.length ? pos / inside.length : 0 };
    });
}

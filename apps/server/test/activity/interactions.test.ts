import { describe, expect, it } from "vitest";
import { detectPlaying } from "../../src/activity/interactions.js";
import type { KinSample } from "../../src/activity/kinematics.js";

const T0 = 1_764_000_000_000;
// Boxes 0.1 x 0.1 on a 16:9 frame: one body length (BL) is 0.1 in x.
const BL = 0.1;

function sample(tSec: number, cx: number, cy = 0.5, speed: number | null = null): KinSample {
  return {
    tsMs: T0 + Math.round(tSec * 1000),
    x: cx - 0.05,
    y: cy - 0.05,
    w: 0.1,
    h: 0.1,
    stationary: false,
    speed,
  };
}

/** Builds both tracks from a per-second description of the centre offset (in BL) between them. */
function pair(
  seconds: number,
  f: (t: number) => { a: number; b: number; speedA?: number | null; speedB?: number | null },
  offsetB = 0,
): [KinSample[], KinSample[]] {
  const a: KinSample[] = [];
  const b: KinSample[] = [];
  for (let t = 0; t < seconds; t++) {
    const p = f(t);
    a.push(sample(t, 0.5 + p.a * BL, 0.5, p.speedA ?? null));
    b.push(sample(t + offsetB, 0.5 + p.b * BL, 0.5, p.speedB ?? null));
  }
  return [a, b];
}

/** Far apart and still, except while `play(t)` is true: they wobble around each other. */
function scene(play: (t: number) => boolean, gapBl = 0.6, wideBl = 1.85) {
  return (t: number) => {
    if (!play(t)) return { a: -5, b: 5 };
    const r = t % 2 === 0 ? gapBl : wideBl;
    return { a: -r / 2, b: r / 2 };
  };
}

describe("detectPlaying", () => {
  it("finds one interval for two dogs oscillating close together (start/end within 1 s)", () => {
    const [a, b] = pair(
      40,
      scene((t) => t >= 10 && t < 22),
    );
    const r = detectPlaying(a, b);
    expect(r).toHaveLength(1);
    expect(Math.abs((r[0]?.startMs ?? 0) - (T0 + 10_000))).toBeLessThanOrEqual(1000);
    expect(Math.abs((r[0]?.endMs ?? 0) - (T0 + 21_000))).toBeLessThanOrEqual(1000);
    expect(r[0]?.score).toBeGreaterThan(0.8);
    expect(r[0]?.score).toBeLessThanOrEqual(1);
  });

  it("returns nothing for two dogs resting side by side", () => {
    const [a, b] = pair(30, () => ({ a: -0.5, b: 0.5, speedA: 0, speedB: 0 }));
    expect(detectPlaying(a, b)).toEqual([]);
  });

  it("returns nothing for two dogs walking side by side at the same speed", () => {
    const [a, b] = pair(30, (t) => ({
      a: t * 0.8 - 0.5,
      b: t * 0.8 + 0.5,
      speedA: 0.8,
      speedB: 0.8,
    }));
    expect(detectPlaying(a, b)).toEqual([]);
  });

  it("counts two dogs running together close by (both moving fast)", () => {
    const [a, b] = pair(20, (t) => ({ a: t * 3 - 0.5, b: t * 3 + 0.5, speedA: 3, speedB: 3 }));
    const r = detectPlaying(a, b);
    expect(r).toHaveLength(1);
    expect(r[0]?.score).toBe(1);
  });

  it("does not count relative motion when the dogs are far apart", () => {
    const [a, b] = pair(
      30,
      scene(() => true, 4, 6),
    );
    expect(detectPlaying(a, b)).toEqual([]);
  });

  it("does not count a close pair where only one dog moves fast", () => {
    const [a, b] = pair(30, () => ({ a: -0.5, b: 0.5, speedA: 3, speedB: 0 }));
    expect(detectPlaying(a, b)).toEqual([]);
  });

  it("needs at least 3 aligned samples", () => {
    const [a, b] = pair(
      40,
      scene(() => true),
    );
    expect(detectPlaying(a.slice(0, 2), b.slice(0, 2))).toEqual([]);
    expect(detectPlaying(a.slice(0, 3), b.slice(0, 3))).toEqual([]); // too short to play 4 s
    expect(detectPlaying([], b)).toEqual([]);
    expect(detectPlaying(a, [])).toEqual([]);
  });

  it("aligns samples within 600 ms and ignores the rest", () => {
    const play = scene((t) => t >= 5 && t < 20);
    const [a, b] = pair(30, play, 0.4);
    expect(detectPlaying(a, b)).toHaveLength(1);
    const [a2, b2] = pair(30, play, 0.8);
    expect(detectPlaying(a2, b2)).toEqual([]);
  });

  it("uses each sample of the other track once", () => {
    // B has one sample for two A samples 1 s apart: only one pair may form.
    const a = [sample(0, 0.5), sample(1, 0.5), sample(2, 0.5)];
    const b = [sample(0.5, 0.55)];
    expect(detectPlaying(a, b, { minAligned: 1, minPlayMs: 0, openPositives: 1 })).toEqual([]);
  });

  it("is independent of input order", () => {
    const [a, b] = pair(
      40,
      scene((t) => t >= 10 && t < 22),
    );
    expect(detectPlaying([...a].reverse(), [...b].reverse())).toEqual(detectPlaying(a, b));
  });

  it("drops bursts shorter than 4 s", () => {
    const [a, b] = pair(
      40,
      scene((t) => t >= 10 && t < 14),
    );
    expect(detectPlaying(a, b)).toEqual([]);
  });

  it("merges intervals separated by less than 5 s and keeps farther ones apart", () => {
    const close = pair(
      60,
      scene((t) => (t >= 10 && t < 20) || (t >= 24 && t < 34)),
    );
    expect(detectPlaying(...close)).toHaveLength(1);
    const far = pair(
      80,
      scene((t) => (t >= 10 && t < 20) || (t >= 40 && t < 50)),
    );
    expect(detectPlaying(...far)).toHaveLength(2);
  });

  it("tolerates a single missed positive inside an interval", () => {
    const [a, b] = pair(
      40,
      scene((t) => t >= 10 && t < 24 && t !== 16),
    );
    const r = detectPlaying(a, b);
    expect(r).toHaveLength(1);
    expect(r[0]?.score).toBeLessThan(1);
  });

  it("closes at a data gap longer than 5 s and never bridges it", () => {
    const [a, b] = pair(
      40,
      scene((t) => t >= 5),
    );
    const cut = (xs: KinSample[]) =>
      xs.filter((s) => s.tsMs < T0 + 15_000 || s.tsMs >= T0 + 25_000);
    const r = detectPlaying(cut(a), cut(b));
    expect(r).toHaveLength(2);
    expect(r[0]?.endMs).toBeLessThanOrEqual(T0 + 14_000);
    expect(r[1]?.startMs).toBeGreaterThanOrEqual(T0 + 25_000);
  });

  it("honours custom settings", () => {
    const [a, b] = pair(
      40,
      scene((t) => t >= 10 && t < 14),
    );
    expect(detectPlaying(a, b, { minPlayMs: 1000 })).toHaveLength(1);
    const wide = pair(
      40,
      scene(() => true, 3, 4.5),
    );
    expect(detectPlaying(...wide)).toEqual([]);
    expect(detectPlaying(...wide, { closeBl: 6 })).toHaveLength(1);
  });
});

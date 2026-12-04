import { describe, expect, it } from "vitest";
import {
  bodyLength,
  centre,
  type KinSample,
  type PostureSample,
  sampleSpeeds,
  segmentActivity,
} from "../../src/activity/kinematics.js";

const T0 = 1_764_000_000_000;
const ASPECT = 16 / 9;
const BODY = bodyLength({ x: 0, y: 0, w: 0.1, h: 0.1 }, ASPECT); // 0.1778 in unit-height

/** One sample per second; speeds[i] in BL/s (moving right), null = derive from positions. */
function track(
  speeds: Array<number | null>,
  opts: { stationary?: (i: number) => boolean; derive?: boolean; startS?: number } = {},
): KinSample[] {
  let x = 0.1;
  const out: KinSample[] = [];
  speeds.forEach((v, i) => {
    out.push({
      tsMs: T0 + ((opts.startS ?? 0) + i) * 1000,
      x,
      y: 0.5,
      w: 0.1,
      h: 0.1,
      stationary: opts.stationary?.(i) ?? false,
      speed: opts.derive ? null : v,
    });
    x += ((v ?? 0) * BODY) / ASPECT; // distance travelled until the next sample (1 s)
  });
  return out;
}

const rep = (v: number, n: number) => Array.from({ length: n }, () => v);

describe("helpers", () => {
  it("computes centre and body length", () => {
    expect(centre({ x: 0.2, y: 0.4, w: 0.2, h: 0.1 })).toEqual({ x: 0.30000000000000004, y: 0.45 });
    expect(bodyLength({ x: 0, y: 0, w: 0.1, h: 0.1 }, 2)).toBeCloseTo(0.2);
    expect(bodyLength({ x: 0, y: 0, w: 0.01, h: 0.3 }, 2)).toBeCloseTo(0.3);
  });

  it("derives speeds from centre deltas when speed is null", () => {
    const s = track(rep(0.8, 5), { derive: true });
    for (const v of sampleSpeeds(s)) expect(v).toBeCloseTo(0.8, 5);
  });

  it("prefers stored speeds, falls back at the start and over gaps, 0 for a lone sample", () => {
    const s = track([1, 1, 1], { derive: true });
    s[0] = { ...(s[0] as KinSample), speed: 5 };
    expect(sampleSpeeds(s)[0]).toBe(5);
    expect(sampleSpeeds(s)[1]).toBeCloseTo(1, 5);
    expect(sampleSpeeds([{ ...(s[0] as KinSample), speed: null }])).toEqual([0]);
    const gap = [s[0] as KinSample, { ...(s[1] as KinSample), tsMs: T0 + 60_000, speed: null }];
    expect(sampleSpeeds(gap.map((x) => ({ ...x, speed: null })))).toEqual([0, 0]);
  });
});

describe("segmentActivity", () => {
  it("returns nothing without samples and nothing for one sample", () => {
    expect(segmentActivity([])).toEqual([]);
    expect(segmentActivity(track([1]))).toEqual([]);
  });

  it("walking 30 s at 0.8 BL/s is one walking segment", () => {
    const seg = segmentActivity(track(rep(0.8, 31)));
    expect(seg).toHaveLength(1);
    expect(seg[0]).toMatchObject({
      state: "walking",
      startMs: T0,
      endMs: T0 + 30_000,
      posture: null,
      samples: 31,
    });
    expect(seg[0]?.meanSpeed).toBeCloseTo(0.8);
  });

  it("derived speeds give the same result as stored speeds", () => {
    const stored = segmentActivity(track(rep(0.8, 31)));
    const derived = segmentActivity(track(rep(0.8, 31), { derive: true }));
    expect(derived.map((s) => [s.state, s.startMs, s.endMs])).toEqual(
      stored.map((s) => [s.state, s.startMs, s.endMs]),
    );
  });

  it("resting 60 s (stationary flag) is stationary with a posture from synthetic postures", () => {
    const samples = track(rep(0.9, 61), { stationary: () => true }); // flag wins over speed
    const postures: PostureSample[] = Array.from({ length: 30 }, (_, i) => ({
      tsMs: T0 + i * 2000,
      probs: { lying: 0.9, standing: 0.05 },
    }));
    const seg = segmentActivity(samples, postures);
    expect(seg).toHaveLength(1);
    expect(seg[0]).toMatchObject({ state: "stationary", posture: "lying", endMs: T0 + 60_000 });
  });

  it("ignores low-confidence postures, ties and out-of-segment postures", () => {
    const samples = track(rep(0, 20));
    const low: PostureSample[] = [0, 1, 2, 3].map((i) => ({
      tsMs: T0 + i * 1000,
      probs: { lying: 0.45, sitting: 0.4 },
    }));
    expect(segmentActivity(samples, low)[0]?.posture).toBeNull();
    const tie: PostureSample[] = [
      { tsMs: T0 + 1000, probs: { lying: 0.9 } },
      { tsMs: T0 + 2000, probs: { sitting: 0.9 } },
    ];
    expect(segmentActivity(samples, tie)[0]?.posture).toBeNull();
    const outside: PostureSample[] = [{ tsMs: T0 + 99_000, probs: { lying: 1 } }];
    expect(segmentActivity(samples, outside)[0]?.posture).toBeNull();
    const majority: PostureSample[] = [
      { tsMs: T0 + 1000, probs: { sitting: 0.8 } },
      { tsMs: T0 + 2000, probs: { sitting: 0.7 } },
      { tsMs: T0 + 3000, probs: { standing: 0.99 } },
    ];
    expect(segmentActivity(samples, majority)[0]?.posture).toBe("sitting");
  });

  it("never gives a posture to moving segments", () => {
    const postures: PostureSample[] = [{ tsMs: T0 + 5000, probs: { standing: 1 } }];
    expect(segmentActivity(track(rep(1, 20)), postures)[0]?.posture).toBeNull();
  });

  it("sprint at 3 BL/s is running", () => {
    const seg = segmentActivity(track(rep(3, 10)));
    expect(seg).toHaveLength(1);
    expect(seg[0]?.state).toBe("running");
  });

  it("splits a rest, a walk and a sprint into three ordered segments", () => {
    const speeds = [...rep(0, 10), ...rep(0.8, 10), ...rep(3, 10)];
    const seg = segmentActivity(track(speeds));
    expect(seg.map((s) => s.state)).toEqual(["stationary", "walking", "running"]);
    expect(seg[0]?.endMs).toBe(seg[1]?.startMs);
    expect(seg[1]?.endMs).toBe(seg[2]?.startMs);
    expect(seg[0]?.startMs).toBe(T0);
    expect(seg[2]?.endMs).toBe(T0 + 29_000);
  });

  it("does not create segments shorter than 3 s from noisy alternation", () => {
    const speeds = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.2 : 0.8));
    const seg = segmentActivity(track(speeds));
    for (const s of seg) expect(s.endMs - s.startMs).toBeGreaterThanOrEqual(3000);
    // A run of single spikes inside a long walk disappears.
    const spikes = rep(0.8, 30).map((v, i) => (i % 7 === 3 ? 3 : v));
    expect(segmentActivity(track(spikes)).map((s) => s.state)).toEqual(["walking"]);
  });

  it("a 2 s blip is absorbed, a 4 s run stays", () => {
    const blip = [...rep(0.8, 10), ...rep(3, 2), ...rep(0.8, 10)];
    expect(segmentActivity(track(blip)).map((s) => s.state)).toEqual(["walking"]);
    const run = [...rep(0.8, 10), ...rep(3, 5), ...rep(0.8, 10)];
    expect(segmentActivity(track(run)).map((s) => s.state)).toEqual([
      "walking",
      "running",
      "walking",
    ]);
  });

  it("hysteresis keeps a speed hovering at the threshold from flapping", () => {
    // Around walkSpeed 0.3: 0.31 / 0.29 alternate, all within +-10 %.
    const speeds = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 0.31 : 0.29));
    const seg = segmentActivity(track(speeds));
    expect(seg).toHaveLength(1);
    // Once walking (starts above 0.3), 0.28 does not leave, 0.26 does.
    expect(segmentActivity(track([...rep(0.6, 5), ...rep(0.28, 8)])).map((s) => s.state)).toEqual([
      "walking",
    ]);
    expect(segmentActivity(track([...rep(0.6, 5), ...rep(0.26, 8)])).map((s) => s.state)).toEqual([
      "walking",
      "stationary",
    ]);
  });

  it("splits at gaps over 5 s and never invents activity across them", () => {
    const a = track(rep(0.8, 10));
    const b = track(rep(0.8, 10), { startS: 40 });
    const seg = segmentActivity([...b, ...a]); // unsorted input
    expect(seg).toHaveLength(2);
    expect(seg[0]).toMatchObject({ startMs: T0, endMs: T0 + 9000 });
    expect(seg[1]).toMatchObject({ startMs: T0 + 40_000, endMs: T0 + 49_000 });
    // A gap of exactly 5 s is still bridged.
    const bridged = segmentActivity([...track(rep(0.8, 5)), ...track(rep(0.8, 5), { startS: 9 })]);
    expect(bridged).toHaveLength(1);
  });

  it("drops runs that are a single sample and keeps short but real runs", () => {
    const lone = [...track(rep(0.8, 10)), ...track([0.8], { startS: 60 })];
    expect(segmentActivity(lone)).toHaveLength(1);
    const short = segmentActivity(track(rep(0.8, 3))); // 2 s, no neighbour to merge into
    expect(short).toHaveLength(1);
    expect((short[0]?.endMs ?? 0) - (short[0]?.startMs ?? 0)).toBe(2000);
  });

  it("honours custom thresholds", () => {
    const seg = segmentActivity(track(rep(0.8, 10)), [], { walkSpeed: 1, runSpeed: 3 });
    expect(seg[0]?.state).toBe("stationary");
    const run = segmentActivity(track(rep(0.8, 10)), [], { walkSpeed: 0.1, runSpeed: 0.5 });
    expect(run[0]?.state).toBe("running");
  });
});

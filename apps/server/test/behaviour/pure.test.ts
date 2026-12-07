import { describe, expect, it } from "vitest";
import { headDown, poseStats } from "../../src/activity/derive.js";
import {
  floatsOfHalfBlob,
  fromHalf,
  halfBlob,
  keypointsOfBlob,
  poseBlob,
  toHalf,
} from "../../src/behaviour/codec.js";
import { classMetrics, predictionAt } from "../../src/behaviour/evaluation.js";
import { labelOfWindow } from "../../src/behaviour/labels.js";
import { deriveSegments } from "../../src/behaviour/segments.js";
import {
  assembleWindows,
  type BehaviourSampleRow,
  boxPose,
  parseWindowId,
  windowId,
} from "../../src/behaviour/windows.js";

const H = { enterScore: 0.7, enterWindows: 2, leaveScore: 0.5 };

function sample(tsMs: number, over: Partial<BehaviourSampleRow> = {}): BehaviourSampleRow {
  return {
    tsMs,
    x: 0.2,
    y: 0.3,
    w: 0.2,
    h: 0.1,
    speed: 0.1,
    stationary: true,
    posture: null,
    vector: new Float32Array([1, 0, 0]),
    pose: null,
    ...over,
  };
}

/** Samples every 500 ms from t0 (indexes in `skip` left out). */
function series(t0: number, n: number, skip: number[] = []): BehaviourSampleRow[] {
  const out: BehaviourSampleRow[] = [];
  for (let i = 0; i < n; i++) if (!skip.includes(i)) out.push(sample(t0 + i * 500 + 250));
  return out;
}

describe("behaviour codec", () => {
  it("round-trips half floats", () => {
    for (const v of [0, 1, -2.5, 0.5, 65504, -0.0001, 1e-7, 0.333]) {
      const back = fromHalf(toHalf(v));
      expect(Math.abs(back - v)).toBeLessThanOrEqual(Math.max(1e-7, Math.abs(v) * 1e-3));
    }
    expect(fromHalf(toHalf(1e6))).toBe(Number.POSITIVE_INFINITY);
    expect(Number.isNaN(fromHalf(toHalf(Number.NaN)))).toBe(true);
    const v = new Float32Array([0.1, -0.2, 0.30000001, 0.4]);
    const blob = halfBlob(v);
    expect(blob.byteLength).toBe(8);
    const back = floatsOfHalfBlob(blob);
    for (let i = 0; i < v.length; i++) expect(back[i]).toBeCloseTo(v[i] as number, 3);
    // f16 -> float -> f16 is exact (the export re-encodes stored vectors).
    expect(halfBlob(back).equals(blob)).toBe(true);
  });

  it("stores poses as 17 x 3 f32 and refuses other lengths", () => {
    const kp = Array.from({ length: 17 }, (_, k) => [k / 20, 0.5, 2] as [number, number, number]);
    const blob = poseBlob(kp) as Buffer;
    expect(blob.byteLength).toBe(204);
    const back = keypointsOfBlob(blob);
    expect(back?.[3]?.[0]).toBeCloseTo(0.15, 6);
    expect(back?.[3]?.[2]).toBe(1); // clamped
    expect(poseBlob(kp.slice(1))).toBeNull();
    expect(keypointsOfBlob(Buffer.alloc(10))).toBeNull();
  });
});

describe("behaviour windows", () => {
  it("assembles 6-step windows on a 1 s grid with one missing step allowed", () => {
    const windows = assembleWindows(series(10_000, 12));
    // Samples span [10 250, 15 750]: full windows start at 10 000 .. 13 000; 9 000 and 14 000
    // would miss two steps.
    expect(windows.map((w) => w.startMs)).toEqual([10_000, 11_000, 12_000, 13_000]);
    const full = windows[0];
    expect(full?.endMs).toBe(13_000);
    expect(windows.every((w) => w.steps.length === 6)).toBe(true);
    // Half a step later, the first and the last window have 5 steps.
    const later = assembleWindows(series(10_500, 12));
    expect(later.map((w) => [w.startMs, w.steps.length])).toEqual([
      [10_000, 5],
      [11_000, 6],
      [12_000, 6],
      [13_000, 6],
      [14_000, 5],
    ]);
    expect(full?.steps.map((s) => s.tMs)).toEqual([10_250, 10_750, 11_250, 11_750, 12_250, 12_750]);
  });

  it("refuses windows with two missing steps or a gap above the tolerance", () => {
    // Index 4 and 5 missing: a 1.5 s gap.
    const windows = assembleWindows(series(10_000, 12, [4, 5]));
    for (const w of windows) {
      expect(w.steps.length).toBeGreaterThanOrEqual(5);
      const ts = w.steps.map((s) => s.tMs);
      for (let i = 1; i < ts.length; i++) {
        expect((ts[i] as number) - (ts[i - 1] as number)).toBeLessThanOrEqual(1250);
      }
    }
    expect(windows.some((w) => w.startMs <= 12_000 && w.endMs >= 13_000)).toBe(false);
    // One missing step inside: still a window.
    expect(assembleWindows(series(10_000, 6, [2])).map((w) => w.steps.length)).toEqual([5]);
  });

  it("computes the kinematics and the box-normalised pose of the trainer", () => {
    const pose = Array.from({ length: 17 }, () => [0.3, 0.35, 0.9] as [number, number, number]);
    const rows = [
      sample(10_250, { posture: { lying: 0.1, sitting: 0.2, standing: 0.6, other: 0.1 } }),
      sample(10_750, { y: 0.32, h: 0.11, pose, speed: null }),
      ...series(11_000, 4),
    ];
    const [w] = assembleWindows(rows, undefined, { fromMs: 10_000, toMs: 13_000 });
    expect(w?.steps).toHaveLength(6);
    const [a, b] = w?.steps ?? [];
    expect(a?.kinematics).toEqual([0.1, 2, 0, 0, 0.1, 0.2, 0.6, 0.1]);
    expect(a?.pose).toBeNull();
    // Speed derived from the boxes (null in the row), dy of the centre, height change.
    expect(b?.kinematics[0]).toBeGreaterThanOrEqual(0);
    expect(b?.kinematics[1]).toBeCloseTo(0.2 / 0.11, 6);
    expect(b?.kinematics[2]).toBeCloseTo(0.32 + 0.055 - 0.35, 6);
    expect(b?.kinematics[3]).toBeCloseTo(0.1, 6);
    expect(b?.kinematics.slice(4)).toEqual([0, 0, 0, 0]);
    expect(b?.pose?.[0]?.[0]).toBeCloseTo(0.5, 6);
    expect(b?.pose?.[0]?.[1]).toBeCloseTo(0.03 / 0.11, 5);
    expect(boxPose({ x: 0, y: 0, w: 0, h: 0.1, pose })).toBeNull();
  });

  it("uses stable window ids", () => {
    expect(windowId(12, 34_000)).toBe("12:34000");
    expect(parseWindowId("12:34000")).toEqual({ trackId: 12, startMs: 34_000 });
    expect(parseWindowId("x:1")).toBeNull();
  });
});

describe("behaviour segments", () => {
  const w = (startMs: number, eating: number) => ({
    startMs,
    endMs: startMs + 3000,
    scores: { eating, other: 1 - eating },
  });

  it("enters after enterWindows windows and leaves below leaveScore", () => {
    const segs = deriveSegments([w(0, 0.8), w(1000, 0.75), w(2000, 0.6), w(3000, 0.4)], H);
    expect(segs).toEqual([
      { kind: "eating", startMs: 0, endMs: 5000, confidence: expect.any(Number) },
    ]);
    expect(segs[0]?.confidence).toBeCloseTo((0.8 + 0.75 + 0.6) / 3, 6);
  });

  it("needs consecutive windows and closes at a gap", () => {
    expect(deriveSegments([w(0, 0.9), w(1000, 0.3), w(2000, 0.9)], H)).toEqual([]);
    const segs = deriveSegments([w(0, 0.9), w(1000, 0.9), w(5000, 0.9), w(6000, 0.9)], H);
    expect(segs.map((s) => [s.startMs, s.endMs])).toEqual([
      [0, 4000],
      [5000, 9000],
    ]);
  });
});

describe("behaviour labels and evaluation", () => {
  it("takes the label covering the window's middle", () => {
    const spans = [
      { startMs: 0, endMs: 1400, label: "eating" as const },
      { startMs: 1400, endMs: 9000, label: "digging" as const },
    ];
    expect(labelOfWindow(spans, { startMs: 0, endMs: 3000 })).toBe("digging");
    expect(labelOfWindow(spans, { startMs: 9000, endMs: 12_000 })).toBeNull();
  });

  it("computes precision, recall and F1 per behaviour", () => {
    const m = classMetrics([
      { truth: "eating", predicted: "eating" },
      { truth: "eating", predicted: "other" },
      { truth: "other", predicted: "eating" },
      { truth: "digging", predicted: "digging" },
    ]);
    expect(m.find((c) => c.kind === "eating")).toEqual({
      kind: "eating",
      precision: 0.5,
      recall: 0.5,
      f1: 0.5,
      support: 2,
    });
    expect(m.find((c) => c.kind === "digging")).toMatchObject({ precision: 1, recall: 1, f1: 1 });
    expect(m.find((c) => c.kind === "toileting")).toMatchObject({
      precision: null,
      recall: null,
      f1: null,
      support: 0,
    });
    expect(
      predictionAt(
        [
          { kind: "eating", startMs: 0, endMs: 5000, confidence: 0.7 },
          { kind: "digging", startMs: 0, endMs: 5000, confidence: 0.9 },
        ],
        1000,
      ),
    ).toBe("digging");
    expect(predictionAt([], 1000)).toBe("other");
  });
});

describe("pose activity features", () => {
  const pose = (noseY: number, score = 0.9) =>
    Array.from(
      { length: 17 },
      (_, k) => [0.5, k === 2 ? noseY : 0.5, k === 2 ? score : 0.9] as [number, number, number],
    );

  it("tells head down from the nose and the withers line", () => {
    expect(headDown(pose(0.7))).toBe(true);
    expect(headDown(pose(0.3))).toBe(false);
    expect(headDown(pose(0.7, 0.1))).toBeNull();
  });

  it("computes head_down_ratio and pose_coverage over a segment", () => {
    const rows = [
      { tsMs: 0, pose: pose(0.7) },
      { tsMs: 1000, pose: pose(0.3) },
      { tsMs: 2000, pose: null },
      { tsMs: 3000, pose: pose(0.7, 0.1) },
      { tsMs: 9000, pose: pose(0.7) },
    ];
    expect(poseStats(rows, 0, 3000)).toEqual({ headDownRatio: 0.5, poseCoverage: 0.5 });
    expect(poseStats(rows, 2000, 2500)).toEqual({ headDownRatio: null, poseCoverage: 0 });
    expect(poseStats(rows, 5000, 6000)).toEqual({ headDownRatio: null, poseCoverage: null });
  });
});

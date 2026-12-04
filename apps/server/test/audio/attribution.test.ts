import { describe, expect, it } from "vitest";
import {
  attribute,
  sharedFraction,
  type TrackCandidate,
  trackOverlap,
  withinWindow,
} from "../../src/audio/attribution.js";

const T0 = 1_764_000_000_000;
const EP = { cameraId: "fake-1", startMs: T0, endMs: T0 + 4000 };
const W = 5000;

function track(trackId: number, cameraId: string, start: number, end: number): TrackCandidate {
  return { trackId, cameraId, startMs: T0 + start, endMs: T0 + end };
}

describe("trackOverlap", () => {
  it("pads the track by 1 s and divides by the episode (at least 1 s)", () => {
    expect(trackOverlap(EP, track(1, "fake-1", -10_000, 10_000))).toBe(1);
    expect(trackOverlap(EP, track(1, "fake-1", 3000, 9000))).toBe(0.5); // from 2 s to 4 s
    expect(trackOverlap(EP, track(1, "fake-1", -5000, -1000))).toBe(0); // padded end touches
    expect(trackOverlap(EP, track(1, "fake-1", 7000, 9000))).toBe(0);
    // A zero-length episode counts as 1 s.
    const point = { startMs: T0, endMs: T0 };
    expect(trackOverlap(point, track(1, "fake-1", 0, 0))).toBe(0);
    expect(trackOverlap({ startMs: T0, endMs: T0 + 500 }, track(1, "fake-1", 0, 0))).toBe(0.5);
  });
});

describe("withinWindow", () => {
  it("widens the track by the window on both sides", () => {
    expect(withinWindow(EP, track(1, "fake-1", 9000, 12_000), W)).toBe(true);
    expect(withinWindow(EP, track(1, "fake-1", 9001, 12_000), W)).toBe(false);
    expect(withinWindow(EP, track(1, "fake-1", -20_000, -5000), W)).toBe(true);
    expect(withinWindow(EP, track(1, "fake-1", -20_000, -5001), W)).toBe(false);
  });
});

describe("attribute", () => {
  it("is visible to the same-camera track with the largest overlap", () => {
    const result = attribute(
      EP,
      [track(1, "fake-1", 3000, 9000), track(2, "fake-1", -10_000, 10_000)],
      W,
    );
    // Two same-camera candidates: min(0.9, 0.6 + 0.3) / sqrt(2).
    expect(result).toEqual({
      attribution: "visible",
      trackId: 2,
      confidence: Math.round((0.9 / Math.SQRT2) * 1e6) / 1e6,
      candidates: 2,
    });
    const one = attribute(EP, [track(5, "fake-1", 3000, 9000), track(6, "fake-2", 0, 4000)], W);
    expect(one).toEqual({ attribution: "visible", trackId: 5, confidence: 0.75, candidates: 2 });
  });

  it("breaks overlap ties by the lower track id", () => {
    const result = attribute(
      EP,
      [track(9, "fake-1", -9000, 9000), track(4, "fake-1", -8000, 8000)],
      W,
    );
    expect(result.trackId).toBe(4);
  });

  it("is other_camera when only another camera saw a dog", () => {
    expect(attribute(EP, [track(3, "fake-2", 2000, 9000)], W)).toEqual({
      attribution: "other_camera",
      trackId: 3,
      confidence: 0.225, // 0.3 · (3 s of 4 s)
      candidates: 1,
    });
  });

  it("is unattributed without a dog track in the window", () => {
    expect(attribute(EP, [track(3, "fake-1", 20_000, 30_000)], W)).toEqual({
      attribution: "unattributed",
      trackId: null,
      confidence: 0,
      candidates: 0,
    });
    expect(attribute(EP, [], W).attribution).toBe("unattributed");
  });

  it("a same-camera track within the window but outside the pad still makes it visible", () => {
    const result = attribute(EP, [track(1, "fake-1", 7000, 9000)], W);
    expect(result).toEqual({ attribution: "visible", trackId: 1, confidence: 0.6, candidates: 1 });
  });
});

describe("sharedFraction", () => {
  it("measures the common part against the shorter interval", () => {
    expect(sharedFraction({ startMs: 0, endMs: 4000 }, { startMs: 1000, endMs: 3000 })).toBe(1);
    expect(sharedFraction({ startMs: 0, endMs: 4000 }, { startMs: 3000, endMs: 7000 })).toBe(0.25);
    expect(sharedFraction({ startMs: 0, endMs: 1000 }, { startMs: 2000, endMs: 3000 })).toBe(0);
    expect(sharedFraction({ startMs: 500, endMs: 500 }, { startMs: 0, endMs: 1000 })).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import {
  atLeast,
  bridge,
  clip,
  type Interval,
  intersect,
  longestRun,
  normalize,
  overlapMs,
  subtract,
  totalMs,
  union,
} from "../../src/stats/intervals.js";

const iv = (start: number, end: number): Interval => ({ start, end });

describe("normalize and union", () => {
  it("sorts, drops empty and non-finite ranges, merges overlapping and touching ones", () => {
    expect(
      normalize([iv(10, 20), iv(0, 5), iv(5, 7), iv(15, 25), iv(30, 30), iv(40, 35), iv(NaN, 50)]),
    ).toEqual([iv(0, 7), iv(10, 25)]);
    expect(normalize([])).toEqual([]);
  });

  it("does not mutate its input", () => {
    const input = [iv(0, 10), iv(5, 20)];
    normalize(input);
    expect(input).toEqual([iv(0, 10), iv(5, 20)]);
  });

  it("unions several lists", () => {
    expect(union([iv(0, 10)], [iv(20, 30)], [iv(5, 25)])).toEqual([iv(0, 30)]);
    expect(union()).toEqual([]);
  });
});

describe("intersect, subtract, clip", () => {
  const a = [iv(0, 10), iv(20, 30), iv(40, 50)];
  const b = [iv(5, 25), iv(45, 60)];

  it("intersects", () => {
    expect(intersect(a, b)).toEqual([iv(5, 10), iv(20, 25), iv(45, 50)]);
    expect(intersect(a, [])).toEqual([]);
    expect(intersect([iv(0, 5)], [iv(5, 10)])).toEqual([]);
  });

  it("subtracts", () => {
    expect(subtract(a, b)).toEqual([iv(0, 5), iv(25, 30), iv(40, 45)]);
    expect(subtract([iv(0, 100)], [iv(10, 20), iv(30, 40)])).toEqual([
      iv(0, 10),
      iv(20, 30),
      iv(40, 100),
    ]);
    expect(subtract([iv(0, 10)], [iv(-5, 15)])).toEqual([]);
    expect(subtract([iv(0, 10)], [])).toEqual([iv(0, 10)]);
  });

  it("clips and measures", () => {
    expect(clip(a, 8, 45)).toEqual([iv(8, 10), iv(20, 30), iv(40, 45)]);
    expect(totalMs([iv(0, 10), iv(5, 15)])).toBe(15);
    expect(overlapMs(a, 8, 45)).toBe(17);
  });

  it("intersect + subtract partition a list", () => {
    expect(totalMs(intersect(a, b)) + totalMs(subtract(a, b))).toBe(totalMs(a));
  });
});

describe("bridge and longestRun", () => {
  it("fills gaps up to the limit (inclusive)", () => {
    const rests = [iv(0, 100), iv(160, 200), iv(261, 300)];
    expect(bridge(rests, 60)).toEqual([iv(0, 200), iv(261, 300)]);
    expect(bridge(rests, 61)).toEqual([iv(0, 300)]);
    expect(bridge(rests, 0)).toEqual(rests);
  });

  it("finds the longest bridged run, earliest on a tie", () => {
    const rests = [iv(0, 100), iv(150, 200), iv(1000, 1150)];
    expect(longestRun(rests, 60)).toEqual(iv(0, 200));
    expect(longestRun(rests)).toEqual(iv(1000, 1150));
    expect(longestRun([iv(0, 10), iv(20, 30)])).toEqual(iv(0, 10));
    expect(longestRun([])).toBeNull();
  });
});

describe("atLeast", () => {
  const dogA = [iv(0, 100), iv(200, 300)];
  const dogB = [iv(50, 250)];
  const dogC = [iv(90, 210)];

  it("finds where two or more lists overlap", () => {
    expect(atLeast([dogA, dogB], 2)).toEqual([iv(50, 100), iv(200, 250)]);
    expect(atLeast([dogA, dogB, dogC], 2)).toEqual([iv(50, 250)]);
    expect(atLeast([dogA, dogB, dogC], 3)).toEqual([iv(90, 100), iv(200, 210)]);
    expect(atLeast([dogA, dogB], 1)).toEqual(union(dogA, dogB));
  });

  it("never counts one list twice and treats touching ends as no overlap", () => {
    expect(atLeast([[iv(0, 10), iv(5, 15)]], 2)).toEqual([]);
    expect(atLeast([[iv(0, 5)], [iv(5, 10)]], 2)).toEqual([]);
    expect(() => atLeast([dogA], 0)).toThrow(RangeError);
  });
});

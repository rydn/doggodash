import { describe, expect, it } from "vitest";
import { CLOCK_DIGITS, clockFilters, DIGIT_SEGMENTS, segmentExpr } from "../src/clock.js";

/** Evaluates the subset of ffmpeg's expression language the clock uses. */
function evalExpr(expr: string, t: number): number {
  const fns: Record<string, (...a: number[]) => number> = {
    mod: (a = 0, b = 1) => a - Math.floor(a / b) * b,
    floor: (a = 0) => Math.floor(a),
    eq: (a = 0, b = 0) => (a === b ? 1 : 0),
    not: (a = 0) => (a === 0 ? 1 : 0),
  };
  let pos = 0;
  const peek = () => expr[pos];
  const parseSum = (): number => {
    let v = parseProduct();
    while (peek() === "+") {
      pos++;
      v += parseProduct();
    }
    return v;
  };
  const parseProduct = (): number => {
    let v = parseAtom();
    while (peek() === "*" || peek() === "/") {
      const op = expr[pos++];
      const r = parseAtom();
      v = op === "*" ? v * r : v / r;
    }
    return v;
  };
  const parseAtom = (): number => {
    const num = /^\d+(\.\d+)?/.exec(expr.slice(pos));
    if (num) {
      pos += num[0].length;
      return Number(num[0]);
    }
    const name = /^[a-z]+/.exec(expr.slice(pos))?.[0];
    if (!name) throw new Error(`bad expression at ${pos}: ${expr}`);
    pos += name.length;
    if (name === "t") return t;
    const fn = fns[name];
    if (!fn || peek() !== "(") throw new Error(`unknown ${name}`);
    pos++;
    const args = [parseSum()];
    while (peek() === ",") {
      pos++;
      args.push(parseSum());
    }
    pos++; // ")"
    return fn(...args);
  };
  return parseSum();
}

describe("seven-segment clock", () => {
  it("has the standard segment table", () => {
    const counts = Object.values(DIGIT_SEGMENTS).map((s) => s.length);
    expect(counts).toEqual([6, 2, 5, 5, 4, 5, 6, 3, 7, 6]);
  });

  it("lights exactly the digit's segments", () => {
    for (let d = 0; d <= 9; d++) {
      for (const s of "abcdefg") {
        const lit = evalExpr(segmentExpr(s, String(d)), 0) !== 0;
        expect(lit, `digit ${d} segment ${s}`).toBe(DIGIT_SEGMENTS[d]?.includes(s));
      }
    }
  });

  it("derives HH MM SS t digits of UTC wall-clock time", () => {
    const t = Date.UTC(2026, 11, 3, 21, 47, 36, 400) / 1000;
    expect(CLOCK_DIGITS.map((e) => evalExpr(e, t))).toEqual([2, 1, 4, 7, 3, 6, 4]);
    const midnight = Date.UTC(2026, 11, 4, 0, 0, 0, 0) / 1000;
    expect(CLOCK_DIGITS.map((e) => evalExpr(e, midnight))).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it("emits one background box, 49 segments and the separators", () => {
    const filters = clockFilters(1620).split(/,(?=drawbox)/);
    expect(filters).toHaveLength(1 + 7 * 7 + 2 * 2 + 1);
    expect(filters.every((f) => f.startsWith("drawbox=x="))).toBe(true);
    // Expressions are quoted so their commas do not split the filter graph.
    expect(filters.filter((f) => f.includes(":enable='"))).toHaveLength(49);
  });
});

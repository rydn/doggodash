import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  accumulateHeat,
  createHeatGrid,
  decodeHeat,
  encodeHeat,
  HEAT_CELLS,
  HEAT_COLS,
  HEAT_ROWS,
  heatCellIndex,
  heatTotal,
  maxCell,
  sumHeat,
} from "../../src/stats/heat-codec.js";

describe("cell index", () => {
  it("uses the ground point (bottom centre) of the box", () => {
    // Ground point (0.5, 0.5): column 32, row 18.
    expect(heatCellIndex({ x: 0.4, y: 0.3, w: 0.2, h: 0.2 })).toBe(18 * HEAT_COLS + 32);
    expect(heatCellIndex({ x: 0, y: 0, w: 0, h: 0 })).toBe(0);
  });

  it("clamps the bottom and right edges into the last cell and rejects NaN", () => {
    expect(heatCellIndex({ x: 0.9, y: 0.5, w: 0.2, h: 0.5 })).toBe(HEAT_CELLS - 1);
    expect(heatCellIndex({ x: -0.5, y: -0.5, w: 0.1, h: 0.1 })).toBe(0);
    expect(heatCellIndex({ x: Number.NaN, y: 0, w: 0.1, h: 0.1 })).toBeNull();
  });

  it("supports other grid sizes", () => {
    expect(heatCellIndex({ x: 0.7, y: 0.7, w: 0, h: 0 }, 4, 2)).toBe(1 * 4 + 2);
  });
});

describe("accumulate", () => {
  it("adds one per 1 Hz sample, or a weight", () => {
    const g = createHeatGrid();
    const box = { x: 0.1, y: 0.1, w: 0.1, h: 0.1 };
    for (let i = 0; i < 5; i++) accumulateHeat(g, box);
    expect(accumulateHeat(g, box, 10)).toBe(true);
    expect(accumulateHeat(g, { ...box, x: Number.NaN })).toBe(false);
    expect(accumulateHeat(g, box, 0)).toBe(false);
    expect(heatTotal(g)).toBe(15);
    expect(maxCell(g)).toBe(15);
  });

  it("saturates instead of wrapping", () => {
    const g = createHeatGrid();
    const box = { x: 0, y: 0, w: 0, h: 0 };
    accumulateHeat(g, box, 0xffff_fff0);
    accumulateHeat(g, box, 100);
    expect(g[0]).toBe(0xffff_ffff);
  });

  it("rejects a grid of the wrong size", () => {
    expect(() => accumulateHeat(new Uint32Array(10), { x: 0, y: 0, w: 0, h: 0 })).toThrow(
      RangeError,
    );
  });
});

describe("encode / decode", () => {
  it("round-trips a synthetic grid and compresses an empty one well", () => {
    const g = createHeatGrid();
    for (let i = 0; i < HEAT_CELLS; i += 7) g[i] = (i * 2_654_435_761) >>> 0;
    const blob = encodeHeat(g);
    expect(decodeHeat(blob)).toEqual(g);
    expect(encodeHeat(createHeatGrid()).length).toBeLessThan(64);
  });

  it("stores little-endian uint32 cells", () => {
    const g = createHeatGrid(4);
    g[0] = 0x0102_0304;
    const decoded = decodeHeat(encodeHeat(g), 2, 2);
    expect(decoded[0]).toBe(0x0102_0304);
    const raw = Buffer.from([4, 3, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(decodeHeat(deflateRawSync(raw), 2, 2)[0]).toBe(0x0102_0304);
  });

  it("rejects blobs of the wrong size or corrupt data", () => {
    expect(() => decodeHeat(deflateRawSync(Buffer.alloc(10)))).toThrow(/expected/);
    expect(() => decodeHeat(deflateRawSync(Buffer.alloc(HEAT_CELLS * 4 + 4)))).toThrow();
    expect(() => decodeHeat(Buffer.from("not deflate data"))).toThrow();
  });
});

describe("sum", () => {
  it("sums days cell-wise without uint32 wrap", () => {
    const a = createHeatGrid();
    const b = createHeatGrid();
    a[5] = 0xffff_ffff;
    b[5] = 1;
    b[HEAT_CELLS - 1] = 3;
    const s = sumHeat([a, b]);
    expect(s).toHaveLength(HEAT_ROWS * HEAT_COLS);
    expect(s[5]).toBe(0x1_0000_0000);
    expect(s[HEAT_CELLS - 1]).toBe(3);
    expect(sumHeat([])).toEqual(new Array(HEAT_CELLS).fill(0));
    expect(() => sumHeat([new Uint32Array(3)])).toThrow(RangeError);
  });
});

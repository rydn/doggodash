// Pure heat grid helpers for heat_grid (design-2): a 64 x 36 grid of uint32 sample-seconds,
// stored as little-endian bytes raw-deflated with node:zlib. No DB, no services.

import { deflateRawSync, inflateRawSync } from "node:zlib";

export const HEAT_COLS = 64;
export const HEAT_ROWS = 36;
export const HEAT_CELLS = HEAT_COLS * HEAT_ROWS;
const UINT32_MAX = 0xffff_ffff;

/** Unit-space box, (x, y) the top-left corner. */
export interface HeatBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function createHeatGrid(cells = HEAT_CELLS): Uint32Array {
  return new Uint32Array(cells);
}

function unitClamp(v: number): number {
  // [0, 1): a ground point on the bottom edge lands in the last row, not past it.
  return Math.min(Math.max(v, 0), 1 - Number.EPSILON);
}

/**
 * Cell index of a box's ground point (x + w/2, y + h), clamped to [0, 1); null when the box
 * has a non-finite coordinate.
 */
export function heatCellIndex(box: HeatBox, cols = HEAT_COLS, rows = HEAT_ROWS): number | null {
  const gx = box.x + box.w / 2;
  const gy = box.y + box.h;
  if (!Number.isFinite(gx) || !Number.isFinite(gy)) return null;
  const col = Math.floor(unitClamp(gx) * cols);
  const row = Math.floor(unitClamp(gy) * rows);
  return row * cols + col;
}

/** Adds weight (default 1 = one 1 Hz sample) to the box's cell; returns false when skipped. */
export function accumulateHeat(
  grid: Uint32Array,
  box: HeatBox,
  weight = 1,
  cols = HEAT_COLS,
  rows = HEAT_ROWS,
): boolean {
  if (grid.length !== cols * rows) throw new RangeError("grid size does not match cols x rows");
  const i = heatCellIndex(box, cols, rows);
  if (i === null || !(weight > 0)) return false;
  grid[i] = Math.min(UINT32_MAX, (grid[i] ?? 0) + Math.round(weight));
  return true;
}

/** Sum of every cell. */
export function heatTotal(grid: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < grid.length; i++) sum += grid[i] ?? 0;
  return sum;
}

/** Little-endian uint32 bytes, raw-deflated: the heat_grid.cells BLOB. */
export function encodeHeat(grid: Uint32Array): Buffer {
  const bytes = Buffer.alloc(grid.length * 4);
  for (let i = 0; i < grid.length; i++) bytes.writeUInt32LE(grid[i] ?? 0, i * 4);
  return deflateRawSync(bytes);
}

/** Inverse of encodeHeat. Throws when the blob does not inflate to exactly cols x rows cells. */
export function decodeHeat(blob: Uint8Array, cols = HEAT_COLS, rows = HEAT_ROWS): Uint32Array {
  const expected = cols * rows * 4;
  // maxOutputLength bounds a corrupt or hostile blob; one byte of slack detects "too long".
  const bytes = inflateRawSync(blob, { maxOutputLength: expected + 1 });
  if (bytes.length !== expected) {
    throw new RangeError(`heat blob has ${bytes.length} bytes, expected ${expected}`);
  }
  const grid = new Uint32Array(cols * rows);
  for (let i = 0; i < grid.length; i++) grid[i] = bytes.readUInt32LE(i * 4);
  return grid;
}

/** Cell-wise sum of grids as plain numbers (no uint32 wrap), for range queries. */
export function sumHeat(grids: readonly ArrayLike<number>[], cells = HEAT_CELLS): number[] {
  const out = new Array<number>(cells).fill(0);
  for (const g of grids) {
    if (g.length !== cells) throw new RangeError("grid size mismatch");
    for (let i = 0; i < cells; i++) out[i] = (out[i] ?? 0) + (g[i] ?? 0);
  }
  return out;
}

export function maxCell(grid: ArrayLike<number>): number {
  let max = 0;
  for (let i = 0; i < grid.length; i++) max = Math.max(max, grid[i] ?? 0);
  return max;
}

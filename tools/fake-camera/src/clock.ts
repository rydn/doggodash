// A burned-in UTC clock (HH:MM:SS.t) drawn with seven-segment drawbox filters.
// Homebrew's ffmpeg is built without libfreetype, so drawtext is not available; drawbox with a
// timeline `enable` expression is. The filter graph shifts frame timestamps to Unix time first
// (setpts with RTCSTART), so `t` inside the expressions is wall-clock seconds.

/** Segments a-g lit for each digit 0-9 (a top, b top right, c bottom right, d bottom,
 * e bottom left, f top left, g middle). */
export const DIGIT_SEGMENTS: Record<number, string> = {
  0: "abcdef",
  1: "bc",
  2: "abdeg",
  3: "abcdg",
  4: "bcfg",
  5: "acdfg",
  6: "acdefg",
  7: "abc",
  8: "abcdefg",
  9: "abcdfg",
};

const SEGMENTS = ["a", "b", "c", "d", "e", "f", "g"] as const;

/** ffmpeg expressions of each clock digit as a function of t (Unix seconds, UTC). */
export const CLOCK_DIGITS: readonly string[] = [
  "floor(mod(t,86400)/36000)", // hours, tens
  "mod(floor(mod(t,86400)/3600),10)", // hours, ones
  "floor(mod(t,3600)/600)", // minutes, tens
  "mod(floor(mod(t,3600)/60),10)", // minutes, ones
  "floor(mod(t,60)/10)", // seconds, tens
  "mod(floor(t),10)", // seconds, ones
  "mod(floor(t*10),10)", // tenths
];

/** Expression that is non-zero when `segment` is lit for the digit `digitExpr`. */
export function segmentExpr(segment: string, digitExpr: string): string {
  const on: number[] = [];
  const off: number[] = [];
  for (let d = 0; d <= 9; d++) (DIGIT_SEGMENTS[d]?.includes(segment) ? on : off).push(d);
  // The shorter list keeps the expression small; eq() terms are mutually exclusive.
  if (on.length <= off.length) return on.map((d) => `eq(${digitExpr},${d})`).join("+");
  return `not(${off.map((d) => `eq(${digitExpr},${d})`).join("+")})`;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  enable?: string;
  color?: string;
}

function drawbox(b: Box): string {
  const color = b.color ?? "white";
  const enable = b.enable === undefined ? "" : `:enable='${b.enable}'`;
  return `drawbox=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}:color=${color}:t=fill${enable}`;
}

/** Layout: digit height in pixels for a frame of `height` lines (about 6 % of it). */
export function clockDigitHeight(height: number): number {
  return Math.max(16, Math.round((height * 0.06) / 2) * 2);
}

/**
 * drawbox filters (comma-joined) drawing HH:MM:SS.t in the top-left corner.
 * Must run after a setpts that makes `t` Unix seconds.
 */
export function clockFilters(height: number): string {
  const dh = clockDigitHeight(height);
  const dw = dh / 2;
  const th = Math.max(2, Math.round(dh / 8));
  const gap = Math.max(2, Math.round(dw / 3));
  const margin = gap * 2;
  const x0 = margin * 2;
  const y0 = margin * 2;
  const boxes: Box[] = [];
  let x = x0 + margin;
  const y = y0 + margin;
  const layout = ["d", "d", ":", "d", "d", ":", "d", "d", ".", "d"];
  let digit = 0;
  for (const item of layout) {
    if (item === ":") {
      boxes.push({ x, y: y + Math.round(dh * 0.3) - th, w: th, h: th });
      boxes.push({ x, y: y + Math.round(dh * 0.7), w: th, h: th });
      x += th + gap;
      continue;
    }
    if (item === ".") {
      boxes.push({ x, y: y + dh - th, w: th, h: th });
      x += th + gap;
      continue;
    }
    const expr = CLOCK_DIGITS[digit++] ?? "0";
    const half = dh / 2;
    const seg: Record<(typeof SEGMENTS)[number], Box> = {
      a: { x, y, w: dw, h: th },
      b: { x: x + dw - th, y, w: th, h: half },
      c: { x: x + dw - th, y: y + half, w: th, h: half },
      d: { x, y: y + dh - th, w: dw, h: th },
      e: { x, y: y + half, w: th, h: half },
      f: { x, y, w: th, h: half },
      g: { x, y: y + half - Math.floor(th / 2), w: dw, h: th },
    };
    for (const s of SEGMENTS) boxes.push({ ...seg[s], enable: segmentExpr(s, expr) });
    x += dw + gap;
  }
  const background: Box = {
    x: x0,
    y: y0,
    w: x - gap + margin - x0,
    h: dh + 2 * margin,
    color: "black@0.7",
  };
  return [background, ...boxes].map(drawbox).join(",");
}

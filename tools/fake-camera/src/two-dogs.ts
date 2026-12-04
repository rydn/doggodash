// The "two-dogs" scene (phase 4, identity and activity): two dogs on the lawn, so identity and
// activity code can be tested without a human labelling anything.
//
// Both dogs are the same public-domain photo (fixtures.ts, Wikimedia Commons). Dog A is the photo
// as it is; dog B is the same photo mirrored and recoloured (hflip, hue +180 degrees at 0.7 of the
// saturation: a blue-grey dog) so RF-DETR still sees a dog but the colour statistics differ
// strongly. `apps/server/test/real/two-dogs-check.py` checks offline that RF-DETR N finds both,
// in colour and in greyscale (IR).
//
// The cycle is 60 s, aligned to wall-clock time (Unix seconds modulo the cycle), like dog-walk, so
// the main and sub streams agree and a test can tell from the clock where each dog is
// (twoDogsAt). Positions are the dog's centre as a fraction of the frame width; dogs walk along
// the lawn near the bottom edge. BODY_LENGTH (BL) is a dog's box width as a fraction of the frame
// width; speeds are in BL/s.
//
//   0-10 s   enter: both walk in from opposite sides in 0-4 s (0.44 BL/s), then stand in place
//            until 10 s, A on the left of the middle, B on the right (a gap of 1.25 BL)
//   10-22 s  play: A and B oscillate in opposite phase, +-0.6 BL at 1.25 Hz (15 whole cycles, so
//            both end where they started), mean centre distance 2.25 BL, so the boxes never
//            touch; the relative speed peaks at 9.4 BL/s
//   22-40 s  rest: A rests at its play position (centre-left). B walks right at 0.35 BL/s and
//            leaves the frame at about 27 s, is away until 34 s, and walks back in from the right
//            at 0.35 BL/s (it is at 0.67 W at 40 s). A walk across the whole frame at walking
//            speed is shorter than the 18 s of this phase, hence the leave and return.
//   40-50 s  run: both run (2.6 BL/s) back and forth, A in the left third, B in the right third
//            (the boxes never touch), then run out of the frame at the sides
//   50-60 s  absent: both gone (their tracks end)

/** Seconds into the cycle at which each phase starts; the cycle is TWO_DOGS.cycleS long. */
export const TWO_DOGS = {
  enterS: 0,
  /** Both are in place by this time (the walk-in takes `walkInS`). */
  settledS: 4,
  playS: 10,
  restS: 22,
  runS: 40,
  absentS: 50,
  cycleS: 60,
  /**
   * Dog height as a fraction of the frame height: the sub stream (360 lines) sees them. 0.305
   * (110 lines) because RF-DETR N is touchy about the exact size in greyscale: at 0.31-0.32 it
   * scores a pair 0.7 or more in under half the IR poses, at 0.305 in 89-94% (two-dogs-check.py).
   */
  heightFraction: 0.305,
  /** Play: oscillation amplitude (in BL), frequency and the mean centre distance (in BL). */
  playAmplitudeBl: 0.6,
  playHz: 1.25,
  playDistanceBl: 2.25,
  /** Speeds in BL/s. */
  walkBlPerS: 0.35,
  runBlPerS: 2.6,
} as const;

/** The dog photo's width / height (DOG_PHOTO, 652x515). */
export const PHOTO_ASPECT = 652 / 515;
/** Frame aspect ratio of the fake streams (16:9). */
const FRAME_ASPECT = 16 / 9;

/** A dog's box width as a fraction of the frame width (about 0.217). */
export const BODY_LENGTH = (TWO_DOGS.heightFraction * PHOTO_ASPECT) / FRAME_ASPECT;
/** Rows of the frame (fractions of the height) a dog's box covers: from `top` to `bottom`. */
export const DOG_ROW = {
  top: 1 - TWO_DOGS.heightFraction - 0.1,
  bottom: 0.9,
} as const;

/** ffmpeg filter that turns the photo into dog B (applied after hflip). */
export const DOG_B_RECOLOUR = "hflip,hue=h=180:s=0.7";
/** Where a dog's centre rests when it is outside the frame, to the left and right. */
const OFF_LEFT = -BODY_LENGTH / 2 - 0.01;
const OFF_RIGHT = 1 + BODY_LENGTH / 2 + 0.01;

export type DogName = "A" | "B";
export type TwoDogsPhase = "entering" | "playing" | "resting" | "running" | "absent";

/** One piece of a dog's path: linear between two positions, or an oscillation. */
export type PathSegment =
  | { kind: "lin"; t0: number; t1: number; x0: number; x1: number }
  | {
      kind: "sin";
      t0: number;
      t1: number;
      mean: number;
      amplitude: number;
      hz: number;
      /** +1 or -1: the direction of the first half cycle. */
      sign: 1 | -1;
    };

const round = (v: number) => Math.round(v * 1e6) / 1e6;

function lin(t0: number, t1: number, x0: number, x1: number): PathSegment {
  return { kind: "lin", t0, t1, x0: round(x0), x1: round(x1) };
}

/** Linear pieces of a back-and-forth run between `lo` and `hi` at `speed` (W/s) from t0 to t1. */
function pingPong(
  t0: number,
  t1: number,
  x0: number,
  dir: 1 | -1,
  lo: number,
  hi: number,
  speed: number,
): { segments: PathSegment[]; x: number } {
  const segments: PathSegment[] = [];
  let t = t0;
  let x = x0;
  let d = dir;
  while (t < t1 - 1e-9) {
    const edge = d === 1 ? hi : lo;
    const arrive = t + Math.abs(edge - x) / speed;
    if (arrive >= t1) {
      const xEnd = x + d * speed * (t1 - t);
      segments.push(lin(t, t1, x, xEnd));
      x = xEnd;
      t = t1;
    } else {
      segments.push(lin(t, arrive, x, edge));
      x = edge;
      t = arrive;
      d = d === 1 ? -1 : 1;
    }
  }
  return { segments, x };
}

const BL = BODY_LENGTH;
/** Where A and B stand after walking in, and where A rests. */
const A_PLAY = 0.5 - (TWO_DOGS.playDistanceBl / 2) * BL;
const B_PLAY = 0.5 + (TWO_DOGS.playDistanceBl / 2) * BL;
const WALK = TWO_DOGS.walkBlPerS * BL; // frame widths per second
const RUN = TWO_DOGS.runBlPerS * BL;
const AMP = TWO_DOGS.playAmplitudeBl * BL;

function buildA(): PathSegment[] {
  const d = TWO_DOGS;
  const run = pingPong(d.runS, d.runS + 6, A_PLAY, -1, 0.13, 0.36, RUN);
  const exitS = d.runS + 6;
  return [
    lin(d.enterS, d.settledS, OFF_LEFT, A_PLAY),
    lin(d.settledS, d.playS, A_PLAY, A_PLAY),
    {
      kind: "sin",
      t0: d.playS,
      t1: d.restS,
      mean: round(A_PLAY),
      amplitude: round(AMP),
      hz: d.playHz,
      sign: 1,
    },
    lin(d.restS, d.runS, A_PLAY, A_PLAY),
    ...run.segments,
    lin(exitS, exitS + Math.abs(run.x - OFF_LEFT) / RUN, run.x, OFF_LEFT),
    lin(exitS + Math.abs(run.x - OFF_LEFT) / RUN, d.cycleS, OFF_LEFT, OFF_LEFT),
  ];
}

function buildB(): PathSegment[] {
  const d = TWO_DOGS;
  const leaveEnd = d.restS + (OFF_RIGHT - B_PLAY) / WALK;
  const backStart = d.runS - 6;
  const backX = OFF_RIGHT - WALK * 6;
  const run = pingPong(d.runS, d.runS + 6, backX, 1, 0.64, 0.87, RUN);
  const exitS = d.runS + 6;
  const exitEnd = exitS + Math.abs(OFF_RIGHT - run.x) / RUN;
  return [
    lin(d.enterS, d.settledS, OFF_RIGHT, B_PLAY),
    lin(d.settledS, d.playS, B_PLAY, B_PLAY),
    {
      kind: "sin",
      t0: d.playS,
      t1: d.restS,
      mean: round(B_PLAY),
      amplitude: round(AMP),
      hz: d.playHz,
      sign: -1,
    },
    lin(d.restS, leaveEnd, B_PLAY, OFF_RIGHT),
    lin(leaveEnd, backStart, OFF_RIGHT, OFF_RIGHT),
    lin(backStart, d.runS, OFF_RIGHT, backX),
    ...run.segments,
    lin(exitS, exitEnd, run.x, OFF_RIGHT),
    lin(exitEnd, d.cycleS, OFF_RIGHT, OFF_RIGHT),
  ];
}

/** The path of each dog over one cycle: contiguous segments from 0 to cycleS. */
export const TWO_DOGS_PATHS: Record<DogName, PathSegment[]> = { A: buildA(), B: buildB() };

function segmentAt(segments: PathSegment[], s: number): PathSegment {
  const last = segments[segments.length - 1];
  if (!last) throw new Error("empty path");
  return segments.find((seg) => s < seg.t1) ?? last;
}

function xIn(seg: PathSegment, s: number): number {
  if (seg.kind === "sin") {
    return seg.mean + seg.sign * seg.amplitude * Math.sin(2 * Math.PI * seg.hz * (s - seg.t0));
  }
  const span = seg.t1 - seg.t0;
  return span <= 0 ? seg.x1 : seg.x0 + ((seg.x1 - seg.x0) * (s - seg.t0)) / span;
}

/** A dog's centre x (fraction of the frame width) `s` seconds into the cycle. */
export function dogX(dog: DogName, s: number): number {
  const seconds = ((s % TWO_DOGS.cycleS) + TWO_DOGS.cycleS) % TWO_DOGS.cycleS;
  return xIn(segmentAt(TWO_DOGS_PATHS[dog], seconds), seconds);
}

/** True when any part of the dog's box is inside the frame. */
export function isVisible(x: number): boolean {
  return x + BL / 2 > 0 && x - BL / 2 < 1;
}

/** Speed of a dog in BL/s `s` seconds into the cycle (central difference, signed: + is right). */
export function dogSpeed(dog: DogName, s: number, dt = 0.05): number {
  const a = dogX(dog, s - dt);
  const b = dogX(dog, s + dt);
  return (b - a) / (2 * dt) / BL;
}

/** Horizontal overlap of the two boxes as a fraction of one box width, 0 when they do not touch. */
export function boxOverlap(s: number): number {
  const gap = Math.abs(dogX("A", s) - dogX("B", s));
  return Math.max(0, 1 - gap / BL);
}

export function twoDogsPhaseAt(secondsIn: number): TwoDogsPhase {
  const d = TWO_DOGS;
  return secondsIn < d.playS
    ? "entering"
    : secondsIn < d.restS
      ? "playing"
      : secondsIn < d.runS
        ? "resting"
        : secondsIn < d.absentS
          ? "running"
          : "absent";
}

export interface TwoDogsState {
  phase: TwoDogsPhase;
  cycleStartMs: number;
  secondsIn: number;
  a: { x: number; visible: boolean };
  b: { x: number; visible: boolean };
}

/** What is on screen at `unixMs`: the phase and where each dog is (the truth for tests). */
export function twoDogsAt(unixMs: number): TwoDogsState {
  const cycleMs = TWO_DOGS.cycleS * 1000;
  const cycleStartMs = Math.floor(unixMs / cycleMs) * cycleMs;
  const secondsIn = (unixMs - cycleStartMs) / 1000;
  const ax = dogX("A", secondsIn);
  const bx = dogX("B", secondsIn);
  return {
    phase: twoDogsPhaseAt(secondsIn),
    cycleStartMs,
    secondsIn,
    a: { x: ax, visible: isVisible(ax) },
    b: { x: bx, visible: isVisible(bx) },
  };
}

/**
 * Which dog a box centred at `x` (fraction of the frame width) at `unixMs` belongs to: the nearer
 * visible dog, or undefined when no dog is within one body length.
 */
export function dogAtX(unixMs: number, x: number): DogName | undefined {
  const state = twoDogsAt(unixMs);
  const candidates: Array<[DogName, number]> = [];
  if (state.a.visible) candidates.push(["A", Math.abs(state.a.x - x)]);
  if (state.b.visible) candidates.push(["B", Math.abs(state.b.x - x)]);
  candidates.sort((p, q) => p[1] - q[1]);
  const best = candidates[0];
  return best && best[1] <= BL ? best[0] : undefined;
}

const num = (v: number) => String(round(v));

function segmentExpr(seg: PathSegment, p: string): string {
  if (seg.kind === "sin") {
    return (
      `${num(seg.mean)}${seg.sign === 1 ? "+" : "-"}${num(seg.amplitude)}` +
      `*sin(2*PI*${seg.hz}*(${p}-${num(seg.t0)}))`
    );
  }
  if (seg.x0 === seg.x1) return num(seg.x0);
  return `${num(seg.x0)}+${num(seg.x1 - seg.x0)}*(${p}-${num(seg.t0)})/${num(seg.t1 - seg.t0)}`;
}

/** ffmpeg expression of a dog's centre x (fraction of W), in the cycle clock `p`. */
export function dogXExpr(dog: DogName, p = `mod(t,${TWO_DOGS.cycleS})`): string {
  const segs = TWO_DOGS_PATHS[dog].filter((s) => s.t1 > s.t0);
  let expr = segmentExpr(segs[segs.length - 1] as PathSegment, p);
  for (let i = segs.length - 2; i >= 0; i--) {
    const seg = segs[i] as PathSegment;
    expr = `if(lt(${p},${num(seg.t1)}),${segmentExpr(seg, p)},${expr})`;
  }
  return expr;
}

/** Quote a path for a filter option (movie=...). */
function quote(path: string): string {
  if (/['\\:\n\r]/.test(path))
    throw new Error(`unsupported character in scene image path: ${path}`);
  return `'${path}'`;
}

export interface TwoDogsFilterOptions {
  /** Unix time (seconds) from which the picture is greyscale, like a camera's IR mode. */
  irAtUnixS?: number;
}

/**
 * Filter graph fragment: `[bgLabel]` (Unix-time timestamps, so `t` is wall-clock seconds) gets
 * both dogs overlaid and comes out as `[outLabel]`, greyscale from `irAtUnixS` on.
 */
export function twoDogsFilters(
  image: string,
  height: number,
  bgLabel: string,
  outLabel: string,
  options: TwoDogsFilterOptions = {},
): string {
  const dogH = Math.max(16, Math.round((height * TWO_DOGS.heightFraction) / 2) * 2);
  const y = "H-h-H/10";
  const ox = (dog: DogName) => `(${dogXExpr(dog)})*W-w/2`;
  const ir = options.irAtUnixS;
  const last = ir === undefined ? outLabel : "lit";
  const lines = [
    `movie=${quote(image)},scale=-2:${dogH},format=yuv420p,split[da0][db0]`,
    `[db0]${DOG_B_RECOLOUR},format=yuv420p[db]`,
    `[${bgLabel}][da0]overlay=x='${ox("A")}':y='${y}':eval=frame[o1]`,
    `[o1][db]overlay=x='${ox("B")}':y='${y}':eval=frame[${last}]`,
  ];
  if (ir !== undefined) {
    // Saturation 0 gives U = V = 128, the same as format=gray,format=yuv420p, per frame.
    lines.push(`[lit]hue=s='if(gte(t,${num(ir)}),0,1)'[${outLabel}]`);
  }
  return lines.join(";\n");
}

// Scenes drawn on top of a fake camera's test picture.
// "dog-walk" replaces the test pattern with a plain lawn and overlays a public-domain dog photo
// (fixtures.ts) that walks in from the left, rests in
// the middle (with a short dropout, when it is hidden, to test that resting tracks survive missed
// detections), walks out to the right and stays away; then the cycle repeats. The cycle is
// aligned to wall-clock time (Unix seconds modulo the cycle length), so the main and sub streams,
// which go2rtc starts at different moments, show the dog in the same place, and a test can tell
// from the clock which phase is on screen.

/** Seconds into the cycle at which each phase starts; the cycle is DOG_WALK.cycleS long. */
export const DOG_WALK = {
  /** Walks in from beyond the left edge to the middle. */
  enterS: 0,
  /** Rests in the middle (stationary) from here... */
  restS: 8,
  /** ...is hidden in place (detector dropout) from here... */
  dropoutS: 21,
  /** ...is visible in place again from here... */
  backS: 26,
  /** ...walks out beyond the right edge from here... */
  leaveS: 30,
  /** ...and is absent from here to the end of the cycle. */
  absentS: 34,
  cycleS: 44,
  /**
   * Overlay height as a fraction of the frame height. At 0.25 RF-DETR N scored the dog 0.48-0.79
   * on the 640x360 sub stream (below the 0.7 confirm threshold); at 0.35 0.80-0.95.
   */
  heightFraction: 0.35,
} as const;

/** Plain "lawn" background of the dog-walk scene: the busy test pattern lowers dog scores. */
export const GARDEN_COLOUR = "0x4a6b3a";

export type DogWalkPhase = "entering" | "resting" | "dropout" | "leaving" | "absent";

/** The phase on screen at `unixMs`, and when that cycle started. */
export function dogWalkPhase(unixMs: number): {
  phase: DogWalkPhase;
  cycleStartMs: number;
  secondsIn: number;
} {
  const cycleMs = DOG_WALK.cycleS * 1000;
  const cycleStartMs = Math.floor(unixMs / cycleMs) * cycleMs;
  const secondsIn = (unixMs - cycleStartMs) / 1000;
  const phase: DogWalkPhase =
    secondsIn < DOG_WALK.restS
      ? "entering"
      : secondsIn < DOG_WALK.dropoutS
        ? "resting"
        : secondsIn < DOG_WALK.backS
          ? "dropout"
          : secondsIn < DOG_WALK.leaveS
            ? "resting"
            : secondsIn < DOG_WALK.absentS
              ? "leaving"
              : "absent";
  return { phase, cycleStartMs, secondsIn };
}

/** Wall-clock start (Unix ms) of `phaseStartS` in the cycle that starts at `cycleStartMs`. */
export function dogWalkAt(cycleStartMs: number, phaseStartS: number): number {
  return cycleStartMs + phaseStartS * 1000;
}

/** Overlay height in pixels for a frame of `height` lines (even, for yuv420p). */
export function dogHeight(height: number): number {
  return Math.max(16, Math.round((height * DOG_WALK.heightFraction) / 2) * 2);
}

/** ffmpeg filter-graph quoting of a file path inside a filter option (movie=...). */
export function filterPath(path: string): string {
  // '...' protects spaces , ; [ ] at the graph level; : and \\ would still be special inside.
  if (/['\\:\n\r]/.test(path))
    throw new Error(`unsupported character in scene image path: ${path}`);
  return `'${path}'`;
}

/**
 * Filter graph fragment for the dog-walk scene: `[bgLabel]` (Unix-time timestamps, so `t` is
 * wall-clock seconds) gets the dog overlaid and comes out as `[outLabel]`.
 */
export function dogWalkFilters(
  image: string,
  height: number,
  bgLabel: string,
  outLabel: string,
): string {
  const d = DOG_WALK;
  const p = `mod(t,${d.cycleS})`;
  const centre = "(W-w)/2";
  // Entering: from x=-w to the centre; resting: centre; leaving: from the centre to x=W.
  const walk =
    `if(lt(${p},${d.restS}),-w+(W/2+w/2)*${p}/${d.restS - d.enterS},` +
    `if(lt(${p},${d.leaveS}),${centre},` +
    `${centre}+(W/2+w/2)*(${p}-${d.leaveS})/${d.absentS - d.leaveS}))`;
  // Hidden (dropout, absent) means parked beyond the right edge: overlay's timeline `enable`
  // did not take effect in this graph, x always does.
  const hidden = `gte(${p},${d.absentS})+between(${p},${d.dropoutS},${d.backS - 0.001})`;
  const x = `if(${hidden},W,${walk})`;
  const y = "H-h-H/10";
  return (
    `movie=${filterPath(image)},scale=-2:${dogHeight(height)},format=yuv420p[dog];\n` +
    `[${bgLabel}][dog]overlay=x='${x}':y='${y}':eval=frame[${outLabel}]`
  );
}

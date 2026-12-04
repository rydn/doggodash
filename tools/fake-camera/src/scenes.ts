// Scenes drawn on top of a fake camera's test picture.
// "dog-walk" replaces the test pattern with a plain lawn and overlays a public-domain dog photo
// (fixtures.ts) that walks in from the left, rests in
// the middle (with a short dropout, when it is hidden, to test that resting tracks survive missed
// detections), walks out to the right and stays away; then the cycle repeats. The cycle is
// aligned to wall-clock time (Unix seconds modulo the cycle length), so the main and sub streams,
// which go2rtc starts at different moments, show the dog in the same place, and a test can tell
// from the clock which phase is on screen.
// "dog-walk-small" runs the same timeline with a small dog (12% of the frame height, below what
// RF-DETR N finds on the 640x360 sub stream) that walks along the middle of the frame and rests at
// the frame centre: the cross where the daemon's 2x2 main-stream tiles overlap, so every tile
// sees a cut piece and the tile merge has to join them (dd-vision tiling.rs).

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

/** Where the dog walks and rests, and how tall it is. */
export interface DogWalkLayout {
  /** Overlay height as a fraction of the frame height, in (0, 1]. */
  heightFraction: number;
  /**
   * "lawn": the dog walks near the bottom edge and rests in the middle of it. "centre": it walks
   * along the middle of the frame and rests at the frame centre, on the 2x2 tile seams.
   */
  rest: "lawn" | "centre";
}

/** The dog-walk scenes: the same timeline (DOG_WALK), a different dog size and resting spot. */
export const DOG_WALK_SCENES = {
  "dog-walk": { heightFraction: DOG_WALK.heightFraction, rest: "lawn" },
  /**
   * Phase 2b's small dog. 12% of the frame height: RF-DETR N scores it 0 on the 640x360 sub
   * stream (its size cliff is 16-20%), while the 2x2 main-stream tiles and crops find it
   * (apps/server/test/real/results-phase2b.md).
   */
  "dog-walk-small": { heightFraction: 0.12, rest: "centre" },
} as const satisfies Record<string, DogWalkLayout>;

export type DogWalkScene = keyof typeof DOG_WALK_SCENES;

export function isDogWalkScene(name: string): name is DogWalkScene {
  return Object.hasOwn(DOG_WALK_SCENES, name);
}

/**
 * The layout of `scene` (default "dog-walk"), with its dog height replaced by `heightFraction`
 * when given. Throws for an unknown scene or a height outside (0, 1].
 */
export function dogWalkLayout(
  options: { scene?: string; heightFraction?: number } = {},
): DogWalkLayout {
  const scene = options.scene ?? "dog-walk";
  if (!isDogWalkScene(scene)) {
    throw new Error(
      `unknown dog-walk scene ${scene} (known: ${Object.keys(DOG_WALK_SCENES).join(", ")})`,
    );
  }
  const base = DOG_WALK_SCENES[scene];
  const heightFraction = options.heightFraction ?? base.heightFraction;
  if (!Number.isFinite(heightFraction) || heightFraction <= 0 || heightFraction > 1) {
    throw new Error(`dog heightFraction must be in (0, 1], got ${heightFraction}`);
  }
  return { heightFraction, rest: base.rest };
}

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

/**
 * Overlay height in pixels for a frame of `height` lines (even, for yuv420p), at
 * `heightFraction` of the frame (default: the dog-walk scene's).
 */
export function dogHeight(
  height: number,
  heightFraction: number = DOG_WALK.heightFraction,
): number {
  return Math.max(16, Math.round((height * heightFraction) / 2) * 2);
}

/** ffmpeg filter-graph quoting of a file path inside a filter option (movie=...). */
export function filterPath(path: string): string {
  // '...' protects spaces , ; [ ] at the graph level; : and \\ would still be special inside.
  if (/['\\:\n\r]/.test(path))
    throw new Error(`unsupported character in scene image path: ${path}`);
  return `'${path}'`;
}

/**
 * Filter graph fragment for a dog-walk scene: `[bgLabel]` (Unix-time timestamps, so `t` is
 * wall-clock seconds) gets the dog overlaid and comes out as `[outLabel]`.
 */
export function dogWalkFilters(
  image: string,
  height: number,
  bgLabel: string,
  outLabel: string,
  layout: DogWalkLayout = DOG_WALK_SCENES["dog-walk"],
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
  // "centre": the box's centre is the frame centre, where the 2x2 tiles overlap.
  const y = layout.rest === "centre" ? "(H-h)/2" : "H-h-H/10";
  return (
    `movie=${filterPath(image)},scale=-2:${dogHeight(height, layout.heightFraction)},format=yuv420p[dog];\n` +
    `[${bgLabel}][dog]overlay=x='${x}':y='${y}':eval=frame[${outLabel}]`
  );
}

/** The two-dogs scene (two-dogs.ts), which takes its own options (TwoDogsOptions). */
export const TWO_DOGS_SCENE = "two-dogs";

export function isTwoDogsScene(name: string): name is typeof TWO_DOGS_SCENE {
  return name === TWO_DOGS_SCENE;
}

/** Every scene name `--scene` accepts. */
export const SCENE_NAMES: string[] = [...Object.keys(DOG_WALK_SCENES), TWO_DOGS_SCENE];

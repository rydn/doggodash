// Pure geometry of the timeline's activity lanes (phase 4): one lane per dog (plus "Unknown" for
// dog tracks without an identity) with segments shaded by activity state, posture glyphs, and
// playing intervals drawn as a bridge between the two dogs' lanes. Kept apart from
// timeline-math.ts (whose functions stay as they are); it reuses its pixel helpers. No DOM here
// so it can be unit tested.
import type { ActivityLanes, ActivityState, Dog, Posture } from "@doggodash/shared/api";
import { MARKER_MIN_PX, type Span, timeToX } from "./timeline-math.js";

export type LaneSegment = ActivityLanes["segments"][number];
export type LaneInteraction = ActivityLanes["interactions"][number];

/** Lane key of dog tracks without an identity. */
export const UNKNOWN_LANE = "unknown";
export const UNKNOWN_LANE_LABEL = "Unknown";
export const UNKNOWN_LANE_COLOR = "#9aa1b2";

/** Fill opacity per state: stationary light, walking mid, running dark. */
export const STATE_ALPHA: Readonly<Record<ActivityState, number>> = {
  stationary: 0.3,
  walking: 0.6,
  running: 1,
};

export const STATE_LABELS: Readonly<Record<ActivityState, string>> = {
  stationary: "Resting",
  walking: "Walking",
  running: "Running",
};

/** One-letter glyph per posture, drawn on blocks wide enough to hold it. */
export const POSTURE_GLYPHS: Readonly<Record<Posture, string>> = {
  lying: "L",
  sitting: "S",
  standing: "T",
  other: "?",
};

export const POSTURE_LABELS: Readonly<Record<Posture, string>> = {
  lying: "lying",
  sitting: "sitting",
  standing: "standing",
  other: "other posture",
};

/** A block needs at least this many pixels to show its posture glyph. */
export const GLYPH_MIN_PX = 10;

export interface ActivityLane {
  /** Dog id as text, or UNKNOWN_LANE. */
  key: string;
  dogId: number | null;
  label: string;
  color: string;
}

export interface ActivityBlock {
  x: number;
  width: number;
  state: ActivityState;
  posture: Posture | null;
  trackId: number;
  startMs: number;
  endMs: number;
}

export interface ActivityBridge {
  x: number;
  width: number;
  /** Lane indexes, upper first. */
  laneA: number;
  laneB: number;
  startMs: number;
  endMs: number;
  interactionId: number;
}

const laneKey = (dogId: number | null): string => (dogId === null ? UNKNOWN_LANE : String(dogId));

/**
 * The lanes to draw: dogs (in the given order, archived ones only when they have segments) that
 * have a segment or interaction in the data, then "Unknown" when a dog-less segment exists.
 * A dog id missing from `dogs` (deleted) gets a lane of its own named "Dog <id>".
 */
export function activityLanes(
  data: Pick<ActivityLanes, "segments" | "interactions">,
  dogs: readonly Pick<Dog, "id" | "name" | "color" | "sortOrder" | "archived">[],
): ActivityLane[] {
  const used = new Set<number | null>();
  for (const s of data.segments) used.add(s.dogId);
  for (const i of data.interactions) {
    used.add(i.dogA);
    used.add(i.dogB);
  }
  const lanes: ActivityLane[] = [];
  const known = new Set<number>();
  for (const dog of [...dogs].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)) {
    known.add(dog.id);
    if (used.has(dog.id)) {
      lanes.push({ key: laneKey(dog.id), dogId: dog.id, label: dog.name, color: dog.color });
    }
  }
  for (const id of [...used].filter((v): v is number => v !== null && !known.has(v)).sort()) {
    lanes.push({ key: laneKey(id), dogId: id, label: `Dog ${id}`, color: UNKNOWN_LANE_COLOR });
  }
  if (used.has(null)) {
    lanes.push({
      key: UNKNOWN_LANE,
      dogId: null,
      label: UNKNOWN_LANE_LABEL,
      color: UNKNOWN_LANE_COLOR,
    });
  }
  return lanes;
}

/** Index of the lane of `dogId` (null: the Unknown lane), or -1. */
export function laneIndex(lanes: readonly ActivityLane[], dogId: number | null): number {
  const key = laneKey(dogId);
  return lanes.findIndex((l) => l.key === key);
}

/**
 * Blocks of one lane for the segments overlapping the view, each at least MARKER_MIN_PX wide and
 * inside [0, width]. Oldest first (later blocks are drawn on top and win hit tests).
 */
export function activityBlocks(
  segments: readonly LaneSegment[],
  dogId: number | null,
  view: Span,
  width: number,
): ActivityBlock[] {
  if (width <= 0 || view.endMs <= view.startMs) return [];
  const blocks: ActivityBlock[] = [];
  for (const s of segments) {
    if (s.dogId !== dogId || s.endMs <= view.startMs || s.startMs >= view.endMs) continue;
    const x0 = Math.max(0, timeToX(s.startMs, view, width));
    const x1 = Math.min(width, timeToX(s.endMs, view, width));
    const w = Math.max(MARKER_MIN_PX, x1 - x0);
    blocks.push({
      x: Math.min(x0, Math.max(0, width - w)),
      width: w,
      state: s.state,
      posture: s.posture,
      trackId: s.trackId,
      startMs: s.startMs,
      endMs: s.endMs,
    });
  }
  return blocks.sort((a, b) => a.startMs - b.startMs);
}

/** The block under pixel x (the latest one when several overlap), or null. */
export function activityBlockAt(blocks: readonly ActivityBlock[], x: number): ActivityBlock | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b && x >= b.x && x <= b.x + b.width) return b;
  }
  return null;
}

/**
 * Bridges for the interactions overlapping the view that join two different lanes, with the
 * lanes ordered upper first. An interaction whose dogs share a lane (both unknown) has none.
 */
export function activityBridges(
  interactions: readonly LaneInteraction[],
  lanes: readonly ActivityLane[],
  view: Span,
  width: number,
): ActivityBridge[] {
  if (width <= 0 || view.endMs <= view.startMs) return [];
  const bridges: ActivityBridge[] = [];
  for (const i of interactions) {
    if (i.endMs <= view.startMs || i.startMs >= view.endMs) continue;
    const a = laneIndex(lanes, i.dogA);
    const b = laneIndex(lanes, i.dogB);
    if (a < 0 || b < 0 || a === b) continue;
    const x0 = Math.max(0, timeToX(i.startMs, view, width));
    const x1 = Math.min(width, timeToX(i.endMs, view, width));
    const w = Math.max(MARKER_MIN_PX, x1 - x0);
    bridges.push({
      x: Math.min(x0, Math.max(0, width - w)),
      width: w,
      laneA: Math.min(a, b),
      laneB: Math.max(a, b),
      startMs: i.startMs,
      endMs: i.endMs,
      interactionId: i.id,
    });
  }
  return bridges;
}

/** "#rrggbb" and a state as a canvas rgba() colour (stationary light ... running full colour). */
export function stateColor(hex: string, state: ActivityState): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  const alpha = STATE_ALPHA[state];
  if (!m) return `rgba(154, 161, 178, ${alpha})`;
  const [, r, g, b] = m;
  return `rgba(${Number.parseInt(r ?? "0", 16)}, ${Number.parseInt(g ?? "0", 16)}, ${Number.parseInt(b ?? "0", 16)}, ${alpha})`;
}

/** Hover text of a block: "Walking, lying from 13:02:10" (the clock is formatted by the caller). */
export function activityBlockLabel(
  block: Pick<ActivityBlock, "state" | "posture">,
  laneLabel: string,
  clock: string,
): string {
  const posture = block.posture ? `, ${POSTURE_LABELS[block.posture]}` : "";
  return `${laneLabel}: ${STATE_LABELS[block.state].toLowerCase()}${posture} from ${clock}`;
}

/** Which lane a y coordinate falls on (lanes stacked from `top`, `laneHeight` + `gap` each), or -1. */
export function laneAtY(
  y: number,
  top: number,
  laneHeight: number,
  gap: number,
  count: number,
): number {
  if (y < top) return -1;
  const i = Math.floor((y - top) / (laneHeight + gap));
  return i < count ? i : -1;
}

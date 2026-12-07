// Pure math of the timeline's behaviour lane (phase 6): behaviour segments (eating, digging,
// toileting) as coloured blocks in one lane. The server never returns a segment overlapping a
// held-out identity span, so nothing here needs a blind rule. No DOM: unit tested.
import type { Behaviour, BehaviourSegment } from "@doggodash/shared/api";
import { MARKER_MERGE_PX, MARKER_MIN_PX, type Span, timeToX } from "./timeline-math.js";

/** Drawing order: later kinds are drawn on top and win hit tests where blocks overlap. */
export const BEHAVIOUR_ORDER: readonly Behaviour[] = ["eating", "digging", "toileting"];

export const BEHAVIOUR_COLORS: Readonly<Record<Behaviour, string>> = {
  eating: "#3ccf7e",
  digging: "#c98a4b",
  toileting: "#b07cff",
};

export const BEHAVIOUR_NAMES: Readonly<Record<Behaviour, string>> = {
  eating: "Eating",
  digging: "Digging",
  toileting: "Toileting",
};

export interface BehaviourBlock {
  x: number;
  width: number;
  kind: Behaviour;
  startMs: number;
  endMs: number;
  /** Oldest first. */
  segmentIds: number[];
  /** The dogs of the merged segments (null: not known), first seen first. */
  dogIds: (number | null)[];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Blocks for the segments overlapping the view, per kind in BEHAVIOUR_ORDER, each at least
 * MARKER_MIN_PX wide and inside [0, width]; blocks of one kind closer than `mergePx` merge.
 */
export function behaviourBlocks(
  segments: readonly BehaviourSegment[],
  view: Span,
  width: number,
  mergePx = MARKER_MERGE_PX,
): BehaviourBlock[] {
  if (width <= 0 || view.endMs <= view.startMs) return [];
  const blocks: BehaviourBlock[] = [];
  for (const kind of BEHAVIOUR_ORDER) {
    const rows = segments
      .filter((s) => s.kind === kind && s.startMs < view.endMs && s.endMs > view.startMs)
      .sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    let last: BehaviourBlock | undefined;
    for (const s of rows) {
      const w = Math.min(width, MARKER_MIN_PX);
      const x0 = Math.min(clamp(timeToX(s.startMs, view, width), 0, width), width - w);
      const x1 = clamp(timeToX(s.endMs, view, width), 0, width);
      const right = Math.max(x1, x0 + w);
      if (last && x0 - (last.x + last.width) < mergePx) {
        last.width = Math.max(last.width, right - last.x);
        last.endMs = Math.max(last.endMs, s.endMs);
        last.segmentIds.push(s.id);
        if (!last.dogIds.includes(s.dogId)) last.dogIds.push(s.dogId);
        continue;
      }
      last = {
        x: x0,
        width: right - x0,
        kind,
        startMs: s.startMs,
        endMs: s.endMs,
        segmentIds: [s.id],
        dogIds: [s.dogId],
      };
      blocks.push(last);
    }
  }
  return blocks;
}

/** The block under pixel x (top-most kind wins), else the nearest within `tolerancePx`. */
export function behaviourBlockAt(
  blocks: readonly BehaviourBlock[],
  x: number,
  tolerancePx = 4,
): BehaviourBlock | null {
  let best: BehaviourBlock | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (!b) continue;
    const distance = x < b.x ? b.x - x : x > b.x + b.width ? x - (b.x + b.width) : 0;
    if (distance === 0) return b;
    if (distance <= tolerancePx && distance < bestDistance) {
      best = b;
      bestDistance = distance;
    }
  }
  return best;
}

/** "Eating from 12:03 (Dog A)", "Digging from 12:10 (+2 more)". */
export function behaviourBlockLabel(
  block: BehaviourBlock,
  clock: string,
  dogName: (dogId: number) => string | undefined,
): string {
  const names = block.dogIds
    .map((id) => (id === null ? undefined : dogName(id)))
    .filter((n): n is string => n !== undefined);
  const more = block.segmentIds.length - 1;
  return `${BEHAVIOUR_NAMES[block.kind]} from ${clock}${names.length > 0 ? ` (${names.join(", ")})` : ""}${more > 0 ? ` (+${more} more)` : ""}`;
}

/** The kinds that have a segment in `segments`, in BEHAVIOUR_ORDER (for the legend). */
export function behavioursPresent(segments: readonly BehaviourSegment[]): Behaviour[] {
  return BEHAVIOUR_ORDER.filter((k) => segments.some((s) => s.kind === k));
}

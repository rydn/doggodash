// Pure math of the timeline's bark lane (phase 3): bark episodes as kind-coloured blocks and the
// time the microphone was not listened to. Kept apart from timeline-math.ts (whose functions
// stay as they are); it reuses its pixel helpers. No DOM here so it can be unit tested.
import {
  type AudioCoverageState,
  type AudioMarkers,
  BARK_KINDS,
  BARK_PLAY_PREROLL_MS,
  type BarkKind,
  type BarkReview,
} from "@doggodash/shared/api";
import {
  COVERAGE_GRACE_MS,
  MARKER_MERGE_PX,
  MARKER_MIN_PX,
  type Span,
  timeToX,
} from "./timeline-math.js";

export type BarkMarker = AudioMarkers["episodes"][number];
export type AudioCoverageSpan = AudioMarkers["coverage"][number];

/** Drawing order: later kinds are drawn on top and win hit tests where blocks overlap. */
export const BARK_KIND_ORDER: readonly BarkKind[] = ["growl", "whine", "howl", "bark"];

export interface BarkBlock {
  x: number;
  width: number;
  kind: BarkKind;
  /** Earliest start and latest end of the episodes in the block (open episodes end now). */
  startMs: number;
  endMs: number;
  /** Oldest first. */
  episodeIds: number[];
  /** Every episode in the block was rejected by a person (drawn dimmed). */
  rejected: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** End of an episode for drawing: open episodes (endMs null) last until now. */
export function barkEndMs(episode: Pick<BarkMarker, "startMs" | "endMs">, nowMs: number): number {
  return episode.endMs ?? Math.max(episode.startMs, nowMs);
}

/**
 * Blocks for the episodes overlapping the view, per kind in BARK_KIND_ORDER, each at least
 * MARKER_MIN_PX wide and inside [0, width]; blocks of one kind closer than `mergePx` merge.
 */
export function barkBlocks(
  episodes: readonly BarkMarker[],
  view: Span,
  width: number,
  nowMs: number,
  mergePx = MARKER_MERGE_PX,
): BarkBlock[] {
  if (width <= 0 || view.endMs <= view.startMs) return [];
  const blocks: BarkBlock[] = [];
  for (const kind of BARK_KIND_ORDER) {
    const rows = episodes
      .filter((e) => e.kind === kind)
      .map((e) => ({ id: e.id, startMs: e.startMs, endMs: barkEndMs(e, nowMs), review: e.review }))
      .filter(
        (e) => e.startMs < view.endMs && (e.endMs > view.startMs || e.startMs >= view.startMs),
      )
      .sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    let last: BarkBlock | undefined;
    for (const e of rows) {
      const w = Math.min(width, MARKER_MIN_PX);
      const x0 = Math.min(clamp(timeToX(e.startMs, view, width), 0, width), width - w);
      const x1 = clamp(timeToX(e.endMs, view, width), 0, width);
      const right = Math.max(x1, x0 + w);
      const rejected = e.review === "rejected";
      if (last && x0 - (last.x + last.width) < mergePx) {
        last.width = Math.max(last.width, right - last.x);
        last.endMs = Math.max(last.endMs, e.endMs);
        last.episodeIds.push(e.id);
        last.rejected &&= rejected;
        continue;
      }
      last = {
        x: x0,
        width: right - x0,
        kind,
        startMs: e.startMs,
        endMs: e.endMs,
        episodeIds: [e.id],
        rejected,
      };
      blocks.push(last);
    }
  }
  return blocks;
}

/**
 * The block under pixel x: one that contains x (the top-most kind wins), else the nearest within
 * `tolerancePx`, else null.
 */
export function barkBlockAt(
  blocks: readonly BarkBlock[],
  x: number,
  tolerancePx = 4,
): BarkBlock | null {
  let best: BarkBlock | null = null;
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

/** Where clicking a bark seeks: BARK_PLAY_PREROLL_MS before its start, inside `bounds`. */
export function barkSeekMs(startMs: number, bounds: Span): number {
  return clamp(startMs - BARK_PLAY_PREROLL_MS, bounds.startMs, bounds.endMs);
}

/** Why a stretch was not listened to; "unknown" = no audio coverage row at all. */
export type AudioOffState = Exclude<AudioCoverageState, "listening"> | "unknown";

export interface AudioOffSpan extends Span {
  state: AudioOffState;
}

/**
 * The parts of the view up to now that were NOT listened to, oldest first: coverage rows in any
 * state but "listening", and time no row covers ("unknown"). Touching spans of one state merge.
 * The newest "listening" row counts up to now when it ended within `graceMs`.
 */
export function audioOffSpans(
  coverage: readonly AudioCoverageSpan[],
  view: Span,
  nowMs: number,
  graceMs = COVERAGE_GRACE_MS,
): AudioOffSpan[] {
  const limit = Math.min(view.endMs, nowMs);
  if (limit <= view.startMs) return [];
  const rows = [...coverage].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const newest = rows.reduce<AudioCoverageSpan | undefined>(
    (acc, r) => (acc && acc.endMs >= r.endMs ? acc : r),
    undefined,
  );
  const out: AudioOffSpan[] = [];
  const push = (startMs: number, endMs: number, state: AudioOffState) => {
    const s = Math.max(startMs, view.startMs);
    const e = Math.min(endMs, limit);
    if (e <= s) return;
    const prev = out.at(-1);
    if (prev && prev.state === state && prev.endMs >= s) prev.endMs = Math.max(prev.endMs, e);
    else out.push({ startMs: s, endMs: e, state });
  };
  let cursor = view.startMs;
  for (const r of rows) {
    const endMs =
      r === newest && r.state === "listening" && nowMs - r.endMs <= graceMs
        ? Math.max(r.endMs, nowMs)
        : r.endMs;
    if (endMs <= cursor) continue;
    if (r.startMs > cursor) push(cursor, r.startMs, "unknown");
    if (r.state !== "listening") push(Math.max(r.startMs, cursor), endMs, r.state);
    cursor = Math.max(cursor, endMs);
    if (cursor >= limit) break;
  }
  if (cursor < limit) push(cursor, limit, "unknown");
  return out;
}

/** The off state at time t, or null where t was listened to (or is outside every span). */
export function audioOffStateAt(spans: readonly AudioOffSpan[], t: number): AudioOffState | null {
  return spans.find((s) => t >= s.startMs && t < s.endMs)?.state ?? null;
}

/** The kinds that have an episode in `episodes`, in BARK_KINDS order (for the legend). */
export function barkKindsPresent(episodes: readonly BarkMarker[]): BarkKind[] {
  return BARK_KINDS.filter((k) => episodes.some((e) => e.kind === k));
}

/** Review states as they read in tooltips. */
export const BARK_REVIEW_SUFFIX: Readonly<Record<BarkReview, string>> = {
  unreviewed: "",
  confirmed: " (confirmed)",
  corrected: " (corrected)",
  rejected: " (not a dog)",
};

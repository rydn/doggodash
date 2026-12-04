// Pure time/pixel math for the timeline scrubber and the wall-clock <-> media-time mapping of
// the playback source. No DOM here so it can be unit tested.
import {
  CLIP_MAX_SPAN_MS,
  type CoverageSpan,
  type CoverageState,
  type DetectionClass,
  type Gap,
  type TimelineSegment,
  TRACK_PLAY_PREROLL_MS,
  type TrackMarker,
} from "@doggodash/shared/api";

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** A half-open wall-clock range [startMs, endMs). */
export interface Span {
  startMs: number;
  endMs: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** x in [0, width] of time t in the view (not clamped: callers clip). */
export function timeToX(t: number, view: Span, width: number): number {
  return ((t - view.startMs) / (view.endMs - view.startMs)) * width;
}

/** Time under pixel x, clamped to the view and rounded to whole ms. */
export function xToTime(x: number, view: Span, width: number): number {
  if (width <= 0) return view.startMs;
  const t = view.startMs + (x / width) * (view.endMs - view.startMs);
  return Math.round(clamp(t, view.startMs, view.endMs));
}

/** A view of `spanMs` centred on `centerMs`, kept inside `bounds` (the whole bounds if larger). */
export function zoomView(bounds: Span, centerMs: number, spanMs: number): Span {
  if (spanMs >= bounds.endMs - bounds.startMs) return { ...bounds };
  const startMs = clamp(centerMs - spanMs / 2, bounds.startMs, bounds.endMs - spanMs);
  return { startMs, endMs: startMs + spanMs };
}

/** Local calendar day key (YYYY-MM-DD) of t. */
export function localDayKey(t: number): string {
  const d = new Date(t);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** Local midnight to the next local midnight (23 or 25 h on DST changes). */
export function localDayBounds(dayKey: string): Span {
  const [y, m, d] = dayKey.split("-").map(Number) as [number, number, number];
  return { startMs: new Date(y, m - 1, d).getTime(), endMs: new Date(y, m - 1, d + 1).getTime() };
}

export type BarKind = "main" | "sub" | "gap";

export interface Bar {
  x: number;
  width: number;
  kind: BarKind;
}

/**
 * Bars to draw for segments (main = normal, sub = recorded while degraded) and gaps, clipped
 * to the view. Touching bars of the same kind are merged (one rect per run instead of one per
 * minute) and every bar is at least 1 px wide so short pieces stay visible.
 */
export function timelineBars(
  segments: readonly TimelineSegment[],
  gaps: readonly Gap[],
  view: Span,
  width: number,
): Bar[] {
  const pieces: { startMs: number; endMs: number; kind: BarKind }[] = [
    ...segments.map((s) => ({ startMs: s.startMs, endMs: s.endMs, kind: s.stream as BarKind })),
    ...gaps.map((g) => ({ startMs: g.startMs, endMs: g.endMs, kind: "gap" as const })),
  ]
    .filter((p) => p.endMs > view.startMs && p.startMs < view.endMs)
    .sort((a, b) => a.startMs - b.startMs);

  const bars: Bar[] = [];
  for (const p of pieces) {
    const x0 = clamp(timeToX(p.startMs, view, width), 0, width);
    const x1 = clamp(timeToX(p.endMs, view, width), 0, width);
    const last = bars.findLast((b) => b.kind === p.kind);
    if (last && x0 <= last.x + last.width + 0.5) {
      last.width = Math.max(last.width, x1 - last.x);
      continue;
    }
    bars.push({ x: x0, width: Math.max(1, x1 - x0), kind: p.kind });
  }
  return bars;
}

export interface Tick {
  x: number;
  t: number;
  label: string;
}

const TICK_STEPS_MIN = [1, 5, 10, 15, 30, 60, 120, 180, 360];

/** Local-time ticks at least `minGapPx` apart, aligned to local clock minutes. */
export function timelineTicks(view: Span, width: number, minGapPx = 60): Tick[] {
  const span = view.endMs - view.startMs;
  if (width <= 0 || span <= 0) return [];
  const stepMin = TICK_STEPS_MIN.find((m) => (m * MINUTE_MS * width) / span >= minGapPx) ?? 360;
  const ticks: Tick[] = [];
  // Align to the local clock: start at the first whole minute, advance until minutes % step = 0.
  const first = new Date(view.startMs);
  first.setSeconds(0, 0);
  if (first.getTime() < view.startMs) first.setMinutes(first.getMinutes() + 1);
  while ((first.getHours() * 60 + first.getMinutes()) % stepMin !== 0) {
    first.setMinutes(first.getMinutes() + 1);
  }
  for (let t = first.getTime(); t <= view.endMs; t += stepMin * MINUTE_MS) {
    const d = new Date(t);
    const label = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    ticks.push({ x: timeToX(t, view, width), t, label });
  }
  return ticks;
}

/** One recorded file in the media timeline of an HLS VOD playlist (gaps removed). */
export interface MediaEntry {
  startMs: number;
  durationMs: number;
  /** Seconds from the start of the playlist. */
  mediaStart: number;
}

/** Media positions of consecutive files (sorted by start), the way the VOD playlist lays them out. */
export function buildMediaMap(
  items: readonly { startMs: number; durationMs: number }[],
): MediaEntry[] {
  let mediaStart = 0;
  return [...items]
    .sort((a, b) => a.startMs - b.startMs)
    .map((item) => {
      const entry = { startMs: item.startMs, durationMs: item.durationMs, mediaStart };
      mediaStart += item.durationMs / 1000;
      return entry;
    });
}

/**
 * Media position of wall time t. Inside a gap (or before the first file) it snaps to the start
 * of the next file; after the last file it is null.
 */
export function wallToMedia(
  map: readonly MediaEntry[],
  t: number,
): { mediaS: number; wallMs: number } | null {
  for (const e of map) {
    if (t < e.startMs) return { mediaS: e.mediaStart, wallMs: e.startMs };
    if (t < e.startMs + e.durationMs) {
      return { mediaS: e.mediaStart + (t - e.startMs) / 1000, wallMs: t };
    }
  }
  return null;
}

/** Wall time of a media position, or null outside the map. */
export function mediaToWall(map: readonly MediaEntry[], mediaS: number): number | null {
  for (let i = map.length - 1; i >= 0; i--) {
    const e = map[i];
    if (e && mediaS >= e.mediaStart) {
      const offsetMs = (mediaS - e.mediaStart) * 1000;
      return offsetMs <= e.durationMs ? Math.round(e.startMs + offsetMs) : null;
    }
  }
  return null;
}

/**
 * The VOD window loaded for a seek to t: from 30 min before t, `maxSpanMs` long, kept inside
 * `bounds` (the range whose segments the page knows, so its media map matches the playlist).
 */
export function vodWindow(t: number, bounds: Span, maxSpanMs: number): Span {
  const startMs = clamp(t - 30 * MINUTE_MS, bounds.startMs, bounds.endMs);
  const endMs = Math.min(bounds.endMs, startMs + maxSpanMs);
  return { startMs, endMs: Math.max(endMs, startMs + 1) };
}

/** Segments that overlap the span (the server's VOD/clip selection rule). */
export function segmentsIn<T extends { startMs: number; endMs: number }>(
  segments: readonly T[],
  span: Span,
): T[] {
  return segments.filter((s) => s.startMs < span.endMs && s.endMs > span.startMs);
}

/** A clip request range from two marks in either order, or the reason it is not valid. */
export function clipRange(
  a: number | null,
  b: number | null,
): { ok: true; fromMs: number; toMs: number } | { ok: false; reason: string } {
  if (a === null || b === null) return { ok: false, reason: "Mark a start and an end." };
  const fromMs = Math.min(a, b);
  const toMs = Math.max(a, b);
  if (toMs - fromMs < 1000) return { ok: false, reason: "The clip must be at least 1 second." };
  if (toMs - fromMs > CLIP_MAX_SPAN_MS) {
    return { ok: false, reason: `Clips are at most ${CLIP_MAX_SPAN_MS / MINUTE_MS} minutes.` };
  }
  return { ok: true, fromMs, toMs };
}

/** "14:03:27" local time. */
export function formatClock(t: number): string {
  return new Date(t).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

// ---------------------------------------------------------------------------------------------
// Analytics marker lane: tracks as class-coloured blocks under the scrubber, and the time that
// was not analysed (coverage), so an empty lane is only read as "no events" where it was.

/** Blocks of the same class less than this many pixels apart are drawn (and hit) as one. */
export const MARKER_MERGE_PX = 2;
/** The narrowest block drawn, so a track of a few seconds stays visible on a day view. */
export const MARKER_MIN_PX = 2;
/** Drawing order: later classes are drawn on top and win hit tests where blocks overlap. */
export const MARKER_CLASS_ORDER: readonly DetectionClass[] = ["bird", "cat", "person", "dog"];
/**
 * The newest "analysing" coverage row counts up to now when it ended at most this long ago
 * (the server extends the open row every 60 s), so the present is not drawn as "not analysed".
 */
export const COVERAGE_GRACE_MS = 2 * MINUTE_MS;

export interface MarkerBlock {
  x: number;
  width: number;
  class: DetectionClass;
  /** Earliest start and latest end of the tracks in the block (open tracks end now). */
  startMs: number;
  endMs: number;
  /** Oldest first. */
  trackIds: number[];
}

/** End of a track for drawing: open tracks (endMs null) last until now. */
export function markerEndMs(marker: TrackMarker, nowMs: number): number {
  return marker.endMs ?? Math.max(marker.startMs, nowMs);
}

/**
 * Blocks for the tracks overlapping the view, per class in MARKER_CLASS_ORDER, each at least
 * MARKER_MIN_PX wide and inside [0, width]; blocks of one class closer than `mergePx` merge.
 */
export function markerBlocks(
  markers: readonly TrackMarker[],
  view: Span,
  width: number,
  nowMs: number,
  mergePx = MARKER_MERGE_PX,
): MarkerBlock[] {
  if (width <= 0 || view.endMs <= view.startMs) return [];
  const blocks: MarkerBlock[] = [];
  for (const cls of MARKER_CLASS_ORDER) {
    const tracks = markers
      .filter((m) => m.class === cls)
      .map((m) => ({ id: m.id, startMs: m.startMs, endMs: markerEndMs(m, nowMs) }))
      .filter(
        (m) => m.startMs < view.endMs && (m.endMs > view.startMs || m.startMs >= view.startMs),
      )
      .sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    let last: MarkerBlock | undefined;
    for (const t of tracks) {
      const w = Math.min(width, MARKER_MIN_PX);
      const x0 = Math.min(clamp(timeToX(t.startMs, view, width), 0, width), width - w);
      const x1 = clamp(timeToX(t.endMs, view, width), 0, width);
      const right = Math.max(x1, x0 + w);
      if (last && x0 - (last.x + last.width) < mergePx) {
        last.width = Math.max(last.width, right - last.x);
        last.endMs = Math.max(last.endMs, t.endMs);
        last.trackIds.push(t.id);
        continue;
      }
      last = {
        x: x0,
        width: right - x0,
        class: cls,
        startMs: t.startMs,
        endMs: t.endMs,
        trackIds: [t.id],
      };
      blocks.push(last);
    }
  }
  return blocks;
}

/**
 * The block under pixel x: one that contains x (the top-most class wins), else the nearest
 * within `tolerancePx` (fingers and 2 px blocks), else null.
 */
export function markerAt(
  blocks: readonly MarkerBlock[],
  x: number,
  tolerancePx = 4,
): MarkerBlock | null {
  let best: MarkerBlock | null = null;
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

/** Where "play this event" seeks: TRACK_PLAY_PREROLL_MS before its start, inside `bounds`. */
export function markerSeekMs(startMs: number, bounds: Span): number {
  return clamp(startMs - TRACK_PLAY_PREROLL_MS, bounds.startMs, bounds.endMs);
}

/**
 * The next (direction 1) or previous (-1) track from playhead t, by seek position, among the
 * tracks overlapping `bounds`. Seek positions within 1 s of t count as "here", so pressing next
 * right after jumping to a track moves on. Without a playhead, next is the first track and
 * previous is null.
 */
export function adjacentMarker(
  markers: readonly TrackMarker[],
  t: number | null,
  direction: 1 | -1,
  bounds: Span,
  nowMs: number,
): { marker: TrackMarker; seekMs: number } | null {
  const candidates = markers
    .filter((m) => m.startMs < bounds.endMs && markerEndMs(m, nowMs) > bounds.startMs)
    .map((m) => ({ marker: m, seekMs: markerSeekMs(m.startMs, bounds) }))
    .sort((a, b) => a.seekMs - b.seekMs || a.marker.startMs - b.marker.startMs);
  if (t === null) return direction === 1 ? (candidates[0] ?? null) : null;
  if (direction === 1) return candidates.find((c) => c.seekMs > t + 1000) ?? null;
  return candidates.findLast((c) => c.seekMs < t - 1000) ?? null;
}

/** Why a stretch of the lane was not analysed; "unknown" = no coverage row at all. */
export type AnalyticsOffState = Exclude<CoverageState, "analysing"> | "unknown";

export interface OffSpan extends Span {
  state: AnalyticsOffState;
}

/**
 * The parts of the view up to now that were NOT analysed, oldest first: coverage rows in any
 * state but "analysing", and time no row covers ("unknown"). Touching spans of one state merge.
 * The future is neither analysed nor off, so nothing after now is returned.
 */
export function analyticsOffSpans(
  coverage: readonly CoverageSpan[],
  view: Span,
  nowMs: number,
  graceMs = COVERAGE_GRACE_MS,
): OffSpan[] {
  const limit = Math.min(view.endMs, nowMs);
  if (limit <= view.startMs) return [];
  const rows = [...coverage].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const newest = rows.reduce<CoverageSpan | undefined>(
    (acc, r) => (acc && acc.endMs >= r.endMs ? acc : r),
    undefined,
  );
  const out: OffSpan[] = [];
  const push = (startMs: number, endMs: number, state: AnalyticsOffState) => {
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
      r === newest && r.state === "analysing" && nowMs - r.endMs <= graceMs
        ? Math.max(r.endMs, nowMs)
        : r.endMs;
    if (endMs <= cursor) continue;
    if (r.startMs > cursor) push(cursor, r.startMs, "unknown");
    if (r.state !== "analysing") push(Math.max(r.startMs, cursor), endMs, r.state);
    cursor = Math.max(cursor, endMs);
    if (cursor >= limit) break;
  }
  if (cursor < limit) push(cursor, limit, "unknown");
  return out;
}

/** The off state at time t, or null where t was analysed (or is outside every span). */
export function offStateAt(spans: readonly OffSpan[], t: number): AnalyticsOffState | null {
  return spans.find((s) => t >= s.startMs && t < s.endMs)?.state ?? null;
}

/** Pixel runs of spans in the view: clipped, touching runs merged, at least 1 px wide. */
export function spanBars(
  spans: readonly Span[],
  view: Span,
  width: number,
): { x: number; width: number }[] {
  const bars: { x: number; width: number }[] = [];
  const sorted = [...spans]
    .filter((s) => s.endMs > view.startMs && s.startMs < view.endMs)
    .sort((a, b) => a.startMs - b.startMs);
  for (const s of sorted) {
    const x0 = clamp(timeToX(s.startMs, view, width), 0, width);
    const x1 = clamp(timeToX(s.endMs, view, width), 0, width);
    const last = bars.at(-1);
    if (last && x0 <= last.x + last.width + 0.5) {
      last.width = Math.max(last.width, x1 - last.x);
      continue;
    }
    bars.push({ x: x0, width: Math.max(1, x1 - x0) });
  }
  return bars;
}

// Pure time/pixel math for the timeline scrubber and the wall-clock <-> media-time mapping of
// the playback source. No DOM here so it can be unit tested.
import { CLIP_MAX_SPAN_MS, type Gap, type TimelineSegment } from "@doggodash/shared/api";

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

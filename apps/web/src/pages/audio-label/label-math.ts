// Pure logic of the labelling page: the hour on screen, the B/H/W/G manual marks, stepping
// through episodes, the episode labels of keys 1-7, the waveform's pixel columns and the URL
// search. No DOM here so it can be unit tested.
import {
  AUDIO_LABEL_MAX_MS,
  AUDIO_LABELS,
  AUDIO_MANUAL_BARK_MS,
  type AudioLabel,
  type AudioLabelCreate,
  type AudioLabelKind,
  type AudioLabelPatch,
  type AudioLabelSpan,
  type AudioMarkers,
  type Waveform,
} from "@doggodash/shared/api";
import { HOUR_MS, localDayKey, type Span } from "../timeline/timeline-math.js";

/** ←/→ step of the playhead. */
export const LABEL_STEP_MS = 2_000;

/** Keys 1-7 give the selected episode these labels, in AUDIO_LABELS order. */
export const LABEL_KEYS: readonly AudioLabelKind[] = AUDIO_LABELS;

/** Keys that mark a manual label of a kind at the playhead. */
export const MARK_KEYS: Readonly<Record<string, AudioLabelKind>> = {
  b: "bark",
  h: "howl",
  w: "whine",
  g: "growl",
};

export type EpisodeMarker = AudioMarkers["episodes"][number];

// ---------------------------------------------------------------------------------------------
// URL search (?camera&day&hour)

export interface LabelSearch {
  camera?: string;
  /** Local day, YYYY-MM-DD. */
  day?: string;
  /** Local hour 0-23. */
  hour?: number;
}

export function parseLabelSearch(search: Record<string, unknown>): LabelSearch {
  const out: LabelSearch = {};
  const camera = search["camera"];
  if (typeof camera === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(camera)) out.camera = camera;
  const day = search["day"];
  if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)) out.day = day;
  const hour = Number(search["hour"]);
  if (search["hour"] !== undefined && Number.isInteger(hour) && hour >= 0 && hour <= 23) {
    out.hour = hour;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The hour on screen

/** Local hour `hour` of day `dayKey` (YYYY-MM-DD): one hour from that wall-clock time. */
export function hourSpan(dayKey: string, hour: number): Span {
  const [y, m, d] = dayKey.split("-").map(Number) as [number, number, number];
  const startMs = new Date(y, m - 1, d, hour, 0, 0, 0).getTime();
  return { startMs, endMs: startMs + HOUR_MS };
}

/** The local day and hour of t. */
export function dayHourOf(t: number): { day: string; hour: number } {
  return { day: localDayKey(t), hour: new Date(t).getHours() };
}

/** The day and hour `delta` hours away from (day, hour). */
export function shiftHour(day: string, hour: number, delta: number): { day: string; hour: number } {
  return dayHourOf(hourSpan(day, hour).startMs + delta * HOUR_MS);
}

function overlaps(a: Span, b: Span): boolean {
  return a.startMs < b.endMs && a.endMs > b.startMs;
}

/** Episodes overlapping the span, oldest first (open episodes run to now). */
export function episodesIn(
  episodes: readonly EpisodeMarker[],
  span: Span,
  nowMs: number,
): EpisodeMarker[] {
  return episodes
    .filter((e) =>
      overlaps({ startMs: e.startMs, endMs: e.endMs ?? Math.max(e.startMs + 1, nowMs) }, span),
    )
    .sort((a, b) => a.startMs - b.startMs || a.id - b.id);
}

/** The labelled span of the camera that overlaps the hour, if any (spans never overlap). */
export function spanForHour(
  spans: readonly AudioLabelSpan[],
  cameraId: string,
  hour: Span,
): AudioLabelSpan | null {
  return spans.find((s) => s.cameraId === cameraId && overlaps(s, hour)) ?? null;
}

/** Whether the span covers the whole hour. */
export function coversHour(span: Span, hour: Span): boolean {
  return span.startMs <= hour.startMs && span.endMs >= hour.endMs;
}

// ---------------------------------------------------------------------------------------------
// Manual marks (B/H/W/G)

export type MarkAction =
  | { kind: "create"; body: AudioLabelCreate }
  | { kind: "extend"; labelId: number; patch: AudioLabelPatch };

/**
 * What pressing the key of `label` at playhead t does: inside a manual label of that kind it
 * extends the label to t + AUDIO_MANUAL_BARK_MS (and counts one more bark for "bark"); anywhere
 * else it creates an AUDIO_MANUAL_BARK_MS label from t. Labels stay at most AUDIO_LABEL_MAX_MS.
 */
export function markAt(
  labels: readonly AudioLabel[],
  cameraId: string,
  t: number,
  label: AudioLabelKind,
): MarkAction {
  const inside = labels
    .filter(
      (l) =>
        l.source === "manual" &&
        l.cameraId === cameraId &&
        l.label === label &&
        t >= l.startMs &&
        t <= l.endMs,
    )
    .sort((a, b) => b.startMs - a.startMs)[0];
  if (inside) {
    const endMs = Math.min(
      inside.startMs + AUDIO_LABEL_MAX_MS,
      Math.max(inside.endMs, t + AUDIO_MANUAL_BARK_MS),
    );
    const patch: AudioLabelPatch = { endMs };
    if (label === "bark") patch.barkCount = (inside.barkCount ?? 1) + 1;
    return { kind: "extend", labelId: inside.id, patch };
  }
  const body: AudioLabelCreate = {
    cameraId,
    startMs: t,
    endMs: t + AUDIO_MANUAL_BARK_MS,
    label,
  };
  if (label === "bark") body.barkCount = 1;
  return { kind: "create", body };
}

// ---------------------------------------------------------------------------------------------
// Episodes (N/P, keys 1-7)

/**
 * The next (1) or previous (-1) episode from `fromMs` (the selected episode's start, or the
 * playhead); without a position, next is the first episode and previous is null.
 */
export function adjacentEpisode(
  episodes: readonly EpisodeMarker[],
  from: { startMs: number; id?: number } | null,
  direction: 1 | -1,
): EpisodeMarker | null {
  const sorted = [...episodes].sort((a, b) => a.startMs - b.startMs || a.id - b.id);
  if (from === null) return direction === 1 ? (sorted[0] ?? null) : null;
  const after = (e: EpisodeMarker) =>
    e.startMs > from.startMs ||
    (e.startMs === from.startMs && from.id !== undefined && e.id > from.id);
  const before = (e: EpisodeMarker) =>
    e.startMs < from.startMs ||
    (e.startMs === from.startMs && from.id !== undefined && e.id < from.id);
  if (direction === 1) return sorted.find(after) ?? null;
  return sorted.findLast(before) ?? null;
}

/** The label request that gives `episode` the label (it upserts the episode's one label). */
export function episodeLabelBody(
  cameraId: string,
  episode: Pick<EpisodeMarker, "id" | "startMs" | "endMs">,
  label: AudioLabelKind,
  nowMs: number,
): AudioLabelCreate {
  const end = episode.endMs ?? Math.max(episode.startMs, nowMs);
  return {
    cameraId,
    episodeId: episode.id,
    startMs: episode.startMs,
    endMs: Math.min(end, episode.startMs + AUDIO_LABEL_MAX_MS),
    label,
  };
}

/** The item whose [startMs, endMs] contains t, else the nearest within `toleranceMs`. */
export function rangeAt<T extends { startMs: number; endMs: number | null }>(
  items: readonly T[],
  t: number,
  toleranceMs: number,
  nowMs: number,
): T | null {
  let best: T | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const end = item.endMs ?? Math.max(item.startMs, nowMs);
    const distance = t < item.startMs ? item.startMs - t : t > end ? t - end : 0;
    if (distance <= toleranceMs && distance < bestDistance) {
      best = item;
      bestDistance = distance;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Waveform

/**
 * One value per pixel column of the view: the largest peak (0..255) of the buckets in the
 * column, -1 where nothing was recorded, null where the waveform has no data.
 */
export function waveformColumns(waveform: Waveform, view: Span, width: number): (number | null)[] {
  const columns = Math.max(0, Math.floor(width));
  const out: (number | null)[] = [];
  const spanMs = view.endMs - view.startMs;
  if (columns === 0 || spanMs <= 0) return out;
  for (let x = 0; x < columns; x++) {
    const t0 = view.startMs + (x / columns) * spanMs;
    const t1 = view.startMs + ((x + 1) / columns) * spanMs;
    const i0 = Math.floor((t0 - waveform.firstMs) / waveform.bucketMs);
    const i1 = Math.max(i0 + 1, Math.ceil((t1 - waveform.firstMs) / waveform.bucketMs));
    let value: number | null = null;
    for (let i = Math.max(0, i0); i < Math.min(waveform.peaks.length, i1); i++) {
      const p = waveform.peaks[i];
      if (p === undefined) continue;
      value = value === null ? p : Math.max(value, p);
    }
    out.push(value);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Evaluation

/** "83 %" or "–" when the ratio is undefined. */
export function formatRatio(value: number | null): string {
  return value === null ? "–" : `${Math.round(value * 100)} %`;
}

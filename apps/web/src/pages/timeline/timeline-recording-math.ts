// Pure math and wording of the recording activity (GET /api/summaries/...): the tier band under
// the scrubber's segment bar, the local hour of the "This hour" sheet, how long footage is kept
// ("Kept until 12 Jan (dog footage)") and the one-line recording facts. No DOM.
import type {
  Dog,
  KeptBy,
  RecordingActivity,
  RecordingBucket,
  RetentionTier,
  WindowRecording,
} from "@doggodash/shared/api";
import { formatDuration } from "../storage/format.js";
import { KEPT_BY_LABELS } from "../storage/tier-style.js";
import { type Span, timeToX } from "./timeline-math.js";

/** Band pieces narrower than this are widened, so one 60 s segment stays visible on a day. */
export const BAND_MIN_PX = 1;

export interface RecordingBand {
  x: number;
  width: number;
  tier: RetentionTier;
  /** False: some footage has no activity facts yet (drawn hatched). */
  summarised: boolean;
  startMs: number;
  endMs: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * The buckets overlapping the view as x ranges inside [0, width], oldest first; touching pieces
 * (less than one pixel apart) of the same tier and summarised state merge.
 */
export function recordingBands(
  buckets: readonly RecordingBucket[],
  view: Span,
  width: number,
): RecordingBand[] {
  if (width <= 0 || view.endMs <= view.startMs) return [];
  const out: RecordingBand[] = [];
  const sorted = buckets
    .filter((b) => b.startMs < view.endMs && b.endMs > view.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  for (const b of sorted) {
    const x0 = clamp(timeToX(b.startMs, view, width), 0, width);
    const x1 = clamp(timeToX(b.endMs, view, width), 0, width);
    const w = Math.min(width, BAND_MIN_PX);
    const left = Math.min(x0, width - w);
    const right = Math.max(x1, left + w);
    const last = out[out.length - 1];
    if (
      last &&
      last.tier === b.tier &&
      last.summarised === b.summarised &&
      left - (last.x + last.width) < 1
    ) {
      last.width = Math.max(last.width, right - last.x);
      last.endMs = Math.max(last.endMs, b.endMs);
      continue;
    }
    out.push({
      x: left,
      width: right - left,
      tier: b.tier,
      summarised: b.summarised,
      startMs: b.startMs,
      endMs: b.endMs,
    });
  }
  return out;
}

/** The band containing x, else null. */
export function recordingBandAt(bands: readonly RecordingBand[], x: number): RecordingBand | null {
  return bands.find((b) => x >= b.x && x <= b.x + b.width) ?? null;
}

/** The local clock hour holding `ms` (60 min; DST changes shift the wall clock, not the span). */
export function hourOf(ms: number): Span {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  const startMs = d.getTime();
  return { startMs, endMs: startMs + 3_600_000 };
}

/** The hour `delta` hours before or after `hour`. */
export function shiftHour(hour: Span, delta: number): Span {
  return hourOf(hour.startMs + delta * 3_600_000 + 1);
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** "12 Jan", with the year when it is not the year of `nowMs` ("12 Jan 2027"). */
export function formatDayMonth(ms: number, nowMs: number): string {
  const d = new Date(ms);
  const date = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === new Date(nowMs).getFullYear() ? date : `${date} ${d.getFullYear()}`;
}

export interface Kept {
  /** null: pinned without an end. */
  keptUntilMs: number | null;
  keptBy: KeptBy;
}

/**
 * The earliest end of life over the buckets (the conservative "parts may go from" date): the
 * smallest keptUntilMs, or pinned without an end when every bucket is; null without buckets.
 */
export function earliestKept(buckets: readonly RecordingBucket[]): Kept | null {
  let best: Kept | null = null;
  for (const b of buckets) {
    if (b.keptUntilMs === null) {
      best ??= { keptUntilMs: null, keptBy: b.keptBy };
      continue;
    }
    if (best === null || best.keptUntilMs === null || b.keptUntilMs < best.keptUntilMs) {
      best = { keptUntilMs: b.keptUntilMs, keptBy: b.keptBy };
    }
  }
  return best;
}

/** "kept until 12 Jan (dog footage)", "kept until the label is removed (pinned)", "due ...". */
export function keptPhrase(kept: Kept, nowMs: number): string {
  const why = KEPT_BY_LABELS[kept.keptBy];
  if (kept.keptUntilMs === null) return `kept until the label is removed (${why})`;
  if (kept.keptUntilMs <= nowMs) return `due for deletion (${why})`;
  return `kept until ${formatDayMonth(kept.keptUntilMs, nowMs)} (${why})`;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface FootageLineText {
  text: string;
  /** The free-space guard has deleted footage: this footage may go before the date. */
  guardWarning: string | null;
}

/** The drawers' footage line from the recording activity over an event (step "segment"). */
export function footageLineText(activity: RecordingActivity, nowMs: number): FootageLineText {
  const kept = earliestKept(activity.buckets);
  if (kept === null) return { text: "Footage deleted", guardWarning: null };
  return {
    text: `Footage ${keptPhrase(kept, nowMs)}`,
    guardWarning: activity.guardTier !== null ? "may go sooner: disk is low" : null,
  };
}

/** The hour sheet's "Kept until 12 Jan (dog footage)" line; null without footage. */
export function keptLine(buckets: readonly RecordingBucket[], nowMs: number): string | null {
  const kept = earliestKept(buckets);
  return kept === null ? null : capitalise(keptPhrase(kept, nowMs));
}

/** "52 min recorded, 41 min analysed, movement 6 min, active 3 min". */
export function recordingFactsLine(r: WindowRecording): string {
  if (r.recordedMs === 0) return "Nothing recorded";
  return `${formatDuration(r.recordedMs)} recorded, ${formatDuration(r.analysedMs)} analysed, movement ${formatDuration(r.motionMs)}, active ${formatDuration(r.activeMs)}`;
}

/** A dog key of a summary: a dog's name, an unidentified dog, or a held-out one (never named). */
export function dogKeyLabel(dogKey: number, dogs: readonly Pick<Dog, "id" | "name">[]): string {
  if (dogKey === -2) return "A dog (blind review)";
  if (dogKey <= 0) return "A dog (not identified)";
  return dogs.find((d) => d.id === dogKey)?.name ?? `Dog #${dogKey}`;
}

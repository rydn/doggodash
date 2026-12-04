// Names and colours of bark kinds, attributions, reviews and end reasons, plus the pure helpers
// of the barks tab and drawer (clip window, score strip, review keys). No DOM.
import {
  AUDIO_LABELS,
  type AudioLabelKind,
  BARK_KINDS,
  BARK_PLAY_PREROLL_MS,
  type BarkAttribution,
  type BarkEndReason,
  type BarkEpisodeSummary,
  type BarkKind,
  type BarkReview,
  type KindThresholds,
  type KindThresholdsPatch,
  type WindowScores,
} from "@doggodash/shared/api";
import {
  AUDIO_LABEL_NAMES,
  BARK_KIND_COLORS,
  BARK_KIND_LABELS,
  BARK_REVIEW_LABELS,
} from "../../audio-label/labels.js";

/** Kind names and colours are the labelling page's, so chips match the timeline's bark lane. */
export const KIND_LABELS: Readonly<Record<BarkKind, string>> = BARK_KIND_LABELS;
export const KIND_COLORS: Readonly<Record<BarkKind, string>> = BARK_KIND_COLORS;

export const ATTRIBUTION_LABELS: Readonly<Record<BarkAttribution, string>> = {
  pending: "Not attributed yet",
  visible: "Dog in view",
  other_camera: "Dog seen on another camera",
  unattributed: "No dog in view",
};

export const REVIEW_LABELS: Readonly<Record<BarkReview, string>> = BARK_REVIEW_LABELS;

export const BARK_END_REASON_LABELS: Readonly<Record<BarkEndReason, string>> = {
  quiet: "Went quiet",
  max_duration: "Reached the maximum episode length",
  paused: "Listening paused (talk-back)",
  stream_lost: "Stream lost",
  disabled: "Bark detection turned off",
  shutdown: "Analyser stopped",
  daemon_restart: "Analyser restarted",
};

export function audioLabelText(label: AudioLabelKind): string {
  return AUDIO_LABEL_NAMES[label];
}

/** The review buttons of the drawer in key order: key "1" is bark … "7" is unsure. */
export const REVIEW_CHOICES: readonly { label: AudioLabelKind; text: string; key: string }[] =
  AUDIO_LABELS.map((label, i) => ({ label, text: AUDIO_LABEL_NAMES[label], key: String(i + 1) }));

/** The review label key ("1".."7") pressed, or null. */
export function reviewForKey(key: string): AudioLabelKind | null {
  return REVIEW_CHOICES.find((c) => c.key === key)?.label ?? null;
}

/** Played when the episode has no stored clip window: the preroll plus 5 s (8 s in all). */
export const BARK_FALLBACK_CLIP_MS = 8_000;

/** The wall-time window the drawer plays and saves: the episode's clip, else 8 s from preroll. */
export function barkClipWindow(
  ep: Pick<BarkEpisodeSummary, "startMs" | "clipStartMs" | "clipEndMs">,
): { startMs: number; endMs: number } {
  if (ep.clipStartMs !== null && ep.clipEndMs !== null && ep.clipEndMs > ep.clipStartMs) {
    return { startMs: ep.clipStartMs, endMs: ep.clipEndMs };
  }
  const startMs = Math.max(0, ep.startMs - BARK_PLAY_PREROLL_MS);
  return { startMs, endMs: startMs + BARK_FALLBACK_CLIP_MS };
}

/** Where "Play" in the timeline starts: a few seconds before the episode. */
export function barkPlayMs(ep: Pick<BarkEpisodeSummary, "startMs">): number {
  return Math.max(0, ep.startMs - BARK_PLAY_PREROLL_MS);
}

/** How long the episode lasted; open episodes run to `nowMs`. */
export function episodeDurationMs(
  ep: Pick<BarkEpisodeSummary, "startMs" | "endMs">,
  nowMs: number,
): number {
  return Math.max(0, (ep.endMs ?? nowMs) - ep.startMs);
}

/** "86 %", or "-" for null. */
export function percentText(value: number | null): string {
  return value === null ? "-" : `${Math.round(value * 100)} %`;
}

/** The threshold of each kind on one camera: its overrides over the global settings. */
export function effectiveThresholds(
  global: KindThresholds,
  overrides: KindThresholdsPatch | undefined,
): KindThresholds {
  const out = { ...global };
  for (const kind of BARK_KINDS) {
    const value = overrides?.[kind];
    if (value !== undefined) out[kind] = value;
  }
  return out;
}

/**
 * SVG polyline points of one kind's window scores in a width x height box (y = 0 at the top =
 * score 1). One point per window; a single window draws a flat line across.
 */
export function scoreStripPoints(values: readonly number[], width: number, height: number): string {
  if (values.length === 0) return "";
  const y = (v: number) => round2(height - (Math.min(255, Math.max(0, v)) / 255) * height);
  if (values.length === 1) {
    const only = y(values[0] ?? 0);
    return `0,${only} ${width},${only}`;
  }
  const step = width / (values.length - 1);
  return values.map((v, i) => `${round2(i * step)},${y(v)}`).join(" ");
}

/** The y of a threshold line in the same box. */
export function thresholdY(threshold: number, height: number): number {
  return round2(height - Math.min(1, Math.max(0, threshold)) * height);
}

/** Kinds whose strip is worth drawing: any window over zero, in kind order. */
export function scoredKinds(scores: WindowScores, kinds: readonly BarkKind[]): BarkKind[] {
  return kinds.filter((k) => scores[k].some((v) => v > 0));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

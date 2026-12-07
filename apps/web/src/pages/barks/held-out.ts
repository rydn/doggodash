// The blind-review rule of bark episodes, shared by the review queue, the barks hub and the home
// feed. An episode is held out when it overlaps a held-out labelled span of its camera: the same
// overlap rule the server's audio export applies (apps/server/src/audio/export.ts inHeldOut), so
// an episode that starts just before a held-out hour and runs into it is blind too. Pure.
import type { AudioLabelSpan, BarkEpisodeSummary } from "@doggodash/shared/api";

export type HeldOutSpan = Pick<AudioLabelSpan, "cameraId" | "startMs" | "endMs" | "heldOut">;
export type HeldOutEpisode = Pick<BarkEpisodeSummary, "cameraId" | "startMs" | "endMs">;

/**
 * The episode overlaps a held-out span of its camera. An open episode (endMs null) still runs,
 * so it counts up to any later span; a zero-length one counts as its start millisecond.
 */
export function isEpisodeHeldOut(ep: HeldOutEpisode, spans: readonly HeldOutSpan[]): boolean {
  const fromMs = ep.startMs;
  const toMs = Math.max(ep.endMs ?? Number.POSITIVE_INFINITY, fromMs + 1);
  return spans.some(
    (s) => s.heldOut && s.cameraId === ep.cameraId && s.startMs < toMs && s.endMs > fromMs,
  );
}

/**
 * The episode must be shown blind (no detected kind, colour, count or confidence): it is held
 * out, or the spans are not known yet (`undefined`), so nothing leaks while they load.
 */
export function isEpisodeBlind(
  ep: HeldOutEpisode,
  spans: readonly HeldOutSpan[] | undefined,
): boolean {
  return spans === undefined || isEpisodeHeldOut(ep, spans);
}

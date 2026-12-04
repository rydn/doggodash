// Bark fixtures for the events page's Barks tab and drawer, parsed with the shared schemas so
// they cannot drift from the contracts (the audio routes are built separately). Synthetic only.
import {
  type AudioLabel,
  audioLabelSchema,
  type BarkEpisodeDetail,
  type BarkEpisodeSummary,
  barkEpisodeDetailSchema,
  barkEpisodeSummarySchema,
} from "@doggodash/shared/api";

export const BARK_T0 = Date.UTC(2026, 11, 4, 10, 0, 0);

export function episodeFixture(overrides: Partial<BarkEpisodeSummary> = {}): BarkEpisodeSummary {
  const startMs = overrides.startMs ?? BARK_T0;
  return barkEpisodeSummarySchema.parse({
    id: 1,
    cameraId: "fake-1",
    startMs,
    endMs: startMs + 4_000,
    kind: "bark",
    barkCount: 3,
    confidence: 0.86,
    peakScore: 0.93,
    attribution: "visible",
    trackId: 7,
    attributionConfidence: 0.8,
    review: "unreviewed",
    duplicateOfId: null,
    clipStartMs: startMs - 3_000,
    clipEndMs: startMs + 5_000,
    endReason: "quiet",
    ...overrides,
  });
}

export function labelFixture(overrides: Partial<AudioLabel> = {}): AudioLabel {
  return audioLabelSchema.parse({
    id: 40,
    cameraId: "fake-1",
    episodeId: 1,
    startMs: BARK_T0,
    endMs: BARK_T0 + 4_000,
    label: "bark",
    barkCount: null,
    source: "episode",
    note: null,
    createdMs: BARK_T0 + 60_000,
    updatedMs: BARK_T0 + 60_000,
    ...overrides,
  });
}

/** Four windows per kind, every 960 ms from the episode's start. */
export function episodeDetailFixture(
  overrides: Partial<BarkEpisodeDetail> = {},
): BarkEpisodeDetail {
  const summary = episodeFixture(overrides);
  return barkEpisodeDetailSchema.parse({
    ...summary,
    peaks: { bark: 0.93, howl: 0.1, whine: 0.05, growl: 0, dog: 0.97 },
    scores: {
      hopMs: 960,
      firstMs: summary.startMs,
      bark: [40, 237, 200, 90],
      howl: [10, 25, 20, 5],
      whine: [0, 12, 8, 0],
      growl: [0, 0, 0, 0],
    },
    meanScore: 0.6,
    peakMs: summary.startMs + 960,
    peakDbfs: -12.4,
    windows: 4,
    positiveWindows: 2,
    tagger: "yamnet",
    headVersion: 2,
    continuationOfId: null,
    label: null,
    candidates: [
      { trackId: 7, cameraId: "fake-1", overlap: 0.9 },
      { trackId: 9, cameraId: "fake-2", overlap: 0.3 },
    ],
    ...overrides,
  });
}

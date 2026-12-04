// Audio fixtures for the labelling page and the timeline's bark lane, parsed with the shared
// schemas so they cannot drift from the contracts (the server routes are built separately).
import {
  type AudioEvaluation,
  type AudioLabel,
  type AudioLabelSpan,
  type AudioMarkers,
  audioEvaluationSchema,
  audioLabelSchema,
  audioLabelSpanSchema,
  audioMarkersSchema,
  type Waveform,
  waveformSchema,
} from "@doggodash/shared/api";

/** 12:00 local on 3 Dec 2026, the hour most fixtures sit in. */
export const LABEL_DAY = "2026-12-03";
export const LABEL_HOUR = 12;
export const localAt = (h: number, m = 0, s = 0) => new Date(2026, 11, 3, h, m, s).getTime();
export const HOUR_START = localAt(LABEL_HOUR);
export const HOUR_END = HOUR_START + 3_600_000;

export function audioMarkersFixture(value: Partial<AudioMarkers> = {}): AudioMarkers {
  return audioMarkersSchema.parse({
    episodes: [],
    labels: [],
    coverage: [{ startMs: HOUR_START - 3_600_000, endMs: HOUR_END, state: "listening" }],
    ...value,
  });
}

export function episodeMarker(
  overrides: Partial<AudioMarkers["episodes"][number]> = {},
): AudioMarkers["episodes"][number] {
  return {
    id: 1,
    startMs: localAt(12, 10),
    endMs: localAt(12, 10, 4),
    kind: "bark",
    review: "unreviewed",
    ...overrides,
  };
}

export function audioLabelFixture(overrides: Partial<AudioLabel> = {}): AudioLabel {
  return audioLabelSchema.parse({
    id: 7,
    cameraId: "fake-1",
    episodeId: null,
    startMs: localAt(12, 20),
    endMs: localAt(12, 20, 1),
    label: "bark",
    barkCount: 1,
    source: "manual",
    note: null,
    createdMs: HOUR_END,
    updatedMs: HOUR_END,
    ...overrides,
  });
}

export function labelSpanFixture(overrides: Partial<AudioLabelSpan> = {}): AudioLabelSpan {
  return audioLabelSpanSchema.parse({
    id: 5,
    cameraId: "fake-1",
    startMs: HOUR_START,
    endMs: HOUR_END,
    complete: false,
    heldOut: false,
    note: null,
    createdMs: HOUR_END,
    updatedMs: HOUR_END,
    counts: { episodes: 2, unreviewed: 1, labels: 1 },
    ...overrides,
  });
}

export function waveformFixture(overrides: Partial<Waveform> = {}): Waveform {
  return waveformSchema.parse({
    bucketMs: 100,
    firstMs: HOUR_START,
    peaks: [0, 10, 200, -1, 40],
    ...overrides,
  });
}

export function evaluationFixture(overrides: Partial<AudioEvaluation> = {}): AudioEvaluation {
  return audioEvaluationSchema.parse({
    hours: [
      {
        cameraId: "fake-1",
        hourStartMs: Date.UTC(2026, 11, 3, 12),
        coveredMs: 3_600_000,
        manualEpisodes: 4,
        detectedEpisodes: 4,
        manualBarks: 12,
        detectedBarks: 10,
        withinTolerance: true,
      },
      {
        cameraId: "fake-1",
        hourStartMs: Date.UTC(2026, 11, 3, 13),
        coveredMs: 2_400_000,
        manualEpisodes: 2,
        detectedEpisodes: 5,
        manualBarks: 3,
        detectedBarks: 9,
        withinTolerance: false,
      },
    ],
    totals: {
      hours: 2,
      hoursWithin: 1,
      manualEpisodes: 6,
      detectedEpisodes: 9,
      matched: 5,
      precision: 5 / 9,
      recall: 5 / 6,
      f1: 2 / 3,
      manualBarks: 15,
      detectedBarks: 19,
    },
    incompleteSpans: 0,
    unreviewed: 0,
    ...overrides,
  });
}

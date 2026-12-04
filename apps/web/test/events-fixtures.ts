// Analytics fixtures for the events page and the marker lane, parsed with the shared schemas so
// they cannot drift from the contracts (the server routes are built separately).
import {
  apiPath,
  apiRoutes,
  type Markers,
  markersSchema,
  type TrackDetail,
  type TrackSummary,
  trackDetailSchema,
  trackSummarySchema,
  type Zone,
  zoneSchema,
} from "@doggodash/shared/api";

export const EVENT_T0 = Date.UTC(2026, 11, 3, 12, 0, 0);

export function trackFixture(overrides: Partial<TrackSummary> = {}): TrackSummary {
  const id = overrides.id ?? 1;
  return trackSummarySchema.parse({
    id,
    cameraId: "fake-1",
    class: "dog",
    startMs: EVENT_T0,
    endMs: EVENT_T0 + 90_000,
    lastSeenMs: EVENT_T0 + 90_000,
    endReason: "lost",
    presetId: null,
    maxScore: 0.97,
    medianScore: 0.91,
    stationaryMs: 60_000,
    movingMs: 30_000,
    thumbState: "done",
    thumbnailUrl: apiPath(apiRoutes.analytics.thumbnail.path, { trackId: id }),
    ...overrides,
  });
}

export function trackDetailFixture(overrides: Partial<TrackDetail> = {}): TrackDetail {
  const summary = trackFixture(overrides);
  return trackDetailSchema.parse({
    ...summary,
    uuid: "01938a4e-7c00-7000-8000-000000000001",
    poseLogId: null,
    sampleCount: 90,
    best: { tsMs: summary.startMs + 20_000, box: { x: 0.4, y: 0.5, w: 0.2, h: 0.25 } },
    samples: [
      {
        tsMs: summary.startMs,
        box: { x: 0.1, y: 0.5, w: 0.2, h: 0.25 },
        score: 0.8,
        stationary: false,
      },
    ],
    zones: [{ zoneId: 3, name: "Lawn", enterMs: summary.startMs + 5_000, exitMs: null }],
    segments: [
      {
        id: 11,
        startMs: summary.startMs - 30_000,
        endMs: summary.startMs + 30_000,
        stream: "main",
        hasGap: false,
      },
    ],
    ...overrides,
  });
}

export function zoneFixture(overrides: Partial<Zone> = {}): Zone {
  return zoneSchema.parse({
    id: 3,
    cameraId: "fake-1",
    presetId: 1,
    name: "Lawn",
    kind: "include",
    polygon: [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.5, 0.9],
    ],
    inertia: 3,
    classes: null,
    enabled: true,
    createdMs: EVENT_T0,
    updatedMs: EVENT_T0,
    ...overrides,
  });
}

export function markersFixture(value: Markers): Markers {
  return markersSchema.parse(value);
}

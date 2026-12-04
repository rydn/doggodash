// Fixture responses for the zone editor, the camera's detection settings and the health page's
// analytics card, parsed with the shared schemas so they cannot drift from the contracts. The
// server routes are built in parallel (phase 2 P9/P10); these follow packages/shared only.
import {
  type AnalyticsStatus,
  analyticsStatusSchema,
  type CameraDetection,
  cameraDetectionSchema,
  type PoseLogEntry,
  poseLogEntrySchema,
  type Zone,
  zoneSchema,
} from "@doggodash/shared/api";

export const ANALYTICS_T0 = Date.UTC(2026, 11, 4, 9, 0, 0);

export function zoneFixture(overrides: Partial<Zone> = {}): Zone {
  return zoneSchema.parse({
    id: 1,
    cameraId: "fake-1",
    presetId: 1,
    name: "Lawn",
    kind: "include",
    polygon: [
      [0.1, 0.5],
      [0.9, 0.5],
      [0.9, 0.95],
      [0.1, 0.95],
    ],
    inertia: 3,
    classes: null,
    enabled: true,
    createdMs: ANALYTICS_T0,
    updatedMs: ANALYTICS_T0,
    ...overrides,
  });
}

/** Where ptzStateFixture's preset "Lawn" (id 1) points. */
export const LAWN_POSITION = { pan: 0.5, tilt: 0, zoom: 0 };

export function poseEntryFixture(overrides: Partial<PoseLogEntry> = {}): PoseLogEntry {
  return poseLogEntrySchema.parse({
    id: 10,
    tsMs: ANALYTICS_T0,
    event: "move_end",
    position: LAWN_POSITION,
    presetId: 1,
    source: "user",
    userId: 1,
    ...overrides,
  });
}

export function detectionFixture(overrides: Partial<CameraDetection> = {}): CameraDetection {
  return cameraDetectionSchema.parse({
    cameraId: "fake-1",
    enabled: true,
    overrides: {},
    updatedMs: null,
    ...overrides,
  });
}

export function analyticsStatusFixture(overrides: Partial<AnalyticsStatus> = {}): AnalyticsStatus {
  return analyticsStatusSchema.parse({
    state: "running",
    detail: null,
    sinceMs: ANALYTICS_T0,
    daemon: {
      version: "0.1.0",
      bootId: "0193a0f0-0000-7000-8000-000000000001",
      protocolVersion: 1,
      connectedSinceMs: ANALYTICS_T0,
    },
    ep: { active: "cpu", coreml: "compiling", error: null },
    model: { name: "rfdetr-n", sha256: "ab".repeat(32), inputSize: 384 },
    rssBytes: 412_000_000,
    spool: { bytes: 2_000_000, oldestMs: ANALYTICS_T0, droppedUpdates: 0 },
    lastHealthMs: ANALYTICS_T0,
    audioModel: { name: "yamnet", sha256: "cd".repeat(32), headVersion: 2 },
    cameras: [
      {
        cameraId: "fake-1",
        enabled: true,
        state: "analysing",
        reason: null,
        sinceMs: ANALYTICS_T0,
        health: {
          fpsIn: 10,
          fpsInferred: 5,
          framesDropped: 3,
          decodeRestarts: 1,
          inferMsP50: 21.4,
          inferMsP95: 38.9,
          lastFrameMs: ANALYTICS_T0,
          main: {
            state: "analysing",
            reason: null,
            fpsIn: 5,
            tilePassesPerS: 1,
            cropsPerS: 4.8,
            inferPerS: 5.8,
            tilePassesSkipped: 2,
            staleFrames: 0,
            staticMasked: 1,
          },
        },
        coverageToday: 0.874,
        audio: {
          state: "listening",
          levelDbfs: -42.4,
          floorDbfs: -61,
          gateOpenRatio: 0.12,
          inferMsP95: 18.2,
          chunksDropped: 0,
          restarts: 1,
          openEpisodeId: null,
        },
      },
      {
        cameraId: "fake-2",
        enabled: true,
        state: "paused",
        reason: "talk",
        sinceMs: ANALYTICS_T0,
        health: null,
        coverageToday: null,
      },
    ],
    ...overrides,
  });
}

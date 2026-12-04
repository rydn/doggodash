// Fixture responses for the timeline, storage, health and settings pages, parsed with the shared
// schemas so they cannot drift from the contracts.
import {
  defaultAnalyticsSettings,
  type Notification,
  notificationSchema,
  type Settings,
  type Storage,
  type SystemStatus,
  settingsSchema,
  storageSchema,
  systemStatusSchema,
  type Timeline,
  timelineSchema,
} from "@doggodash/shared/api";

export const FIXTURE_T0 = Date.UTC(2026, 11, 3, 12, 0, 0);

export function storageFixture(overrides: Partial<Storage> = {}): Storage {
  return storageSchema.parse({
    volume: { path: "/Volumes/Footage", mounted: true, totalBytes: 1_000e9, freeBytes: 250e9 },
    thresholdBytes: 50e9,
    retentionDays: 14,
    cameras: [
      {
        cameraId: "fake-1",
        bytes: 400e9,
        oldestMs: FIXTURE_T0 - 13 * 86_400_000,
        gbPerDay7d: 28.4,
      },
      { cameraId: "fake-2", bytes: 350e9, oldestMs: null, gbPerDay7d: 25 },
    ],
    projectedDaysLeft: 4.6,
    lastRetentionRun: { atMs: FIXTURE_T0, deletedSegments: 12, freedBytes: 3e9 },
    ...overrides,
  });
}

export function settingsFixture(overrides: Partial<Settings> = {}): Settings {
  return settingsSchema.parse({
    retentionDays: 14,
    minFreeGib: 50,
    minFreePercent: 5,
    notify: { cameraOffline: true, diskLow: true, recorderDegraded: true },
    analytics: defaultAnalyticsSettings(),
    ...overrides,
  });
}

export function systemStatusFixture(overrides: Partial<SystemStatus> = {}): SystemStatus {
  return systemStatusSchema.parse({
    processes: [
      {
        name: "go2rtc",
        state: "running",
        pid: 4242,
        restarts24h: 0,
        uptimeMs: 3_600_000,
        recentLog: ["listening"],
      },
      {
        name: "recorder:fake-1",
        state: "backoff",
        restarts24h: 3,
        lastExitCode: 1,
        recentLog: ["Connection refused", "exiting"],
      },
    ],
    go2rtcVersion: "1.10.0",
    db: { bytes: 12_000_000, lastBackupMs: FIXTURE_T0 },
    versions: { app: "0.0.0", node: "26.13.1" },
    ...overrides,
  });
}

export function notificationFixture(overrides: Partial<Notification> = {}): Notification {
  return notificationSchema.parse({
    id: 1,
    tsMs: FIXTURE_T0,
    kind: "camera_offline",
    cameraId: "fake-1",
    title: "Fake 1 is offline",
    body: "No video for 2 minutes.",
    priority: 4,
    sentMs: null,
    attempts: 2,
    error: "ntfy unreachable",
    ...overrides,
  });
}

/** A day with three main segments, one degraded segment and a gap. */
export function timelineFixture(dayStartMs: number): Timeline {
  const m = (i: number) => dayStartMs + i * 60_000;
  return timelineSchema.parse({
    segments: [
      { id: 1, startMs: m(600), endMs: m(601), stream: "main", hasGap: false },
      { id: 2, startMs: m(601), endMs: m(602), stream: "main", hasGap: false },
      { id: 3, startMs: m(602), endMs: m(603), stream: "sub", hasGap: false },
      { id: 4, startMs: m(610), endMs: m(611), stream: "main", hasGap: true },
    ],
    gaps: [{ startMs: m(603), endMs: m(610) }],
  });
}

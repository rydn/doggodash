// Fixtures of the home dashboard, parsed with the shared schemas. Synthetic data only: dogs are
// "Dog A" / "Dog B" (identity-fixtures), cameras "Garden" / "Hall".
import { type Notification, notificationSchema } from "@doggodash/shared/api";
import { episodeFixture } from "./audio-fixtures.js";
import { trackFixture } from "./events-fixtures.js";
import { cameraFixture } from "./fixtures.js";
import { DOGS } from "./identity-fixtures.js";
import { overviewFixture, statsDayFixture } from "./stats-fixtures.js";

/** "Now" of the home tests: a fixed local afternoon so the time groups are predictable. */
export const HOME_NOW = new Date(2026, 11, 7, 15, 0, 0).getTime();
export const MIN = 60_000;
export const HOUR = 60 * MIN;

export function notificationFixture(overrides: Partial<Notification> = {}): Notification {
  return notificationSchema.parse({
    id: 1,
    tsMs: HOME_NOW - 30 * MIN,
    kind: "long_bark",
    cameraId: "garden",
    title: "Long barking on Garden",
    body: "Barking for 5 min",
    priority: 3,
    sentMs: null,
    attempts: 0,
    error: null,
    ...overrides,
  });
}

export const HOME_CAMERAS = [
  cameraFixture({ id: "garden", name: "Garden", sortOrder: 0 }),
  cameraFixture({
    id: "hall",
    name: "Hall",
    sortOrder: 1,
    status: { state: "offline", sinceMs: HOME_NOW - HOUR },
  }),
];

/** A dog track on the garden camera `agoMs` before HOME_NOW (closed after a minute). */
export function homeTrack(
  id: number,
  agoMs: number,
  overrides: Parameters<typeof trackFixture>[0] = {},
) {
  const startMs = HOME_NOW - agoMs;
  return trackFixture({
    id,
    cameraId: "garden",
    startMs,
    endMs: startMs + MIN,
    lastSeenMs: startMs + MIN,
    ...overrides,
  });
}

export function homeEpisode(
  id: number,
  agoMs: number,
  overrides: Parameters<typeof episodeFixture>[0] = {},
) {
  const startMs = HOME_NOW - agoMs;
  return episodeFixture({ id, cameraId: "garden", startMs, endMs: startMs + 4_000, ...overrides });
}

export const HOME_TRACKS = [
  homeTrack(11, 2 * MIN, {
    endMs: null,
    identity: { status: "dog", dogId: 1, corrected: false },
  }),
  homeTrack(12, 20 * MIN, { class: "person", thumbnailUrl: null, thumbState: "none" }),
  homeTrack(13, 3 * HOUR, {
    cameraId: "hall",
    class: "cat",
    identity: null,
  }),
];

export const HOME_EPISODES = [
  homeEpisode(21, 10 * MIN, { barkCount: 6 }),
  // The hall's quieter copy of the same sound: never shown.
  homeEpisode(22, 10 * MIN, { cameraId: "hall", duplicateOfId: 21 }),
];

export const HOME_ALERTS = [
  notificationFixture({ id: 31 }),
  notificationFixture({
    id: 32,
    tsMs: HOME_NOW - 5 * HOUR,
    kind: "disk_low",
    cameraId: null,
    title: "Disk almost full",
    body: "",
  }),
];

export function homeOverview() {
  return overviewFixture();
}

export function homeRoutes(
  overrides: Record<string, { status?: number; body?: unknown } | undefined> = {},
) {
  const overview = homeOverview();
  return {
    "GET /api/cameras": { body: HOME_CAMERAS },
    "GET /api/dogs": { body: { dogs: DOGS } },
    "GET /api/identity/spans": { body: [] },
    "GET /api/audio/label-spans": { body: [] },
    "GET /api/analytics/tracks": { body: { tracks: HOME_TRACKS, nextCursor: null } },
    "GET /api/audio/episodes": { body: { items: HOME_EPISODES, nextCursor: null } },
    "GET /api/notifications": { body: HOME_ALERTS },
    "GET /api/stats/overview": { body: overview },
    "GET /api/stats/days": { body: [statsDayFixture(overview.day)] },
    ...overrides,
  };
}

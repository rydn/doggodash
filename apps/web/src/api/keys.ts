// TanStack Query keys per API area. Keys are prefix-structured so one SSE event can invalidate
// everything of an area or of one camera (e.g. ["recordings", cameraId]).

/** The query of one track list (filters only; the cursor is the infinite query's page param). */
export type TrackListKeyQuery = Readonly<Record<string, string | number | undefined>>;

export const queryKeys = {
  analytics: {
    all: () => ["analytics"] as const,
    status: () => ["analytics", "status"] as const,
    zones: (cameraId: string) => ["analytics", "zones", cameraId] as const,
    detection: (cameraId: string) => ["analytics", "detection", cameraId] as const,
    /** Every track list and track detail (track.* events invalidate this prefix). */
    tracks: () => ["analytics", "tracks"] as const,
    trackList: (query: TrackListKeyQuery) => ["analytics", "tracks", "list", query] as const,
    track: (trackId: number) => ["analytics", "tracks", "one", trackId] as const,
    /** Timeline markers and coverage of one camera (any span). */
    markers: (cameraId: string) => ["analytics", "markers", cameraId] as const,
  },
  auth: {
    state: () => ["auth", "state"] as const,
  },
  cameras: {
    all: () => ["cameras"] as const,
    list: () => ["cameras", "list"] as const,
    one: (cameraId: string) => ["cameras", "one", cameraId] as const,
  },
  ptz: {
    camera: (cameraId: string) => ["ptz", cameraId] as const,
    state: (cameraId: string) => ["ptz", cameraId, "state"] as const,
    poseLog: (cameraId: string) => ["ptz", cameraId, "pose-log"] as const,
  },
  recordings: {
    all: () => ["recordings"] as const,
    camera: (cameraId: string) => ["recordings", cameraId] as const,
  },
  storage: {
    all: () => ["storage"] as const,
  },
  system: {
    all: () => ["system"] as const,
    notifications: () => ["system", "notifications"] as const,
    status: () => ["system", "status"] as const,
    streamHealth: () => ["system", "stream-health"] as const,
  },
} as const;

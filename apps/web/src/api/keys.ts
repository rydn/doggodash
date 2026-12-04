// TanStack Query keys per API area. Keys are prefix-structured so one SSE event can invalidate
// everything of an area or of one camera (e.g. ["recordings", cameraId]).

/** The query of one track list (filters only; the cursor is the infinite query's page param). */
export type TrackListKeyQuery = Readonly<Record<string, string | number | undefined>>;

/** The query of one bark episode list (filters only, like TrackListKeyQuery). */
export type EpisodeListKeyQuery = Readonly<Record<string, string | number | undefined>>;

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
  /** Bark detection (phase 3). bark.* SSE events invalidate episodes() and markers(cameraId). */
  audio: {
    all: () => ["audio"] as const,
    /** Every episode list and episode detail. */
    episodes: () => ["audio", "episodes"] as const,
    episodeList: (query: EpisodeListKeyQuery) => ["audio", "episodes", "list", query] as const,
    episode: (episodeId: number) => ["audio", "episodes", "one", episodeId] as const,
    /** The labelling page's episode detail (pages/audio-label/queries.ts). */
    labelEpisode: (episodeId: number) => ["audio", "episode", episodeId] as const,
    /** Every camera's bark lane (episodes, labels, coverage); extend with [from, to]. */
    markersAll: () => ["audio", "markers"] as const,
    markers: (cameraId: string) => ["audio", "markers", cameraId] as const,
    /** Label lists, label spans and the evaluation (they change together with a label). */
    labels: () => ["audio", "labels"] as const,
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

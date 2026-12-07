// TanStack Query keys per API area. Keys are prefix-structured so one SSE event can invalidate
// everything of an area or of one camera (e.g. ["recordings", cameraId]).

/** The query of one track list (filters only; the cursor is the infinite query's page param). */
export type TrackListKeyQuery = Readonly<Record<string, string | number | undefined>>;

/** The query of one bark episode list (filters only, like TrackListKeyQuery). */
export type EpisodeListKeyQuery = Readonly<Record<string, string | number | undefined>>;

/** The query of one identity/activity list (filters only, like TrackListKeyQuery). */
export type IdentityKeyQuery = Readonly<Record<string, string | number | boolean | undefined>>;

/** The query of one caption search (filters only, like TrackListKeyQuery). */
export type CaptionSearchKeyQuery = Readonly<Record<string, string | number | undefined>>;

/** The query of one statistics request (filters only, like TrackListKeyQuery). */
export type StatsKeyQuery = Readonly<Record<string, string | number | undefined>>;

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
  /** Alias of identity.dogs() (the dogs list lives under the identity prefix). */
  dogs: {
    list: () => ["identity", "dogs"] as const,
  },
  /**
   * Dog identity (phase 4). track.identity invalidates tracks()/track(id), crops() and review();
   * identity.gallery invalidates gallery(), crops(), evaluation() and tuning(). Crop images are
   * plain <img> URLs, never queries.
   */
  identity: {
    all: () => ["identity"] as const,
    /** The user's dogs (GET /api/dogs): names and colours come only from here. */
    dogs: () => ["identity", "dogs"] as const,
    /** Every crop page of the labelling page (and the drawer's crop strip). */
    crops: () => ["identity", "crops"] as const,
    cropList: (query: IdentityKeyQuery) => ["identity", "crops", "list", query] as const,
    gallery: () => ["identity", "gallery"] as const,
    /** Every track identity detail (GET /api/identity/tracks/:trackId). */
    tracks: () => ["identity", "track"] as const,
    track: (trackId: number) => ["identity", "track", trackId] as const,
    spans: () => ["identity", "spans"] as const,
    /** Every review list; reviewList is one span's (filters only, the cursor is the page param). */
    review: () => ["identity", "review"] as const,
    reviewList: (spanId: number, query: IdentityKeyQuery = {}) =>
      ["identity", "review", spanId, query] as const,
    evaluation: () => ["identity", "evaluation"] as const,
    evaluationOf: (query: IdentityKeyQuery) => ["identity", "evaluation", query] as const,
    tuning: () => ["identity", "tuning"] as const,
    tuningOf: (query: IdentityKeyQuery) => ["identity", "tuning", query] as const,
  },
  /** Activity (phase 4). activity.updated invalidates all(); track.identity lanes(cameraId). */
  activity: {
    all: () => ["activity"] as const,
    /** One camera's timeline activity lanes (any span); extend with [from, to]. */
    lanesAll: () => ["activity", "lanes"] as const,
    lanes: (cameraId: string) => ["activity", "lanes", cameraId] as const,
    segments: (query: IdentityKeyQuery) => ["activity", "segments", query] as const,
    zoneVisits: (query: IdentityKeyQuery) => ["activity", "zone-visits", query] as const,
    interactions: (query: IdentityKeyQuery) => ["activity", "interactions", query] as const,
  },
  /**
   * Behaviour (phase 6). Under the activity prefix: segment changes emit activity.updated, which
   * invalidates activity.all() and so every behaviour list, the review queue and the evaluation.
   */
  behaviour: {
    all: () => ["activity", "behaviour"] as const,
    status: () => ["activity", "behaviour", "status"] as const,
    segments: (query: IdentityKeyQuery) => ["activity", "behaviour", "segments", query] as const,
    review: () => ["activity", "behaviour", "review"] as const,
    reviewOf: (query: IdentityKeyQuery) => ["activity", "behaviour", "review", query] as const,
    evaluation: () => ["activity", "behaviour", "evaluation"] as const,
  },
  /**
   * VLM captions (phase 6). caption.updated invalidates all(): each subject's caption and every
   * caption search (a pending job also polls its own subject).
   */
  captions: {
    all: () => ["captions"] as const,
    subject: (subject: string) => ["captions", subject] as const,
    /** Every caption search page (the Captions tab of the events page). */
    searches: () => ["captions", "search"] as const,
    search: (query: CaptionSearchKeyQuery) => ["captions", "search", "list", query] as const,
    /** Whether any visible caption exists (one row, no filters). */
    searchAny: () => ["captions", "search", "any"] as const,
  },
  /**
   * Summaries (recording activity, window summary, recording days, digest). Each page keeps its
   * own keys under this literal prefix (its queries.ts); caption.updated invalidates all().
   */
  summaries: {
    all: () => ["summaries"] as const,
  },
  vlm: {
    status: () => ["vlm", "status"] as const,
  },
  /**
   * Statistics (phase 5). stats.updated invalidates all(): rollups of any day may have changed.
   * Each query object holds only its filters (pages/stats/queries.ts builds them).
   */
  stats: {
    all: () => ["stats"] as const,
    overview: (day: string | undefined) => ["stats", "overview", day ?? "today"] as const,
    days: (query: StatsKeyQuery) => ["stats", "days", query] as const,
    calendar: (query: StatsKeyQuery) => ["stats", "calendar", query] as const,
    series: (query: StatsKeyQuery) => ["stats", "series", query] as const,
    heat: (query: StatsKeyQuery) => ["stats", "heat", query] as const,
    zones: (query: StatsKeyQuery) => ["stats", "zones", query] as const,
    baselines: (query: StatsKeyQuery) => ["stats", "baselines", query] as const,
    status: () => ["stats", "status"] as const,
    /** The daily digest (pages/digest/queries.ts keys extend this prefix). */
    digest: () => ["stats", "digest"] as const,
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

// TanStack Query keys per API area. Keys are prefix-structured so one SSE event can invalidate
// everything of an area or of one camera (e.g. ["recordings", cameraId]).

export const queryKeys = {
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

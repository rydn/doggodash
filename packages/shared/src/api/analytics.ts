// Analytics (phase 2): tracks of detected animals and people, timeline markers, zones per camera
// preset, per-camera detection settings and the daemon's status. Browser safe: zod only.
import { z } from "zod";
import {
  audioCameraHealthSchema,
  audioModelStatusSchema,
  audioSettingsPatchSchema,
  audioSettingsSchema,
  defaultAudioSettings,
  kindThresholdsPatchSchema,
  mergeAudioSettings,
} from "./audio.js";
import {
  behaviourSegmentSchema,
  behaviourSettingsPatchSchema,
  behaviourSettingsSchema,
  defaultBehaviourSettings,
  mergeBehaviourSettings,
} from "./behaviour.js";
import { captionSummarySchema } from "./captions.js";
import {
  cameraIdSchema,
  cameraParamsSchema,
  countSchema,
  dbIdSchema,
  defineRoutes,
  EXECUTION_PROVIDERS,
  fromText,
  msSchema,
  queryMsSchema,
  timeRangeQuerySchema,
} from "./common.js";
import {
  defaultIdentitySettings,
  effectiveIdentityStatusSchema,
  embedSettingsPatchSchema,
  embedStatusSchema,
  identitySettingsPatchSchema,
  identitySettingsSchema,
  mergeIdentitySettings,
  trackIdentitySummarySchema,
} from "./identity.js";
import { TIMELINE_MAX_SPAN_MS, timelineSegmentSchema } from "./recordings.js";

/** Classes the detector reports (COCO person, bird, cat, dog). */
export const DETECTION_CLASSES = ["dog", "cat", "person", "bird"] as const;

/** The markers lane covers the same span as the timeline it sits under. */
export const MARKERS_MAX_SPAN_MS = TIMELINE_MAX_SPAN_MS;

/** "Segments of a track" are the camera's segments overlapping [start - pad, end + pad]. */
export const TRACK_SEGMENT_PAD_MS = 10_000;

/** Playing a track seeks the timeline to this long before its start. */
export const TRACK_PLAY_PREROLL_MS = 5_000;

export const TRACKS_DEFAULT_LIMIT = 50;
export const TRACKS_MAX_LIMIT = 100;

export const ZONE_MIN_POINTS = 3;
export const ZONE_MAX_POINTS = 32;

/** Main stream 2x2 tile passes per second (0: no main stream pass for the camera). */
export const TILE_FPS: readonly number[] = [0, 0.5, 1, 2];
export const DEFAULT_TILE_FPS = 1;

/** Main stream crops per second while a small dog track is followed (the 5 fps decode divides
 * into them evenly). */
export const CROP_FPS: readonly number[] = [2, 2.5, 5];
export const DEFAULT_CROP_FPS = 5;

const unit = z.number().min(0).max(1);
const tileFps = z.number().refine((v) => TILE_FPS.includes(v), "must be 0, 0.5, 1 or 2");
const cropFps = z.number().refine((v) => CROP_FPS.includes(v), "must be 2, 2.5 or 5");
const fps = z.number().min(0);
const durationMs = z.number().min(0);

export const detectionClassSchema = z.enum(DETECTION_CLASSES);

function classList(min: number) {
  return z
    .array(detectionClassSchema)
    .min(min)
    .refine((v) => new Set(v).size === v.length, "must not repeat classes");
}

// ---------------------------------------------------------------------------------------------
// Settings (part of GET/PATCH /api/settings, see settingsSchema)

/** Global analytics settings; per-camera overrides live in the camera's detection settings. */
export const analyticsSettingsSchema = z
  .object({
    /** Classes that are tracked at all. */
    classes: classList(1),
    /** A detection must score at least this to start a track. */
    minScore: unit,
    /** A track is confirmed (and stored) once the median of its last 10 scores reaches this. */
    threshold: unit,
    /** Box area as a fraction of the frame. */
    minArea: unit,
    maxArea: unit,
    /** Footage overlapping tracks of protectedClasses is kept this long (default from the yaml). */
    eventRetentionDays: z.number().int().min(1).max(3650),
    protectedClasses: classList(0),
    trackRetentionDays: z.number().int().min(1).max(3650),
    /** Per-second positions are kept for this long; the track row stays longer. */
    sampleRetentionDays: z.number().int().min(1).max(365),
    /** The daemon's outbox while the server is unreachable; over it, position updates are dropped. */
    spoolMaxMb: z.number().int().min(16).max(4096),
    /** Bark detection (phase 3); stored settings without it get defaultAudioSettings(). */
    audio: audioSettingsSchema.default(defaultAudioSettings),
    /** Dog identity and activity (phase 4); stored settings without it get the defaults. */
    identity: identitySettingsSchema.default(defaultIdentitySettings),
    /** Behaviour sampling and segments (phase 6); stored settings without it get the defaults. */
    behaviour: behaviourSettingsSchema.default(defaultBehaviourSettings),
  })
  .refine((s) => s.trackRetentionDays >= s.eventRetentionDays, {
    path: ["trackRetentionDays"],
    message: "trackRetentionDays must be at least eventRetentionDays (tracks protect the footage)",
  });

export const analyticsSettingsPatchSchema = z
  .strictObject({
    classes: analyticsSettingsSchema.shape.classes.optional(),
    minScore: unit.optional(),
    threshold: unit.optional(),
    minArea: unit.optional(),
    maxArea: unit.optional(),
    eventRetentionDays: analyticsSettingsSchema.shape.eventRetentionDays.optional(),
    protectedClasses: analyticsSettingsSchema.shape.protectedClasses.optional(),
    trackRetentionDays: analyticsSettingsSchema.shape.trackRetentionDays.optional(),
    sampleRetentionDays: analyticsSettingsSchema.shape.sampleRetentionDays.optional(),
    spoolMaxMb: analyticsSettingsSchema.shape.spoolMaxMb.optional(),
    /** Partial: merged into the current audio settings (see mergeAnalyticsSettings). */
    audio: audioSettingsPatchSchema.optional(),
    /** Partial: merged into the current identity settings (see mergeAnalyticsSettings). */
    identity: identitySettingsPatchSchema.optional(),
    /** Partial: merged into the current behaviour settings (see mergeAnalyticsSettings). */
    behaviour: behaviourSettingsPatchSchema.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one setting");

export type AnalyticsSettings = z.infer<typeof analyticsSettingsSchema>;
export type AnalyticsSettingsPatch = z.infer<typeof analyticsSettingsPatchSchema>;

/** Built-in analytics settings (a fresh object each call). */
export function defaultAnalyticsSettings(eventRetentionDays = 90): AnalyticsSettings {
  return {
    classes: [...DETECTION_CLASSES],
    minScore: 0.5,
    threshold: 0.7,
    minArea: 0.0004,
    maxArea: 0.6,
    eventRetentionDays,
    protectedClasses: ["dog"],
    trackRetentionDays: Math.max(365, eventRetentionDays),
    sampleRetentionDays: 30,
    spoolMaxMb: 256,
    audio: defaultAudioSettings(),
    identity: defaultIdentitySettings(),
    behaviour: defaultBehaviourSettings(),
  };
}

/**
 * `current` with `patch` applied: top-level keys replace, `audio` (and its thresholds),
 * `identity` (and its embed settings) and `behaviour` merge key by key. Validate the result with
 * analyticsSettingsSchema (cross-field rules).
 */
export function mergeAnalyticsSettings(
  current: AnalyticsSettings,
  patch: AnalyticsSettingsPatch,
): AnalyticsSettings {
  const { audio, identity, behaviour, ...rest } = patch;
  const next: AnalyticsSettings = { ...current };
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined) (next as Record<string, unknown>)[key] = value;
  }
  next.audio = audio ? mergeAudioSettings(current.audio, audio) : current.audio;
  next.identity = identity ? mergeIdentitySettings(current.identity, identity) : current.identity;
  next.behaviour = behaviour
    ? mergeBehaviourSettings(current.behaviour, behaviour)
    : current.behaviour;
  return next;
}

// ---------------------------------------------------------------------------------------------
// Tracks

export const trackEndReasonSchema = z.enum([
  "lost",
  "ptz_move",
  "paused",
  "stream_lost",
  "max_duration",
  "shutdown",
  "disabled",
  "daemon_restart",
]);

export const thumbStateSchema = z.enum(["pending", "done", "failed", "none"]);

/** Normalised to the frame: x, y is the top-left corner, all values 0..1. */
export const boxSchema = z.object({ x: unit, y: unit, w: unit, h: unit });

export const trackSummarySchema = z.object({
  id: dbIdSchema,
  cameraId: cameraIdSchema,
  class: detectionClassSchema,
  startMs: msSchema,
  /** null while the track is open. */
  endMs: msSchema.nullable(),
  lastSeenMs: msSchema,
  endReason: trackEndReasonSchema.nullable(),
  /** The preset the camera was on; null off-preset or for cameras without PTZ. */
  presetId: dbIdSchema.nullable(),
  maxScore: unit,
  medianScore: unit.nullable(),
  stationaryMs: countSchema,
  movingMs: countSchema,
  thumbState: thumbStateSchema,
  /** Set when thumbState is "done" (the thumbnail route of this track). */
  thumbnailUrl: z.string().startsWith("/api/").nullable(),
  /** Effective identity (phase 4); null for tracks outside the dog group or older servers. */
  identity: trackIdentitySummarySchema.nullable().default(null),
  /**
   * The VLM's caption (phase 6); null or absent without one. An annotation: it never filters a
   * list. Optional (not defaulted) so servers and clients compile before every path fills it.
   */
  caption: captionSummarySchema.nullish(),
});

export const trackSampleSchema = z.object({
  tsMs: msSchema,
  box: boxSchema,
  score: unit,
  stationary: z.boolean(),
  /** Body lengths per second (phase 4); null for samples from older daemons. */
  speed: z.number().min(0).nullable().default(null),
});

export const trackZoneVisitSchema = z.object({
  zoneId: dbIdSchema,
  name: z.string(),
  enterMs: msSchema,
  /** null while the track is still inside. */
  exitMs: msSchema.nullable(),
});

export const trackDetailSchema = trackSummarySchema.extend({
  /** The daemon's id of the track (UUID v7). */
  uuid: z.uuid(),
  poseLogId: dbIdSchema.nullable(),
  sampleCount: countSchema,
  /** Body lengths per second (phase 4); null for tracks from older daemons or still open. */
  maxSpeed: z.number().min(0).nullable().default(null),
  /** The frame the thumbnail is cut from. */
  best: z.object({ tsMs: msSchema, box: boxSchema }),
  /** Oldest first; empty once older than sampleRetentionDays. */
  samples: z.array(trackSampleSchema),
  zones: z.array(trackZoneVisitSchema),
  /** Recording segments overlapping the track (padded by TRACK_SEGMENT_PAD_MS), oldest first. */
  segments: z.array(timelineSegmentSchema),
  /** Behaviour segments of the track (phase 6), oldest first; absent from older servers. */
  behaviours: z.array(behaviourSegmentSchema).optional(),
});

/** Opaque keyset cursor of the track list: "<startMs>-<id>" of the last row of a page. */
export const trackCursorSchema = z
  .string()
  .regex(/^\d{1,16}-\d{1,16}$/, "must be a cursor from a previous page");

export function encodeTrackCursor(row: { startMs: number; id: number }): string {
  return `${row.startMs}-${row.id}`;
}

/** The position a cursor encodes; null when it is not a valid cursor. */
export function decodeTrackCursor(cursor: string): { startMs: number; id: number } | null {
  if (!trackCursorSchema.safeParse(cursor).success) return null;
  const [startMs, id] = cursor.split("-").map(Number) as [number, number];
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(id) || id < 1) return null;
  return { startMs, id };
}

/**
 * Newest first, keyset paged on (startMs, id). from/to select tracks that START in [from, to).
 * Unknown query keys are stripped.
 */
export const tracksQuerySchema = z
  .object({
    cameraId: cameraIdSchema.optional(),
    from: queryMsSchema.optional(),
    to: queryMsSchema.optional(),
    class: detectionClassSchema.optional(),
    /** Tracks that entered this zone. */
    zoneId: fromText(dbIdSchema).optional(),
    /** (endMs ?? lastSeenMs) - startMs at least this. */
    minDurationMs: fromText(countSchema).optional(),
    /** Tracks whose effective identity is this dog. */
    dogId: fromText(dbIdSchema).optional(),
    /** Tracks with this effective identity status. */
    identity: effectiveIdentityStatusSchema.optional(),
    cursor: trackCursorSchema.optional(),
    limit: fromText(z.number().int().min(1).max(TRACKS_MAX_LIMIT)).default(TRACKS_DEFAULT_LIMIT),
  })
  .superRefine((q, ctx) => {
    if (q.from !== undefined && q.to !== undefined && q.to <= q.from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "must be after from" });
    }
  });

export const trackListSchema = z.object({
  tracks: z.array(trackSummarySchema),
  /** Pass as ?cursor for the next (older) page; null on the last page. */
  nextCursor: trackCursorSchema.nullable(),
});

export const trackParamsSchema = z.object({ trackId: fromText(dbIdSchema) });

// ---------------------------------------------------------------------------------------------
// Timeline markers and coverage

/** Why a stretch of time was (not) analysed. Only "analysing" may claim "no events". */
export const coverageStateSchema = z.enum([
  "analysing",
  "paused_talk",
  "ptz_moving",
  "stream_error",
  "daemon_down",
  "disabled",
  "error",
]);

export const markersQuerySchema = timeRangeQuerySchema(MARKERS_MAX_SPAN_MS);

export const trackMarkerSchema = z.object({
  id: dbIdSchema,
  class: detectionClassSchema,
  startMs: msSchema,
  /** null while the track is open. */
  endMs: msSchema.nullable(),
});

export const coverageSpanSchema = z.object({
  startMs: msSchema,
  endMs: msSchema,
  state: coverageStateSchema,
});

/** Tracks and coverage overlapping [from, to), oldest first. Time without coverage: unknown. */
export const markersSchema = z.object({
  tracks: z.array(trackMarkerSchema),
  coverage: z.array(coverageSpanSchema),
});

// ---------------------------------------------------------------------------------------------
// Zones (per camera preset, normalised polygons)

export const zoneKindSchema = z.enum(["include", "exclude"]);

/** [x, y], normalised to the frame (0..1, origin top-left). */
export const zonePointSchema = z.tuple([unit, unit]);

/** Twice the signed area (shoelace). */
function doubledArea(points: readonly (readonly [number, number])[]): number {
  let sum = 0;
  points.forEach(([x1, y1], i) => {
    const [x2, y2] = points[(i + 1) % points.length] as readonly [number, number];
    sum += x1 * y2 - x2 * y1;
  });
  return sum;
}

export const zonePolygonSchema = z
  .array(zonePointSchema)
  .min(ZONE_MIN_POINTS)
  .max(ZONE_MAX_POINTS)
  .refine((points) => Math.abs(doubledArea(points)) > 1e-6, "must enclose an area");

const zoneName = z.string().min(1).max(64).regex(/\S/, "must not be blank");
const inertia = z.number().int().min(1).max(30);

export const zoneSchema = z.object({
  id: dbIdSchema,
  cameraId: cameraIdSchema,
  /** null only for cameras without PTZ (applies at any pose). */
  presetId: dbIdSchema.nullable(),
  name: z.string(),
  /** include zones annotate tracks; exclude zones mask detections. */
  kind: zoneKindSchema,
  polygon: zonePolygonSchema,
  /** Consecutive analysed frames inside (or outside) before a track enters (or exits). */
  inertia,
  /** null: every analysed class. */
  classes: classList(1).nullable(),
  enabled: z.boolean(),
  createdMs: msSchema,
  updatedMs: msSchema,
});

export const zoneListSchema = z.array(zoneSchema);

export const zoneCreateRequestSchema = z.strictObject({
  presetId: dbIdSchema.nullable(),
  name: zoneName,
  kind: zoneKindSchema,
  polygon: zonePolygonSchema,
  inertia: inertia.default(3),
  classes: classList(1).nullable().default(null),
  enabled: z.boolean().default(true),
});

/** The preset of a zone is fixed: draw a new zone for another preset. */
export const zonePatchSchema = z
  .strictObject({
    name: zoneName.optional(),
    kind: zoneKindSchema.optional(),
    polygon: zonePolygonSchema.optional(),
    inertia: inertia.optional(),
    classes: classList(1).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field");

export const zoneParamsSchema = z.object({
  cameraId: cameraIdSchema,
  zoneId: fromText(dbIdSchema),
});

// ---------------------------------------------------------------------------------------------
// Per-camera detection settings

/**
 * Per-camera values that replace the global analytics settings of the same name; tileFps and
 * cropFps replace the server config's analytics.tile_fps and crop_fps (tileFps 0: no main stream
 * pass for the camera).
 */
export const detectionOverridesSchema = z.strictObject({
  classes: analyticsSettingsSchema.shape.classes.optional(),
  minScore: unit.optional(),
  threshold: unit.optional(),
  minArea: unit.optional(),
  maxArea: unit.optional(),
  tileFps: tileFps.optional(),
  cropFps: cropFps.optional(),
  /** Replace some of the global embed settings for the camera (identity.embed). */
  embed: embedSettingsPatchSchema.optional(),
  /** The camera's bark detection switch (with the global analytics.audio.enabled). */
  audioEnabled: z.boolean().optional(),
  /** Replace some kinds' global audio thresholds. */
  audioThresholds: kindThresholdsPatchSchema.optional(),
});

export const cameraDetectionSchema = z.object({
  cameraId: cameraIdSchema,
  enabled: z.boolean(),
  overrides: detectionOverridesSchema,
  /** null while the camera still has the defaults (no row yet). */
  updatedMs: msSchema.nullable(),
});

/** overrides replaces the whole object ({} clears every override). */
export const cameraDetectionPatchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    overrides: detectionOverridesSchema.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field");

// ---------------------------------------------------------------------------------------------
// Status

/**
 * disabled: analytics.enabled is false; starting: the daemon was launched, no hello yet;
 * running: connected; disconnected: the daemon is not connected (restarting, backoff);
 * degraded: cannot analyse (binary or model missing); error: e.g. protocol or model hash mismatch.
 */
export const analyticsStateSchema = z.enum([
  "disabled",
  "starting",
  "running",
  "disconnected",
  "degraded",
  "error",
]);

/** As the daemon reports it per camera. */
export const analyticsCameraStateSchema = z.enum([
  "starting",
  "analysing",
  "paused",
  "ptz_moving",
  "stream_error",
  "disabled",
  "error",
]);

/** States of a camera's main stream (small-dog) pass, as the daemon reports them. */
export const ANALYTICS_MAIN_STATES = [
  "off",
  "gated",
  "starting",
  "analysing",
  "stream_error",
  "cpu_ep",
] as const;

/** ok: motion buckets arrive; no_data: none in the last hour while the camera was analysed. */
export const MOTION_STATES = ["ok", "no_data"] as const;

/** The camera's motion signal (phase 6). */
export const motionStatusSchema = z.object({
  state: z.enum(MOTION_STATES),
  /** End of the newest motion span; null without one. */
  lastMotionMs: msSchema.nullable(),
});

/** The daemon's main stream (2x2 tiles and crop) pass health for one camera. */
export const analyticsMainHealthSchema = z.object({
  state: z.enum(ANALYTICS_MAIN_STATES),
  reason: z.string().nullable(),
  fpsIn: fps,
  tilePassesPerS: fps,
  cropsPerS: fps,
  inferPerS: fps,
  tilePassesSkipped: countSchema,
  staleFrames: countSchema,
  staticMasked: countSchema,
});

export const analyticsCameraStatusSchema = z.object({
  cameraId: cameraIdSchema,
  /** The camera's detection switch. */
  enabled: z.boolean(),
  /** null until the daemon reported the camera. */
  state: analyticsCameraStateSchema.nullable(),
  reason: z.string().nullable(),
  sinceMs: msSchema.nullable(),
  /** From the daemon's last health message; null when there is none. */
  health: z
    .object({
      fpsIn: fps,
      fpsInferred: fps,
      framesDropped: countSchema,
      decodeRestarts: countSchema,
      inferMsP50: durationMs.nullable(),
      inferMsP95: durationMs.nullable(),
      lastFrameMs: msSchema.nullable(),
      /** The main stream pass; null (or absent from servers before phase 2b) when none. */
      main: analyticsMainHealthSchema.nullable(),
    })
    .nullable(),
  /** Fraction of today (UTC, up to now) covered by state "analysing"; null without coverage. */
  coverageToday: unit.nullable(),
  /** The daemon's audio health; null without audio (or from servers before phase 3). */
  audio: audioCameraHealthSchema.nullable().default(null),
  /** Motion (phase 6); null or absent while unknown (or from servers before phase 6). */
  motion: motionStatusSchema.nullish(),
});

export const analyticsStatusSchema = z.object({
  state: analyticsStateSchema,
  /** Why the state is not "running" (never paths with secrets). */
  detail: z.string().nullable(),
  sinceMs: msSchema,
  daemon: z
    .object({
      version: z.string(),
      bootId: z.string(),
      protocolVersion: z.number().int().min(1),
      connectedSinceMs: msSchema,
    })
    .nullable(),
  /** The detector's execution provider: CPU first, CoreML or CUDA swapped in once built. */
  ep: z
    .object({
      active: z.enum(EXECUTION_PROVIDERS),
      coreml: z.enum(["compiling", "ready", "failed", "off"]),
      /** Absent from servers before CUDA support: off. */
      cuda: z.enum(["building", "ready", "failed", "off"]).default("off"),
      error: z.string().nullable(),
    })
    .nullable(),
  model: z
    .object({
      name: z.string(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      inputSize: z.number().int().min(1),
    })
    .nullable(),
  rssBytes: countSchema.nullable(),
  spool: z
    .object({ bytes: countSchema, oldestMs: msSchema.nullable(), droppedUpdates: countSchema })
    .nullable(),
  lastHealthMs: msSchema.nullable(),
  cameras: z.array(analyticsCameraStatusSchema),
  /** The audio tagger the daemon loaded; null when audio is off or failed to load. */
  audioModel: audioModelStatusSchema.nullable().default(null),
  /** The daemon's embedder (phase 4); null without an embedder block (or older servers). */
  embed: embedStatusSchema.nullable().default(null),
});

export type DetectionClass = z.infer<typeof detectionClassSchema>;
export type TrackEndReason = z.infer<typeof trackEndReasonSchema>;
export type ThumbState = z.infer<typeof thumbStateSchema>;
export type Box = z.infer<typeof boxSchema>;
export type TrackSummary = z.infer<typeof trackSummarySchema>;
export type TrackSample = z.infer<typeof trackSampleSchema>;
export type TrackZoneVisit = z.infer<typeof trackZoneVisitSchema>;
export type TrackDetail = z.infer<typeof trackDetailSchema>;
export type TracksQuery = z.infer<typeof tracksQuerySchema>;
export type TrackList = z.infer<typeof trackListSchema>;
export type CoverageState = z.infer<typeof coverageStateSchema>;
export type TrackMarker = z.infer<typeof trackMarkerSchema>;
export type CoverageSpan = z.infer<typeof coverageSpanSchema>;
export type Markers = z.infer<typeof markersSchema>;
export type ZoneKind = z.infer<typeof zoneKindSchema>;
export type ZonePoint = z.infer<typeof zonePointSchema>;
export type Zone = z.infer<typeof zoneSchema>;
export type ZoneCreateRequest = z.infer<typeof zoneCreateRequestSchema>;
export type ZonePatch = z.infer<typeof zonePatchSchema>;
export type DetectionOverrides = z.infer<typeof detectionOverridesSchema>;
export type CameraDetection = z.infer<typeof cameraDetectionSchema>;
export type CameraDetectionPatch = z.infer<typeof cameraDetectionPatchSchema>;
export type AnalyticsState = z.infer<typeof analyticsStateSchema>;
export type AnalyticsCameraState = z.infer<typeof analyticsCameraStateSchema>;
export type AnalyticsMainState = (typeof ANALYTICS_MAIN_STATES)[number];
export type AnalyticsMainHealth = z.infer<typeof analyticsMainHealthSchema>;
export type MotionStatus = z.infer<typeof motionStatusSchema>;
export type AnalyticsCameraStatus = z.infer<typeof analyticsCameraStatusSchema>;
export type AnalyticsStatus = z.infer<typeof analyticsStatusSchema>;

export const analyticsRoutes = defineRoutes({
  status: { method: "GET", path: "/api/analytics/status", response: analyticsStatusSchema },
  tracks: {
    method: "GET",
    path: "/api/analytics/tracks",
    query: tracksQuerySchema,
    response: trackListSchema,
  },
  track: {
    method: "GET",
    path: "/api/analytics/tracks/:trackId",
    params: trackParamsSchema,
    response: trackDetailSchema,
  },
  /** The file path comes from the database row (under the thumbnails dir), never from the URL. */
  thumbnail: {
    method: "GET",
    path: "/api/analytics/tracks/:trackId/thumbnail",
    params: trackParamsSchema,
    contentType: "image/jpeg",
  },
  // Under /cameras/ so a camera id can never be read as a track route segment.
  markers: {
    method: "GET",
    path: "/api/analytics/cameras/:cameraId/markers",
    params: cameraParamsSchema,
    query: markersQuerySchema,
    response: markersSchema,
  },
  zones: {
    method: "GET",
    path: "/api/cameras/:cameraId/zones",
    params: cameraParamsSchema,
    response: zoneListSchema,
  },
  createZone: {
    method: "POST",
    path: "/api/cameras/:cameraId/zones",
    params: cameraParamsSchema,
    body: zoneCreateRequestSchema,
    response: zoneSchema,
    status: 201,
  },
  patchZone: {
    method: "PATCH",
    path: "/api/cameras/:cameraId/zones/:zoneId",
    params: zoneParamsSchema,
    body: zonePatchSchema,
    response: zoneSchema,
  },
  /** Soft delete: tracks keep their zone history. */
  deleteZone: {
    method: "DELETE",
    path: "/api/cameras/:cameraId/zones/:zoneId",
    params: zoneParamsSchema,
    status: 204,
  },
  detection: {
    method: "GET",
    path: "/api/cameras/:cameraId/detection",
    params: cameraParamsSchema,
    response: cameraDetectionSchema,
  },
  patchDetection: {
    method: "PATCH",
    path: "/api/cameras/:cameraId/detection",
    params: cameraParamsSchema,
    body: cameraDetectionPatchSchema,
    response: cameraDetectionSchema,
  },
});

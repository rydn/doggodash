import { z } from "zod";
import { analyticsStateSchema, detectionClassSchema } from "./analytics.js";
import { barkKindSchema } from "./audio.js";
import { cameraStateSchema, recorderStateSchema } from "./cameras.js";
import { vlmSubjectKindSchema } from "./captions.js";
import {
  cameraIdSchema,
  countSchema,
  daySchema,
  dbIdSchema,
  defineRoutes,
  msSchema,
} from "./common.js";
import { effectiveIdentityStatusSchema } from "./identity.js";
import { ptzPositionSchema } from "./ptz.js";
import { timelineSegmentSchema } from "./recordings.js";
import { STATS_REBUILD_MAX_DAYS } from "./stats.js";
import { notificationSchema } from "./system.js";

/** The SSE stream sends a comment line at this interval to keep proxies from closing it. */
export const SSE_KEEPALIVE_MS = 25_000;

/** Everything pushed over GET /api/events; the web app invalidates queries on each event. */
export const serverEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("camera.status"),
    cameraId: cameraIdSchema,
    state: cameraStateSchema,
    sinceMs: msSchema,
  }),
  z.object({
    type: z.literal("recorder.state"),
    cameraId: cameraIdSchema,
    recorder: recorderStateSchema,
  }),
  z.object({
    type: z.literal("segment.indexed"),
    cameraId: cameraIdSchema,
    segment: timelineSegmentSchema,
  }),
  z.object({ type: z.literal("ptz.moving"), cameraId: cameraIdSchema }),
  z.object({
    type: z.literal("ptz.stopped"),
    cameraId: cameraIdSchema,
    position: ptzPositionSchema.nullable(),
    /** Set when the camera stopped on a preset. */
    presetId: dbIdSchema.nullable(),
  }),
  z.object({ type: z.literal("storage.updated") }),
  z.object({ type: z.literal("notification.created"), notification: notificationSchema }),
  z.object({
    type: z.literal("analytics.status"),
    state: analyticsStateSchema,
    detail: z.string().nullable(),
  }),
  /** A confirmed track was stored. No per-sample events. */
  z.object({
    type: z.literal("track.started"),
    cameraId: cameraIdSchema,
    trackId: dbIdSchema,
    class: detectionClassSchema,
    startMs: msSchema,
  }),
  /** A live track's class changed (the dog/cat vote flipped). */
  z.object({
    type: z.literal("track.updated"),
    cameraId: cameraIdSchema,
    trackId: dbIdSchema,
    class: detectionClassSchema,
  }),
  z.object({ type: z.literal("track.ended"), cameraId: cameraIdSchema, trackId: dbIdSchema }),
  z.object({ type: z.literal("track.thumbnail"), trackId: dbIdSchema }),
  /** A bark episode opened (episodeId: database id). */
  z.object({
    type: z.literal("bark.started"),
    cameraId: cameraIdSchema,
    episodeId: dbIdSchema,
    kind: barkKindSchema,
    startMs: msSchema,
  }),
  z.object({ type: z.literal("bark.ended"), cameraId: cameraIdSchema, episodeId: dbIdSchema }),
  /** Attribution, duplicate or review of an episode changed. */
  z.object({ type: z.literal("bark.updated"), episodeId: dbIdSchema }),
  /** A track's effective identity changed (auto recompute or correction). */
  z.object({
    type: z.literal("track.identity"),
    trackId: dbIdSchema,
    cameraId: cameraIdSchema,
    status: effectiveIdentityStatusSchema,
    dogId: dbIdSchema.nullable(),
  }),
  /** The identity gallery was rebuilt. */
  z.object({ type: z.literal("identity.gallery"), rev: countSchema }),
  /** A track's activity segments, interactions or zone visits were (re)derived. */
  z.object({ type: z.literal("activity.updated"), trackId: dbIdSchema }),
  /** Held-out spans over [from, to) were created, changed or deleted. */
  z.object({ type: z.literal("identity.spans"), from: msSchema, to: msSchema }),
  /** Rollups of these local days were rebuilt. */
  z.object({
    type: z.literal("stats.updated"),
    days: z.array(daySchema).max(STATS_REBUILD_MAX_DAYS),
  }),
  /**
   * A subject's caption was written, replaced or deleted. No caption text: the web refetches
   * (captions, summaries and the digest), so held-out rules stay on the server.
   */
  z.object({
    type: z.literal("caption.updated"),
    subjectKind: vlmSubjectKindSchema,
    subjectId: dbIdSchema,
    cameraId: cameraIdSchema,
  }),
]);

export type ServerEvent = z.infer<typeof serverEventSchema>;
export type ServerEventType = ServerEvent["type"];

/** One SSE frame: the default "message" event carrying the JSON event. */
export function encodeServerEvent(event: ServerEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/** Parse the data of one SSE message; null for anything that is not a known event. */
export function parseServerEvent(data: string): ServerEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  const result = serverEventSchema.safeParse(value);
  return result.success ? result.data : null;
}

export const eventRoutes = defineRoutes({
  stream: { method: "GET", path: "/api/events", contentType: "text/event-stream" },
});

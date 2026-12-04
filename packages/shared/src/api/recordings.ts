import { z } from "zod";
import {
  apiErrorSchema,
  cameraIdSchema,
  cameraParamsSchema,
  countSchema,
  daySchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  msSchema,
  queryMsSchema,
  streamKindSchema,
  timeRangeQuerySchema,
} from "./common.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const TIMELINE_MAX_SPAN_MS = 48 * HOUR_MS;
export const DAYS_MAX_SPAN_MS = 366 * DAY_MS;
export const VOD_MAX_SPAN_MS = 6 * HOUR_MS;
export const CLIP_MAX_SPAN_MS = 30 * MINUTE_MS;

export const timelineQuerySchema = timeRangeQuerySchema(TIMELINE_MAX_SPAN_MS);
export const recordingDaysQuerySchema = timeRangeQuerySchema(DAYS_MAX_SPAN_MS);
export const vodQuerySchema = timeRangeQuerySchema(VOD_MAX_SPAN_MS);

export const timelineSegmentSchema = z.object({
  id: dbIdSchema,
  startMs: msSchema,
  endMs: msSchema,
  /** "sub" while the recorder was degraded. */
  stream: streamKindSchema,
  hasGap: z.boolean(),
});

export const gapSchema = z.object({ startMs: msSchema, endMs: msSchema });

export const timelineSchema = z.object({
  segments: z.array(timelineSegmentSchema),
  gaps: z.array(gapSchema),
});

export const recordingDaySchema = z.object({
  day: daySchema,
  bytes: countSchema,
  recordedMs: countSchema,
});

export const recordingDaysSchema = z.array(recordingDaySchema);

export const atQuerySchema = z.object({ t: queryMsSchema });

export const atResponseSchema = z.object({ segmentId: dbIdSchema, offsetMs: countSchema });

/** 404 body of the at-time lookup: nextStartMs is the next recorded moment, if any. */
export const atNotFoundSchema = apiErrorSchema.extend({ nextStartMs: msSchema.optional() });

export const segmentParamsSchema = z.object({ segmentId: fromText(dbIdSchema) });

export const clipIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "must be a clip id");

export const clipParamsSchema = z.object({ clipId: clipIdSchema });

export const createClipRequestSchema = z
  .strictObject({ cameraId: cameraIdSchema, fromMs: msSchema, toMs: msSchema })
  .superRefine((clip, ctx) => {
    if (clip.toMs <= clip.fromMs) {
      ctx.addIssue({ code: "custom", path: ["toMs"], message: "must be after fromMs" });
    } else if (clip.toMs - clip.fromMs > CLIP_MAX_SPAN_MS) {
      ctx.addIssue({
        code: "custom",
        path: ["toMs"],
        message: `clips are at most ${CLIP_MAX_SPAN_MS / MINUTE_MS} minutes`,
      });
    }
  });

export const createClipResponseSchema = z.object({ clipId: clipIdSchema });

export const clipStateSchema = z.enum(["queued", "running", "done", "failed"]);

export const clipStatusSchema = z.object({
  clipId: clipIdSchema,
  state: clipStateSchema,
  bytes: countSchema.optional(),
  error: z.string().optional(),
});

export type TimelineQuery = z.infer<typeof timelineQuerySchema>;
export type TimelineSegment = z.infer<typeof timelineSegmentSchema>;
export type Gap = z.infer<typeof gapSchema>;
export type Timeline = z.infer<typeof timelineSchema>;
export type RecordingDay = z.infer<typeof recordingDaySchema>;
export type AtResponse = z.infer<typeof atResponseSchema>;
export type AtNotFound = z.infer<typeof atNotFoundSchema>;
export type CreateClipRequest = z.infer<typeof createClipRequestSchema>;
export type ClipState = z.infer<typeof clipStateSchema>;
export type ClipStatus = z.infer<typeof clipStatusSchema>;

export const recordingRoutes = defineRoutes({
  timeline: {
    method: "GET",
    path: "/api/recordings/:cameraId/timeline",
    params: cameraParamsSchema,
    query: timelineQuerySchema,
    response: timelineSchema,
  },
  days: {
    method: "GET",
    path: "/api/recordings/:cameraId/days",
    params: cameraParamsSchema,
    query: recordingDaysQuerySchema,
    response: recordingDaysSchema,
  },
  /** 404 with atNotFoundSchema when nothing is recorded at t. */
  at: {
    method: "GET",
    path: "/api/recordings/:cameraId/at",
    params: cameraParamsSchema,
    query: atQuerySchema,
    response: atResponseSchema,
  },
  vod: {
    method: "GET",
    path: "/api/recordings/:cameraId/vod.m3u8",
    params: cameraParamsSchema,
    query: vodQuerySchema,
    contentType: "application/vnd.apple.mpegurl",
  },
  /** Supports HTTP Range. The file path comes from the database row, never from the URL. */
  segmentFile: {
    method: "GET",
    path: "/api/recordings/segments/:segmentId/file",
    params: segmentParamsSchema,
    contentType: "video/mp4",
  },
  createClip: {
    method: "POST",
    path: "/api/clips",
    body: createClipRequestSchema,
    response: createClipResponseSchema,
    status: 202,
  },
  clipStatus: {
    method: "GET",
    path: "/api/clips/:clipId",
    params: clipParamsSchema,
    response: clipStatusSchema,
  },
  clipFile: {
    method: "GET",
    path: "/api/clips/:clipId/file",
    params: clipParamsSchema,
    contentType: "video/mp4",
  },
});

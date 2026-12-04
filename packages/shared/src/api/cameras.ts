import { z } from "zod";
import {
  cameraIdSchema,
  cameraParamsSchema,
  countSchema,
  defineRoutes,
  msSchema,
  streamKindSchema,
} from "./common.js";

export const cameraStateSchema = z.enum(["online", "offline", "unknown"]);

/** Per camera-stream health (also the stream_health.state column). */
export const streamHealthStateSchema = z.enum(["online", "offline", "idle", "degraded"]);

export const recorderStateNameSchema = z.enum([
  "recording",
  "degraded",
  "starting",
  "backoff",
  "stopped",
  "error",
]);

export const recorderStateSchema = z.object({
  state: recorderStateNameSchema,
  /** Stream being recorded: sub while degraded. */
  stream: streamKindSchema.nullable(),
  runId: z.string().nullable(),
  lastSegmentEndMs: msSchema.nullable(),
  restarts24h: countSchema,
  /** Redacted. */
  lastError: z.string().nullable(),
});

export const cameraStreamSchema = z.object({
  kind: streamKindSchema,
  width: countSchema.nullable(),
  height: countSchema.nullable(),
  fps: z.number().min(0).nullable(),
  videoCodec: z.string().nullable(),
  audioCodec: z.string().nullable(),
  /** "unknown" until the first health poll. */
  state: z.enum([...streamHealthStateSchema.options, "unknown"]),
});

export const cameraSummarySchema = z.object({
  id: cameraIdSchema,
  name: z.string(),
  enabled: z.boolean(),
  sortOrder: z.number().int(),
  status: z.object({ state: cameraStateSchema, sinceMs: msSchema }),
  recording: recorderStateSchema,
  streams: z.array(cameraStreamSchema),
  ptz: z.object({ available: z.boolean(), moving: z.boolean() }),
  talkback: z.object({ available: z.boolean() }),
});

export const cameraListSchema = z.array(cameraSummarySchema);

/** enabled=false stops the recorder; any change regenerates the go2rtc config. */
export const cameraPatchSchema = z
  .strictObject({
    name: z.string().min(1).max(64).regex(/\S/, "must not be blank").optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, "must change at least one field");

export type CameraState = z.infer<typeof cameraStateSchema>;
export type StreamHealthState = z.infer<typeof streamHealthStateSchema>;
export type RecorderStateName = z.infer<typeof recorderStateNameSchema>;
export type RecorderState = z.infer<typeof recorderStateSchema>;
export type CameraStream = z.infer<typeof cameraStreamSchema>;
export type CameraSummary = z.infer<typeof cameraSummarySchema>;
export type CameraPatch = z.infer<typeof cameraPatchSchema>;

export const cameraRoutes = defineRoutes({
  list: { method: "GET", path: "/api/cameras", response: cameraListSchema },
  get: {
    method: "GET",
    path: "/api/cameras/:cameraId",
    params: cameraParamsSchema,
    response: cameraSummarySchema,
  },
  patch: {
    method: "PATCH",
    path: "/api/cameras/:cameraId",
    params: cameraParamsSchema,
    body: cameraPatchSchema,
    response: cameraSummarySchema,
  },
});

import { z } from "zod";
import {
  cameraIdSchema,
  cameraParamsSchema,
  dbIdSchema,
  defineRoutes,
  fromText,
  msSchema,
  queryMsSchema,
} from "./common.js";

/** While the joystick is held the client repeats the move at this interval. */
export const PTZ_MOVE_REPEAT_MS = 300;

/** The server sends Stop when no move arrives for this long. */
export const PTZ_DEADMAN_MS = 1200;

const velocity = z.number().min(-1).max(1);

/** Position in the ONVIF generic space. */
export const ptzPositionSchema = z.object({ pan: z.number(), tilt: z.number(), zoom: z.number() });

/** Preset ids are database ids, not ONVIF tokens. */
export const presetSchema = z.object({
  id: dbIdSchema,
  name: z.string(),
  position: ptzPositionSchema.optional(),
});

export const ptzStateSchema = z.object({
  /** null while the camera's position is unknown (not reachable yet). */
  position: ptzPositionSchema.nullable(),
  moving: z.boolean(),
  presets: z.array(presetSchema),
});

/** Velocity, -1..1 per axis. Repeat every PTZ_MOVE_REPEAT_MS while held. */
export const ptzMoveRequestSchema = z.strictObject({
  pan: velocity,
  tilt: velocity,
  zoom: velocity.optional(),
});

export const presetCreateRequestSchema = z.strictObject({
  name: z.string().min(1).max(64).regex(/\S/, "must not be blank"),
});

export const presetParamsSchema = z.object({
  cameraId: cameraIdSchema,
  presetId: fromText(dbIdSchema),
});

export const poseEventSchema = z.enum([
  "startup",
  "move_start",
  "move_end",
  "goto_preset",
  "external_move",
]);

export const poseSourceSchema = z.enum(["user", "system", "detected"]);

export const poseLogQuerySchema = z.object({
  from: queryMsSchema.optional(),
  to: queryMsSchema.optional(),
  limit: fromText(z.number().int().min(1).max(1000)).default(200),
});

export const poseLogEntrySchema = z.object({
  id: dbIdSchema,
  tsMs: msSchema,
  event: poseEventSchema,
  position: ptzPositionSchema.nullable(),
  presetId: dbIdSchema.nullable(),
  source: poseSourceSchema,
  userId: dbIdSchema.nullable(),
});

export const poseLogSchema = z.array(poseLogEntrySchema);

export type PtzPosition = z.infer<typeof ptzPositionSchema>;
export type Preset = z.infer<typeof presetSchema>;
export type PtzState = z.infer<typeof ptzStateSchema>;
export type PtzMoveRequest = z.infer<typeof ptzMoveRequestSchema>;
export type PoseEvent = z.infer<typeof poseEventSchema>;
export type PoseSource = z.infer<typeof poseSourceSchema>;
export type PoseLogEntry = z.infer<typeof poseLogEntrySchema>;

export const ptzRoutes = defineRoutes({
  state: {
    method: "GET",
    path: "/api/cameras/:cameraId/ptz",
    params: cameraParamsSchema,
    response: ptzStateSchema,
  },
  move: {
    method: "POST",
    path: "/api/cameras/:cameraId/ptz/move",
    params: cameraParamsSchema,
    body: ptzMoveRequestSchema,
    status: 204,
  },
  stop: {
    method: "POST",
    path: "/api/cameras/:cameraId/ptz/stop",
    params: cameraParamsSchema,
    status: 204,
  },
  /** Saves the current position under a new name. */
  createPreset: {
    method: "POST",
    path: "/api/cameras/:cameraId/ptz/presets",
    params: cameraParamsSchema,
    body: presetCreateRequestSchema,
    response: presetSchema,
    status: 201,
  },
  gotoPreset: {
    method: "POST",
    path: "/api/cameras/:cameraId/ptz/presets/:presetId/goto",
    params: presetParamsSchema,
    status: 202,
  },
  deletePreset: {
    method: "DELETE",
    path: "/api/cameras/:cameraId/ptz/presets/:presetId",
    params: presetParamsSchema,
    status: 204,
  },
  poseLog: {
    method: "GET",
    path: "/api/cameras/:cameraId/pose-log",
    params: cameraParamsSchema,
    query: poseLogQuerySchema,
    response: poseLogSchema,
  },
});

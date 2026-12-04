import { z } from "zod";
import { cameraIdSchema, cameraParamsSchema, defineRoutes, streamKindSchema } from "./common.js";

/** A live WebSocket is closed after this long; the player reconnects. */
export const LIVE_SESSION_MAX_MS = 60 * 60 * 1000;

/** Push-to-talk sessions end after this long. */
export const TALK_SESSION_MAX_MS = 120 * 1000;

export const liveParamsSchema = z.object({ cameraId: cameraIdSchema, kind: streamKindSchema });

export const liveRoutes = defineRoutes({
  /**
   * go2rtc's /api/ws protocol (WebRTC signalling as text, MSE fragments as binary), proxied to
   * the known stream <cameraId>_<kind>. Never takes a client-supplied src.
   */
  ws: { method: "WS", path: "/api/live/:cameraId/:kind/ws", params: liveParamsSchema },
  /** One talk session per camera (409 while another is open). */
  talkWs: { method: "WS", path: "/api/talk/:cameraId/ws", params: cameraParamsSchema },
  /** Sub-stream frame, cached for 5 s. */
  snapshot: {
    method: "GET",
    path: "/api/live/:cameraId/snapshot.jpg",
    params: cameraParamsSchema,
    contentType: "image/jpeg",
  },
});

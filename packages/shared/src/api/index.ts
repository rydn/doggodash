// API contracts shared by apps/server and apps/web. Browser safe: zod only, no node: imports.
import { activityRoutes } from "./activity.js";
import { analyticsRoutes } from "./analytics.js";
import { audioRoutes } from "./audio.js";
import { authRoutes } from "./auth.js";
import { behaviourRoutes } from "./behaviour.js";
import { cameraRoutes } from "./cameras.js";
import { captionRoutes } from "./captions.js";
import { eventRoutes } from "./events.js";
import { identityRoutes } from "./identity.js";
import { liveRoutes } from "./live.js";
import { ptzRoutes } from "./ptz.js";
import { recordingRoutes } from "./recordings.js";
import { statsRoutes } from "./stats.js";
import { storageRoutes } from "./storage.js";
import { summaryRoutes } from "./summaries.js";
import { systemRoutes } from "./system.js";
import { vlmRoutes } from "./vlm.js";

export * from "./activity.js";
export * from "./analytics.js";
export * from "./audio.js";
export * from "./auth.js";
export * from "./behaviour.js";
export * from "./cameras.js";
export * from "./captions.js";
export * from "./common.js";
export * from "./events.js";
export * from "./identity.js";
export * from "./live.js";
export * from "./ptz.js";
export * from "./recordings.js";
export * from "./stats.js";
export * from "./storage.js";
export * from "./summaries.js";
export * from "./system.js";
export * from "./vlm.js";

/** Every API route by area. Routes without `public: true` require a session. */
export const apiRoutes = {
  auth: authRoutes,
  cameras: cameraRoutes,
  live: liveRoutes,
  recordings: recordingRoutes,
  ptz: ptzRoutes,
  storage: storageRoutes,
  system: systemRoutes,
  events: eventRoutes,
  analytics: analyticsRoutes,
  audio: audioRoutes,
  identity: identityRoutes,
  activity: activityRoutes,
  stats: statsRoutes,
  behaviour: behaviourRoutes,
  captions: captionRoutes,
  vlm: vlmRoutes,
  summaries: summaryRoutes,
} as const;

// Activity routes (design-5/6, apiRoutes.activity): segments, zone visits, interactions and the
// timeline lanes. Read-only; registered together so the auth and HTTP coverage tests find every
// activity contract. Authentication comes from the shared route hooks.
import { activityRoutes } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import { cameraExists } from "../playback/timeline.js";
import type { Services } from "../services.js";
import { lanes, listInteractions, listSegments, listZoneVisits } from "./queries.js";

/** apiRoutes.activity: segments, zone visits, interactions, lanes. */
export function registerActivityRoutes(app: FastifyInstance, services: Services): void {
  const db = services.db.db;

  registerRoute(app, activityRoutes.segments, (request) => listSegments(db, request.query));

  registerRoute(app, activityRoutes.zoneVisits, (request) => listZoneVisits(db, request.query));

  registerRoute(app, activityRoutes.interactions, (request) => listInteractions(db, request.query));

  registerRoute(app, activityRoutes.lanes, (request) => {
    const { cameraId } = request.params;
    if (!cameraExists(db, cameraId)) throw new HttpError(404, "not_found", "unknown camera");
    return lanes(db, cameraId, request.query.from, request.query.to);
  });
}

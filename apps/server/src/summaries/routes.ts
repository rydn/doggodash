// apiRoutes.summaries (docs/summaries-design.md): recording activity, window summary and the
// recording days, and the daily digest (digest/). Read only, from local SQLite (the digest may
// also ask the caption provider for optional prose, text only); authentication and CSRF come from
// the shared route hooks.
import { summaryRoutes } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import { cameraExists } from "../playback/timeline.js";
import type { Services } from "../services.js";
import { RecordingDaysCache, recordingDays } from "./days.js";
import { recordingActivity } from "./recording.js";
import { windowSummary } from "./window.js";

/** What the summary routes need. */
export type SummaryRouteServices = Pick<Services, "db" | "clock" | "settings" | "stats"> & {
  retention: Pick<Services["retention"], "lastGuard">;
  digest: Pick<Services["digest"], "digest">;
};

/** Shared state and helpers of the summary routes (the digest route reuses them). */
export interface SummaryRouteContext {
  services: SummaryRouteServices;
  /** 404 for a camera that does not exist. */
  requireCamera(cameraId: string): void;
  daysCache: RecordingDaysCache;
}

export function summaryRouteContext(services: SummaryRouteServices): SummaryRouteContext {
  return {
    services,
    requireCamera(cameraId) {
      if (!cameraExists(services.db.db, cameraId)) {
        throw new HttpError(404, "not_found", "unknown camera");
      }
    },
    daysCache: new RecordingDaysCache(),
  };
}

/** summaryRoutes: recording, window, days and digest. */
export function registerSummaryRoutes(
  app: FastifyInstance,
  services: SummaryRouteServices,
  context: SummaryRouteContext = summaryRouteContext(services),
): void {
  registerRoute(app, summaryRoutes.recording, (request) => {
    const { cameraId } = request.params;
    context.requireCamera(cameraId);
    return recordingActivity(
      services.db,
      services.settings.get(),
      services.clock.now(),
      { cameraId, from: request.query.from, to: request.query.to, step: request.query.step },
      services.retention.lastGuard()?.tier ?? null,
    );
  });

  registerRoute(app, summaryRoutes.window, (request) => {
    const cameraId = request.query.cameraId ?? null;
    if (cameraId !== null) context.requireCamera(cameraId);
    return windowSummary(
      services.db,
      { settings: services.settings.get(), nowMs: services.clock.now() },
      { cameraId, from: request.query.from, to: request.query.to },
    );
  });

  registerRoute(app, summaryRoutes.days, (request) => {
    const { cameraId, days } = request.query;
    if (cameraId !== undefined) context.requireCamera(cameraId);
    return recordingDays(
      services.db,
      services.settings.get(),
      services.clock.now(),
      { days, cameraId },
      services.stats.timezone(),
      context.daysCache,
    );
  });

  registerRoute(app, summaryRoutes.digest, (request) => services.digest.digest(request.query.day));
}

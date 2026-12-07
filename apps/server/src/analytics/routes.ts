// Analytics routes (design-4 s18, apiRoutes.analytics): status, the track list, track detail and
// thumbnail, timeline markers, zones per camera preset and per-camera detection settings. All
// of them are registered together: the auth and HTTP coverage tests require every analytics
// contract once one is. Zone and detection changes reach the daemon via reloadConfig().
import { auditLog, cameraPresets, tracks } from "@doggodash/db";
import { analyticsRoutes, decodeTrackCursor } from "@doggodash/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError, sendError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import { cameraExists } from "../playback/timeline.js";
import type { Services } from "../services.js";
import {
  createZone,
  deleteZone,
  getDetection,
  listTracks,
  listZones,
  markers,
  patchDetection,
  patchZone,
  trackDetail,
} from "./queries.js";
import { thumbnailFile } from "./thumbnails.js";

/** Whether zones of the camera must name a preset: "unknown" while its PTZ cannot be reached. */
export type PtzKind = "ptz" | "fixed" | "unknown";

/** PTZ when it is reachable now or has ever had presets; fixed only when known to lack PTZ. */
export function ptzKind(services: Services, cameraId: string): PtzKind {
  if (services.ptz.available(cameraId)) return "ptz";
  const preset = services.db.db
    .select({ id: cameraPresets.id })
    .from(cameraPresets)
    .where(eq(cameraPresets.cameraId, cameraId))
    .limit(1)
    .get();
  if (preset) return "ptz";
  return services.ptz.camera?.(cameraId)?.unsupported ? "fixed" : "unknown";
}

function requireCamera(services: Services, cameraId: string): void {
  if (!cameraExists(services.db.db, cameraId)) {
    throw new HttpError(404, "not_found", "unknown camera");
  }
}

function audit(
  services: Services,
  request: FastifyRequest,
  action: string,
  cameraId: string,
  detail: Record<string, unknown>,
): void {
  services.db.db
    .insert(auditLog)
    .values({
      tsMs: services.clock.now(),
      actor: "user",
      userId: request.user?.id ?? null,
      action,
      cameraId,
      detail: JSON.stringify(detail),
      ip: request.ip,
    })
    .run();
}

/** apiRoutes.analytics: status, tracks, track, thumbnail, markers, zones (4), detection (2). */
export function registerAnalyticsRoutes(app: FastifyInstance, services: Services): void {
  const db = services.db.db;

  /** The daemon picks the change up (zones, detection switch and overrides). */
  const reload = () => services.analytics.reloadConfig();

  registerRoute(app, analyticsRoutes.status, () => services.analytics.analyticsStatus());

  registerRoute(app, analyticsRoutes.tracks, (request) => {
    const { cursor, ...query } = request.query;
    const after = cursor === undefined ? null : decodeTrackCursor(cursor);
    if (cursor !== undefined && after === null) {
      throw new HttpError(400, "invalid_request", "cursor: must be a cursor from a previous page");
    }
    // Captions embedded in one query, no per-row caption request. Existing captions stay visible
    // whatever the VLM state (off only stops generating); held-out ones are null.
    return listTracks(db, { ...query, after }, { captions: true });
  });

  registerRoute(app, analyticsRoutes.track, (request) => {
    const detail = trackDetail(db, request.params.trackId);
    if (!detail) throw new HttpError(404, "not_found", "unknown track");
    return detail;
  });

  // The file comes from the track row, resolved strictly under the thumbnails dir.
  registerRoute(app, analyticsRoutes.thumbnail, (request, reply) => {
    const { thumbnailsDir } = services.paths;
    const row = db
      .select({ path: tracks.thumbPath, state: tracks.thumbState })
      .from(tracks)
      .where(eq(tracks.id, request.params.trackId))
      .get();
    const rel = row?.state === "done" ? row.path : null;
    if (rel === null || rel === undefined || thumbnailFile(thumbnailsDir, rel) === null) {
      return sendError(reply, 404, "not_found", "no thumbnail");
    }
    // Re-cut in place when a long track ends: revalidate rather than cache.
    return reply
      .header("cache-control", "private, no-cache")
      .sendFile(rel, thumbnailsDir, { cacheControl: false });
  });

  registerRoute(app, analyticsRoutes.markers, (request) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    return markers(db, cameraId, request.query.from, request.query.to);
  });

  registerRoute(app, analyticsRoutes.zones, (request) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    return listZones(db, cameraId);
  });

  registerRoute(app, analyticsRoutes.createZone, (request) => {
    const { cameraId } = request.params;
    const body = request.body;
    if (!services.cameras.cameras.some((cam) => cam.id === cameraId)) {
      throw new HttpError(404, "not_found", "unknown camera");
    }
    requireCamera(services, cameraId);
    if (body.presetId === null) {
      const kind = ptzKind(services, cameraId);
      if (kind === "ptz") {
        throw new HttpError(
          400,
          "preset_required",
          "zones of a PTZ camera belong to a preset: move the camera to a preset first",
        );
      }
      if (kind === "unknown") {
        throw new HttpError(
          503,
          "ptz_unavailable",
          "cannot tell whether the camera has PTZ while it is unreachable",
        );
      }
    } else {
      const preset = db
        .select({ id: cameraPresets.id })
        .from(cameraPresets)
        .where(
          and(
            eq(cameraPresets.id, body.presetId),
            eq(cameraPresets.cameraId, cameraId),
            isNull(cameraPresets.deletedMs),
          ),
        )
        .get();
      if (!preset) throw new HttpError(404, "preset_not_found", "no such preset on this camera");
    }
    const zone = createZone(db, cameraId, body, services.clock.now());
    audit(services, request, "zone.create", cameraId, {
      zoneId: zone.id,
      presetId: zone.presetId,
      kind: zone.kind,
    });
    reload();
    return zone;
  });

  registerRoute(app, analyticsRoutes.patchZone, (request) => {
    const { cameraId, zoneId } = request.params;
    const zone = patchZone(db, cameraId, zoneId, request.body, services.clock.now());
    if (!zone) throw new HttpError(404, "not_found", "unknown zone");
    audit(services, request, "zone.update", cameraId, {
      zoneId,
      fields: Object.keys(request.body),
    });
    reload();
    return zone;
  });

  registerRoute(app, analyticsRoutes.deleteZone, (request) => {
    const { cameraId, zoneId } = request.params;
    if (!deleteZone(db, cameraId, zoneId, services.clock.now())) {
      throw new HttpError(404, "not_found", "unknown zone");
    }
    audit(services, request, "zone.delete", cameraId, { zoneId });
    reload();
    return undefined;
  });

  registerRoute(app, analyticsRoutes.detection, (request) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    return getDetection(db, cameraId);
  });

  registerRoute(app, analyticsRoutes.patchDetection, (request) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    const detection = patchDetection(db, cameraId, request.body, services.clock.now());
    audit(services, request, "detection.update", cameraId, {
      enabled: detection.enabled,
      overrides: detection.overrides,
    });
    reload();
    return detection;
  });
}

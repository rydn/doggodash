// Captions and VLM routes (apiRoutes.captions, apiRoutes.vlm). Every route needs a session (the
// shared auth hook); the writes are audited with ids and settings keys only, never caption text.
import { auditLog } from "@doggodash/db";
import { captionRoutes, parseCaptionSubject, vlmRoutes } from "@doggodash/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { Services } from "../services.js";
import type { VlmService } from "./index.js";

export type VlmRouteServices = Pick<Services, "db" | "clock"> & { vlm: VlmService };

export function registerVlmRoutes(app: FastifyInstance, services: VlmRouteServices): void {
  registerRoute(app, captionRoutes.get, (request) => {
    const subject = parseCaptionSubject(request.query.subject);
    if (!subject)
      throw new HttpError(400, "bad_request", "subject must be track:<id> or bark:<id>");
    return services.vlm.captionResult(subject.kind, subject.id);
  });

  registerRoute(app, captionRoutes.regenerate, (request) => {
    const { subjectKind, subjectId } = request.body;
    const job = services.vlm.regenerate(subjectKind, subjectId);
    audit(services, request, "caption.regenerate", { subjectKind, subjectId, jobId: job.id });
    return job;
  });

  registerRoute(app, captionRoutes.delete, (request) => {
    const { captionId } = request.params;
    if (!services.vlm.deleteCaption(captionId)) {
      throw new HttpError(404, "not_found", "unknown caption");
    }
    audit(services, request, "caption.delete", { captionId });
    return undefined;
  });

  registerRoute(app, vlmRoutes.status, () => services.vlm.vlmStatus());

  registerRoute(app, vlmRoutes.backfill, (request) => {
    const { from, to, limit } = request.body;
    const result = services.vlm.backfill(request.body);
    audit(services, request, "vlm.backfill", { from, to, limit, ...result });
    return result;
  });

  registerRoute(app, vlmRoutes.settings, () => services.vlm.vlmSettings());

  registerRoute(app, vlmRoutes.patchSettings, (request) => {
    const before = services.vlm.vlmSettings();
    const after = services.vlm.patchSettings(request.body);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(after) as (keyof typeof after)[]) {
      if (before[key] !== after[key]) changes[key] = { from: before[key], to: after[key] };
    }
    audit(services, request, "vlm.update", { changes });
    return after;
  });
}

function audit(
  services: VlmRouteServices,
  request: FastifyRequest,
  action: string,
  detail: Record<string, unknown>,
): void {
  services.db.db
    .insert(auditLog)
    .values({
      tsMs: services.clock.now(),
      actor: "user",
      userId: request.user?.id ?? null,
      action,
      cameraId: null,
      detail: JSON.stringify(detail),
      ip: request.ip,
    })
    .run();
}

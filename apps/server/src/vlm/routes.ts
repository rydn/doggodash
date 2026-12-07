// Captions and VLM routes (apiRoutes.captions, apiRoutes.vlm). Every route needs the admin session
// (the shared auth hook; writes also pass the CSRF check); the writes are audited with ids and
// settings keys only, never caption text. The Gemini key routes are write-only: the key goes to
// its secrets file and is never echoed, logged or audited.
import { auditLog } from "@doggodash/db";
import { captionRoutes, parseCaptionSubject, vlmRoutes } from "@doggodash/shared";
import { and, count, eq, gte } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { Services } from "../services.js";
import type { VlmService } from "./index.js";
import { searchCaptions } from "./search.js";

/** Connection tests per rolling hour (each may cost a cloud call or start the local server). */
export const VLM_TESTS_PER_HOUR = 10;

export type VlmRouteServices = Pick<Services, "db" | "clock"> & { vlm: VlmService };

export function registerVlmRoutes(app: FastifyInstance, services: VlmRouteServices): void {
  /** Connection tests started but not audited yet (they count against the hourly limit). */
  let testsInFlight = 0;

  registerRoute(app, captionRoutes.get, (request) => {
    const subject = parseCaptionSubject(request.query.subject);
    if (!subject)
      throw new HttpError(400, "bad_request", "subject must be track:<id> or bark:<id>");
    return services.vlm.captionResult(subject.kind, subject.id);
  });

  // Existing captions are searchable whatever the VLM state; held-out ones never match.
  registerRoute(app, captionRoutes.search, (request) =>
    searchCaptions(services.db.db, request.query),
  );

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
      // By value: gemini is a nested object (no secrets in it, the key lives in its own file).
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
        changes[key] = { from: before[key], to: after[key] };
      }
    }
    audit(services, request, "vlm.update", { changes });
    return after;
  });

  registerRoute(app, vlmRoutes.test, async (request) => {
    const { db } = services.db;
    const recent =
      db
        .select({ n: count() })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.action, "vlm.test"),
            gte(auditLog.tsMs, services.clock.now() - 60 * 60_000),
          ),
        )
        .get()?.n ?? 0;
    // Checked and reserved with no await in between, so parallel requests cannot all pass.
    if (recent + testsInFlight >= VLM_TESTS_PER_HOUR) {
      throw new HttpError(429, "rate_limited", "at most 10 connection tests an hour");
    }
    testsInFlight += 1;
    try {
      const result = await services.vlm.test(request.body.provider);
      audit(services, request, "vlm.test", {
        provider: result.provider,
        model: result.model,
        ok: result.ok,
        reason: result.reason,
        latencyMs: result.latencyMs,
      });
      return result;
    } finally {
      testsInFlight -= 1;
    }
  });

  registerRoute(app, vlmRoutes.putGeminiKey, (request) => {
    services.vlm.setGeminiKey(request.body.key);
    // No detail: not the key, not its length.
    audit(services, request, "vlm.gemini_key", null);
    return undefined;
  });

  registerRoute(app, vlmRoutes.deleteGeminiKey, (request) => {
    const removed = services.vlm.deleteGeminiKey();
    audit(services, request, "vlm.gemini_key_delete", { removed });
    return undefined;
  });
}

function audit(
  services: VlmRouteServices,
  request: FastifyRequest,
  action: string,
  detail: Record<string, unknown> | null,
): void {
  services.db.db
    .insert(auditLog)
    .values({
      tsMs: services.clock.now(),
      actor: "user",
      userId: request.user?.id ?? null,
      action,
      cameraId: null,
      detail: detail === null ? null : JSON.stringify(detail),
      ip: request.ip,
    })
    .run();
}

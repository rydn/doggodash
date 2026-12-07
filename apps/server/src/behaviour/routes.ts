// Behaviour routes (phase 6, apiRoutes.behaviour): status, segments, the user's labels, the
// review queue, the held-out evaluation and the training export. All registered together (the
// auth and HTTP coverage tests require every contract once one is). Authentication and CSRF come
// from the shared route hooks; mutations write audit rows with ids and times only. Guesses are
// never shown inside a held-out identity span (segments filtered, review items blind) and the
// export refuses those spans.
import { auditLog, type Db, tracks } from "@doggodash/db";
import { type BehaviourStatus, behaviourRoutes } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import { cameraExists } from "../playback/timeline.js";
import type { Services } from "../services.js";
import { evaluateBehaviour } from "./evaluation.js";
import { BehaviourExportBusyError, BehaviourExporter } from "./export.js";
import type { BehaviourService } from "./index.js";
import {
  createBehaviourLabel,
  deleteBehaviourLabel,
  listBehaviourLabels,
  listBehaviourSegments,
  patchBehaviourLabel,
} from "./queries.js";
import { reviewQueue } from "./review.js";
import { DEFAULT_WINDOW_SHAPE } from "./windows.js";

function audit(
  services: Services,
  request: FastifyRequest,
  action: string,
  cameraId: string | null,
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

function requireCamera(db: Db, cameraId: string): void {
  if (!cameraExists(db, cameraId)) throw new HttpError(404, "not_found", "unknown camera");
}

const OFF_STATUS: BehaviourStatus = {
  state: "off",
  reason: "analytics is not running",
  head: null,
  windowsPerMin: 0,
  backlog: 0,
  samples24h: 0,
};

export function registerBehaviourRoutes(app: FastifyInstance, services: Services): void {
  const db = services.db.db;
  const now = () => services.clock.now();
  const svc = (): BehaviourService | undefined =>
    (services.analytics as { behaviour?: BehaviourService } | undefined)?.behaviour;
  const weakMin = () => services.settings.get().vlm?.weakLabelMinScore ?? 0.8;
  // Without a behaviour service (some tests): an exporter with the default window shape.
  let fallbackExporter: BehaviourExporter | null = null;
  const exporter = () => {
    const s = svc();
    if (s) return s.exporter;
    fallbackExporter ??= new BehaviourExporter({
      db,
      exportsDir: services.paths.exportsDir,
      log: services.log.child({ area: "behaviour" }),
      now,
      shape: () => DEFAULT_WINDOW_SHAPE,
      weakLabelMinScore: weakMin,
    });
    return fallbackExporter;
  };

  registerRoute(app, behaviourRoutes.status, () => svc()?.status() ?? OFF_STATUS);

  registerRoute(app, behaviourRoutes.segments, (request) =>
    listBehaviourSegments(db, request.query),
  );

  registerRoute(app, behaviourRoutes.labels, (request) => listBehaviourLabels(db, request.query));

  registerRoute(app, behaviourRoutes.createLabel, (request) => {
    const body = request.body;
    requireCamera(db, body.cameraId);
    if (body.trackId !== null) {
      const track = db
        .select({ cameraId: tracks.cameraId })
        .from(tracks)
        .where(eq(tracks.id, body.trackId))
        .get();
      if (!track) throw new HttpError(404, "not_found", "unknown track");
      if (track.cameraId !== body.cameraId) {
        throw new HttpError(400, "bad_request", "the track is on another camera");
      }
    }
    const label = createBehaviourLabel(db, body, now());
    audit(services, request, "behaviour.label", label.cameraId, {
      labelId: label.id,
      trackId: label.trackId,
      label: label.label,
      startMs: label.startMs,
      endMs: label.endMs,
    });
    return label;
  });

  registerRoute(app, behaviourRoutes.patchLabel, (request) => {
    const { labelId } = request.params;
    const outcome = patchBehaviourLabel(db, labelId, request.body, now());
    if (!outcome.ok) {
      if (outcome.reason === "not_found") throw new HttpError(404, "not_found", "unknown label");
      throw new HttpError(400, "bad_request", "endMs must be after startMs, at most 10 minutes");
    }
    audit(services, request, "behaviour.label.update", outcome.label.cameraId, {
      labelId,
      fields: Object.keys(request.body),
    });
    return outcome.label;
  });

  registerRoute(app, behaviourRoutes.deleteLabel, (request) => {
    const { labelId } = request.params;
    const deleted = deleteBehaviourLabel(db, labelId);
    if (!deleted) throw new HttpError(404, "not_found", "unknown label");
    audit(services, request, "behaviour.label.delete", deleted.cameraId, { labelId });
    return undefined;
  });

  registerRoute(app, behaviourRoutes.review, (request) => {
    if (request.query.cameraId !== undefined) requireCamera(db, request.query.cameraId);
    return reviewQueue(services.db, request.query, svc()?.headSha() ?? null, weakMin());
  });

  registerRoute(app, behaviourRoutes.evaluation, () =>
    evaluateBehaviour(db, svc()?.headSha() ?? null, now()),
  );

  registerRoute(app, behaviourRoutes.export, async (request) => {
    try {
      const result = await exporter().export(request.body);
      audit(services, request, "behaviour.export", null, {
        name: result.name,
        windows: result.windows,
        heldOutRefused: result.heldOutRefused,
      });
      return result;
    } catch (err) {
      if (err instanceof BehaviourExportBusyError) {
        throw new HttpError(409, "export_busy", "a behaviour export is already running");
      }
      throw err;
    }
  });
}

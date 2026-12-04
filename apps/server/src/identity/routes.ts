// Identity routes (design-6/8, apiRoutes.identity): dogs, crop labelling and crop images, track
// identities and corrections, the gallery, identity spans, the blind review, the evaluation, the
// threshold sweep and the dataset export. All of them are registered together: the auth and HTTP
// coverage tests require every identity contract once one is. Authentication and CSRF come from
// the shared route hooks like every other route; mutations write audit rows with ids only (dog
// names are user data and never logged).
import { createReadStream } from "node:fs";
import { auditLog, type Db, trackEmbeddings, tracks } from "@doggodash/db";
import {
  type CropLabelRefusal,
  type Gallery as GalleryView,
  type GalleryWarning,
  type IdentityCorrection,
  type IdentitySettings,
  identityRoutes,
} from "@doggodash/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError, sendError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import { cameraExists } from "../playback/timeline.js";
import type { Services } from "../services.js";
import { cropFile } from "./crops.js";
import { evaluateSpans, tuneThresholds } from "./evaluation.js";
import {
  ExportBusyError,
  type ExportRegion,
  HeldOutSpanError,
  heldOutInSelection,
  IdentityExporter,
} from "./export.js";
import { IdentityError, type IdentityService } from "./index.js";
import { type ClassKey, dogKey, type MatcherSettings, prepareGallery } from "./matcher.js";
import {
  BadCursorError,
  createDog,
  createSpan,
  cropById,
  databaseSnapshot,
  deleteCropLabel,
  deleteSpan,
  dogRefusal,
  type GallerySnapshot,
  getSpan,
  heldOutSpans,
  labelsOfOtherModels,
  listCrops,
  listDogs,
  listSpans,
  patchDog,
  patchSpan,
  predictionContext,
  putCropLabel,
  reviewList,
  spansByIds,
  trackHeldOut,
  trackIdentityDetail,
  writeCorrection,
} from "./queries.js";

/** What the routes need from the identity service, with database fallbacks. */
export interface IdentityHooks {
  snapshot(): GallerySnapshot;
  gallery(): GalleryView;
  /** Debounced gallery rebuild after a label, span or dog change. */
  rebuild(reason: string): void;
  /** null clears the correction; the service rebuilds the gallery itself. */
  setCorrection(
    trackId: number,
    c: { kind: IdentityCorrection; dogId: number | null } | null,
  ): void;
}

function identitySettings(services: Services): IdentitySettings {
  return services.settings.get().analytics.identity;
}

function matcherSettings(s: IdentitySettings): MatcherSettings {
  return {
    minGallery: s.minGallery,
    minScore: s.minScore,
    minMargin: s.minMargin,
    minVotes: s.minVotes,
    minShare: s.minShare,
  };
}

/**
 * The identity service's hooks (services.analytics.identity). Without one (an analytics service
 * that does not provide it, e.g. some tests), database fallbacks: a gallery built straight from
 * the database with the same rules, and a correction written straight into track_identities.
 */
export function identityHooks(services: Services): IdentityHooks {
  const db = services.db.db;
  const svc = (): IdentityService | undefined =>
    (services.analytics as { identity?: IdentityService } | undefined)?.identity;
  const snapshot = (): GallerySnapshot => {
    const s = svc();
    if (s) {
      const g = s.snapshot();
      return {
        rev: g.rev,
        model: g.model,
        gallery: g.gallery,
        activeDogIds: g.activeDogIds,
        settings: g.prepared.settings,
        members: g.members,
      };
    }
    const settings = identitySettings(services);
    return databaseSnapshot(db, { ...matcherSettings(settings), ...settings });
  };
  return {
    snapshot,
    gallery: () => svc()?.gallery() ?? galleryView(db, snapshot()),
    rebuild(reason) {
      svc()?.rebuild(reason);
    },
    setCorrection(trackId, c) {
      const s = svc();
      if (s) {
        try {
          if (c === null) s.clearCorrection(trackId);
          else s.setCorrection(trackId, c);
        } catch (err) {
          if (err instanceof IdentityError) {
            throw new HttpError(err.code === "not_found" ? 404 : 400, err.code, err.message);
          }
          throw err;
        }
        return;
      }
      const effective = writeCorrection(db, trackId, c, services.clock.now());
      const track = db
        .select({ cameraId: tracks.cameraId })
        .from(tracks)
        .where(eq(tracks.id, trackId))
        .get();
      if (track) {
        services.events.emit({
          type: "track.identity",
          trackId,
          cameraId: track.cameraId,
          ...effective,
        });
      }
    },
  };
}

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

function requireCamera(db: Db, cameraId: string | null | undefined): void {
  if (cameraId !== null && cameraId !== undefined && !cameraExists(db, cameraId)) {
    throw new HttpError(404, "not_found", "unknown camera");
  }
}

const badCursor = () =>
  new HttpError(400, "invalid_request", "cursor: must be a cursor from a previous page");

function refusalError(code: CropLabelRefusal): HttpError {
  if (code === "not_found") return new HttpError(404, "not_found", "unknown crop");
  if (code === "held_out_span") {
    return new HttpError(400, code, "the crop lies in a held-out span and cannot be labelled");
  }
  return new HttpError(400, code, code === "unknown_dog" ? "unknown dog" : "the dog is archived");
}

/** Gallery counts, cohesion (mean similarity to the own centroid = |sum| / n) and warnings. */
export function galleryView(db: Db, snap: GallerySnapshot): GalleryView {
  const prepared = prepareGallery(snap.gallery, snap.activeDogIds, snap.settings);
  const active = listDogs(db).filter((d) => !d.archived);
  const classes: [number | "not_ours", ClassKey][] = [
    ...active.map((d): [number, ClassKey] => [d.id, dogKey(d.id)]),
    ["not_ours", "not_ours"],
  ];
  const perDog = classes.map(([dogId, key]) => {
    const counts = { day: 0, ir: 0 };
    let simSum = 0;
    let simN = 0;
    for (const lighting of ["day", "ir"] as const) {
      const entry = snap.gallery.byLighting.get(lighting)?.get(key);
      const n = entry?.n ?? 0;
      counts[lighting] = n;
      if (entry && n >= snap.settings.minGallery) {
        let sq = 0;
        for (const v of entry.sum) sq += v * v;
        simSum += Math.sqrt(sq);
        simN += n;
      }
    }
    const cohesion = simN === 0 ? null : Math.max(-1, Math.min(1, simSum / simN));
    return { dogId, ...counts, cohesion };
  });
  const warnings: GalleryWarning[] = [];
  if (active.length === 0) warnings.push("no_dogs");
  else {
    if (!prepared.decisive.day) warnings.push("no_day_gallery");
    if (!prepared.decisive.ir) warnings.push("no_ir_gallery");
    if (perDog.some((p) => p.dogId !== "not_ours" && p.day + p.ir === 0)) {
      warnings.push("dog_without_crops");
    }
  }
  if (snap.model !== null && labelsOfOtherModels(db, snap.model)) warnings.push("model_changed");
  return {
    rev: snap.rev,
    model: snap.model,
    perDog,
    decisive: { day: prepared.decisive.day, ir: prepared.decisive.ir },
    warnings,
  };
}

export interface IdentityRoutesOptions {
  /** Replaces the identity service's hooks (tests). */
  hooks?: IdentityHooks;
}

/** apiRoutes.identity: dogs (3), crops (5), tracks (3), gallery, spans (4), review, evaluation,
 * tuning, export. */
export function registerIdentityRoutes(
  app: FastifyInstance,
  services: Services,
  options: IdentityRoutesOptions = {},
): void {
  const db = services.db.db;
  const hooks = options.hooks ?? identityHooks(services);
  const now = () => services.clock.now();
  const ctx = () => predictionContext(hooks.snapshot());
  const exporter = new IdentityExporter({
    db,
    exportsDir: services.paths.exportsDir,
    dataDir: services.paths.dataDir,
    cropsDir: services.paths.cropsDir,
    log: services.log.child({ area: "identity" }),
    now,
  });

  // Dogs ---------------------------------------------------------------------------------------

  registerRoute(app, identityRoutes.dogs, () => ({ dogs: listDogs(db) }));

  registerRoute(app, identityRoutes.createDog, (request) => {
    const dog = createDog(db, request.body, now());
    if (dog === "duplicate_name") {
      throw new HttpError(409, "duplicate_name", "an active dog already has this name");
    }
    audit(services, request, "dog.create", null, { dogId: dog.id });
    hooks.rebuild("dogs");
    return dog;
  });

  registerRoute(app, identityRoutes.patchDog, (request) => {
    const { dogId } = request.params;
    const dog = patchDog(db, dogId, request.body, now());
    if (dog === null) throw new HttpError(404, "not_found", "unknown dog");
    if (dog === "duplicate_name") {
      throw new HttpError(409, "duplicate_name", "an active dog already has this name");
    }
    audit(services, request, "dog.update", null, { dogId, fields: Object.keys(request.body) });
    if (request.body.archived !== undefined) hooks.rebuild("dogs");
    return dog;
  });

  // Crops --------------------------------------------------------------------------------------

  registerRoute(app, identityRoutes.crops, (request) => {
    try {
      return listCrops(db, request.query, ctx());
    } catch (err) {
      if (err instanceof BadCursorError) throw badCursor();
      throw err;
    }
  });

  // The file path comes from the row (validated, resolved strictly under the crops dir).
  registerRoute(app, identityRoutes.cropImage, (request, reply) => {
    const row = db
      .select({ cropPath: trackEmbeddings.cropPath })
      .from(trackEmbeddings)
      .where(eq(trackEmbeddings.id, request.params.embeddingId))
      .get();
    const file = cropFile(services.paths.cropsDir, row?.cropPath ?? null);
    if (file === null) return sendError(reply, 404, "not_found", "no crop image");
    // Crops never change once written.
    return reply.header("cache-control", "private, max-age=86400").send(createReadStream(file));
  });

  registerRoute(app, identityRoutes.putCropLabel, (request) => {
    const { embeddingId } = request.params;
    const refusal = putCropLabel(db, embeddingId, request.body, now());
    if (refusal) throw refusalError(refusal);
    audit(services, request, "identity.label", null, {
      embeddingId,
      identity: request.body.identity,
      dogId: request.body.dogId ?? null,
      ...(request.body.posture === undefined ? {} : { posture: request.body.posture }),
    });
    hooks.rebuild("label");
    const crop = cropById(db, embeddingId, ctx());
    if (!crop) throw new HttpError(404, "not_found", "unknown crop");
    return crop;
  });

  registerRoute(app, identityRoutes.deleteCropLabel, (request) => {
    const { embeddingId } = request.params;
    if (!deleteCropLabel(db, embeddingId)) throw new HttpError(404, "not_found", "unknown crop");
    audit(services, request, "identity.label.clear", null, { embeddingId });
    hooks.rebuild("label");
    const crop = cropById(db, embeddingId, ctx());
    if (!crop) throw new HttpError(404, "not_found", "unknown crop");
    return crop;
  });

  registerRoute(app, identityRoutes.labelCrops, (request) => {
    const t = now();
    const result = db.transaction(() => {
      let updated = 0;
      const refused: { embeddingId: number; code: CropLabelRefusal }[] = [];
      for (const { embeddingId, ...label } of request.body.items) {
        const code = putCropLabel(db, embeddingId, label, t);
        if (code) refused.push({ embeddingId, code });
        else updated += 1;
      }
      return { updated, refused };
    });
    audit(services, request, "identity.label.batch", null, {
      updated: result.updated,
      refused: result.refused.length,
    });
    if (result.updated > 0) hooks.rebuild("label");
    return result;
  });

  // Track identities ---------------------------------------------------------------------------

  registerRoute(app, identityRoutes.trackIdentity, (request) => {
    const detail = trackIdentityDetail(db, request.params.trackId, ctx());
    if (!detail) throw new HttpError(404, "not_found", "unknown track");
    return detail;
  });

  const correct = (
    request: FastifyRequest,
    trackId: number,
    c: { kind: IdentityCorrection; dogId: number | null } | null,
  ) => {
    if (trackHeldOut(db, trackId) === null) throw new HttpError(404, "not_found", "unknown track");
    if (c?.dogId !== undefined && c.dogId !== null) {
      const refusal = dogRefusal(db, c.dogId);
      if (refusal) throw refusalError(refusal);
    }
    hooks.setCorrection(trackId, c);
    audit(
      services,
      request,
      c === null ? "identity.correct.clear" : "identity.correct",
      null,
      c === null ? { trackId } : { trackId, kind: c.kind, dogId: c.dogId },
    );
    const detail = trackIdentityDetail(db, trackId, ctx());
    if (!detail) throw new HttpError(404, "not_found", "unknown track");
    return detail;
  };

  registerRoute(app, identityRoutes.putCorrection, (request) =>
    correct(request, request.params.trackId, {
      kind: request.body.kind,
      dogId: request.body.dogId ?? null,
    }),
  );

  registerRoute(app, identityRoutes.deleteCorrection, (request) =>
    correct(request, request.params.trackId, null),
  );

  registerRoute(app, identityRoutes.gallery, () => hooks.gallery());

  // Spans --------------------------------------------------------------------------------------

  /** Held-out spans decide the blind rule of the statistics (dog_key -2): they rebuild [from, to). */
  const spansChanged = (from: number, to: number) =>
    services.events.emit({ type: "identity.spans", from, to });

  registerRoute(app, identityRoutes.spans, () => listSpans(db));

  registerRoute(app, identityRoutes.createSpan, (request) => {
    requireCamera(db, request.body.cameraId);
    const span = createSpan(db, request.body, now());
    audit(services, request, "identity.span.create", span.cameraId, {
      spanId: span.id,
      startMs: span.startMs,
      endMs: span.endMs,
      heldOut: span.heldOut,
    });
    // A held-out span takes its crops out of the gallery and its tracks out of the statistics.
    if (span.heldOut) {
      hooks.rebuild("span");
      spansChanged(span.startMs, span.endMs);
    }
    return span;
  });

  registerRoute(app, identityRoutes.patchSpan, (request) => {
    const { spanId } = request.params;
    requireCamera(db, request.body.cameraId);
    const change = patchSpan(db, spanId, request.body, now());
    if (change === null) throw new HttpError(404, "not_found", "unknown span");
    if (change === "invalid_times") {
      throw new HttpError(
        400,
        "invalid_request",
        "endMs: must be after startMs and at most 8 days later",
      );
    }
    audit(services, request, "identity.span.update", change.after.cameraId, {
      spanId,
      fields: Object.keys(request.body),
    });
    if (change.before.heldOut || change.after.heldOut) {
      hooks.rebuild("span");
      spansChanged(
        Math.min(change.before.startMs, change.after.startMs),
        Math.max(change.before.endMs, change.after.endMs),
      );
    }
    return change.after;
  });

  registerRoute(app, identityRoutes.deleteSpan, (request) => {
    const { spanId } = request.params;
    const span = getSpan(db, spanId);
    if (!span) throw new HttpError(404, "not_found", "unknown span");
    if (span.heldOut && span.complete && !request.query.force) {
      throw new HttpError(
        409,
        "held_out_complete",
        "the span is the held-out evaluation data; delete it with force=true",
      );
    }
    deleteSpan(db, spanId);
    audit(services, request, "identity.span.delete", span.cameraId, {
      spanId,
      startMs: span.startMs,
      endMs: span.endMs,
      heldOut: span.heldOut,
      complete: span.complete,
      force: request.query.force,
    });
    if (span.heldOut) {
      hooks.rebuild("span");
      spansChanged(span.startMs, span.endMs);
    }
    return undefined;
  });

  // Review, evaluation, tuning, export ---------------------------------------------------------

  registerRoute(app, identityRoutes.review, (request) => {
    const span = getSpan(db, request.query.spanId);
    if (!span) throw new HttpError(404, "not_found", "unknown span");
    try {
      return reviewList(db, span, request.query);
    } catch (err) {
      if (err instanceof BadCursorError) throw badCursor();
      throw err;
    }
  });

  registerRoute(app, identityRoutes.evaluation, (request) => {
    const { spanIds } = request.query;
    let spans = heldOutSpans(db);
    if (spanIds !== undefined) {
      spans = spansByIds(db, spanIds);
      if (spans.length !== spanIds.length) throw new HttpError(404, "not_found", "unknown span");
    }
    const settings = identitySettings(services);
    return evaluateSpans(db, spans, hooks.snapshot(), {
      target: settings.evalTarget,
      galleryFromCorrections: settings.galleryFromCorrections,
    });
  });

  registerRoute(app, identityRoutes.tuning, (request) =>
    tuneThresholds(db, hooks.snapshot(), {
      galleryFromCorrections: identitySettings(services).galleryFromCorrections,
      minScores: request.query.minScore,
      minMargins: request.query.minMargin,
    }),
  );

  registerRoute(app, identityRoutes.export, async (request) => {
    const body = request.body;
    let regions: ExportRegion[];
    if (body.spanIds !== undefined) {
      const ids = [...new Set(body.spanIds)];
      const spans = spansByIds(db, ids);
      if (spans.length !== ids.length) throw new HttpError(404, "not_found", "unknown span");
      regions = spans.map((s) => ({
        cameraId: s.cameraId,
        startMs: s.startMs,
        endMs: s.endMs,
        heldOut: s.heldOut,
        spanId: s.id,
      }));
    } else {
      regions = [{ cameraId: null, startMs: body.from ?? 0, endMs: body.to ?? 0 }];
    }
    // Held-out spans are the exit evaluation's data and must never become training data: any
    // selection that touches one is refused before anything is written or audited.
    const refuse = (ids: readonly number[]) =>
      new HttpError(
        400,
        "held_out_span",
        `the selection touches held-out span(s) ${ids.join(", ")}; they cannot be exported`,
      );
    const heldOut = heldOutInSelection(db, regions);
    if (heldOut.length > 0) throw refuse(heldOut);
    let result: Awaited<ReturnType<IdentityExporter["export"]>>;
    try {
      result = await exporter.export(regions, hooks.snapshot().model);
    } catch (err) {
      if (err instanceof HeldOutSpanError) throw refuse(err.spanIds);
      if (err instanceof ExportBusyError) {
        throw new HttpError(409, "export_busy", "an export is already running");
      }
      throw err;
    }
    audit(services, request, "identity.export", null, {
      spans: body.spanIds?.length ?? 0,
      from: body.from ?? null,
      to: body.to ?? null,
      crops: result.crops,
    });
    return result;
  });
}

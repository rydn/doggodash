// Audio routes (design-6, apiRoutes.audio): episodes, markers for the timeline's bark lane, the
// audio waveform, labels, labelled spans, the evaluation and the dataset export. All of them
// are registered together: the auth and HTTP coverage tests require every audio contract once
// one is. Authentication and CSRF come from the shared route hooks like every other route.
import { auditLog } from "@doggodash/db";
import { audioRoutes, decodeEpisodeCursor } from "@doggodash/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import { cameraExists } from "../playback/timeline.js";
import type { Services } from "../services.js";
import { evaluate } from "./evaluation.js";
import { AudioExporter, ExportBusyError, HeldOutSpanError } from "./export.js";
import {
  createLabel,
  createSpan,
  DEFAULT_ATTRIBUTION_WINDOW_MS,
  deleteLabel,
  deleteSpan,
  episodeDetail,
  episodesForSpan,
  heldOutSpans,
  labelsForSpan,
  listEpisodes,
  listLabels,
  listSpans,
  markers,
  patchLabel,
  patchSpan,
  spansByIds,
} from "./queries.js";
import { type PcmRunner, WaveformService } from "./waveform.js";

export interface AudioRoutesOptions {
  /** Replaces ffmpeg's decoder (tests). */
  run?: PcmRunner;
  waveformTimeoutMs?: number;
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

/** The attribution window (ms) of the settings, which T8's audio settings may not define yet. */
function attributionWindowMs(services: Services): number {
  const audio = (services.settings.get().analytics as { audio?: { attributionWindowS?: number } })
    .audio;
  const seconds = audio?.attributionWindowS;
  return typeof seconds === "number" ? seconds * 1000 : DEFAULT_ATTRIBUTION_WINDOW_MS;
}

/** apiRoutes.audio: episodes (2), markers, waveform, labels (4), spans (4), evaluation, export (2). */
export function registerAudioRoutes(
  app: FastifyInstance,
  services: Services,
  options: AudioRoutesOptions = {},
): void {
  const db = services.db.db;
  const recordingsDir = services.config.recordings.dir;
  const ffmpeg = services.config.ffmpeg.ffmpeg;
  const waveforms = new WaveformService({
    ffmpeg,
    recordingsDir,
    ...(options.run ? { run: options.run } : {}),
    ...(options.waveformTimeoutMs ? { timeoutMs: options.waveformTimeoutMs } : {}),
  });
  const exporter = new AudioExporter({
    db,
    exportsDir: services.paths.exportsDir,
    dataDir: services.paths.dataDir,
    recordingsDir,
    ffmpeg,
    log: services.log.child({ area: "audio" }),
    now: () => services.clock.now(),
    ...(options.run ? { run: options.run } : {}),
  });
  app.addHook("onClose", async () => {
    waveforms.stop();
    exporter.stop();
  });

  const updated = (episodeId: number | null) => {
    if (episodeId !== null) services.events.emit({ type: "bark.updated", episodeId });
  };

  registerRoute(app, audioRoutes.episodes, (request) => {
    const { cursor, ...query } = request.query;
    const after = cursor === undefined ? null : decodeEpisodeCursor(cursor);
    if (cursor !== undefined && after === null) {
      throw new HttpError(400, "invalid_request", "cursor: must be a cursor from a previous page");
    }
    // Captions embedded in one query, no per-row caption request. Existing captions stay visible
    // whatever the VLM state (off only stops generating); held-out ones are null.
    return listEpisodes(db, { ...query, after }, { captions: true });
  });

  registerRoute(app, audioRoutes.episode, (request) => {
    const detail = episodeDetail(db, request.params.episodeId, attributionWindowMs(services));
    if (!detail) throw new HttpError(404, "not_found", "unknown episode");
    return detail;
  });

  registerRoute(app, audioRoutes.markers, (request) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    return markers(db, cameraId, request.query.from, request.query.to);
  });

  registerRoute(app, audioRoutes.waveform, async (request) => {
    const { cameraId } = request.params;
    requireCamera(services, cameraId);
    const { waveform } = await waveforms.waveform(
      db,
      cameraId,
      request.query.from,
      request.query.to,
    );
    return waveform;
  });

  registerRoute(app, audioRoutes.labels, (request) => listLabels(db, request.query));

  registerRoute(app, audioRoutes.createLabel, (request) => {
    requireCamera(services, request.body.cameraId);
    const change = createLabel(db, request.body, services.clock.now());
    updated(change.episodeId);
    return change.label;
  });

  registerRoute(app, audioRoutes.patchLabel, (request) => {
    const change = patchLabel(db, request.params.labelId, request.body, services.clock.now());
    if (!change) throw new HttpError(404, "not_found", "unknown label");
    updated(change.episodeId);
    return change.label;
  });

  registerRoute(app, audioRoutes.deleteLabel, (request) => {
    const change = deleteLabel(db, request.params.labelId);
    if (!change) throw new HttpError(404, "not_found", "unknown label");
    updated(change.episodeId);
    return undefined;
  });

  registerRoute(app, audioRoutes.labelSpans, (request) => listSpans(db, request.query.cameraId));

  registerRoute(app, audioRoutes.createLabelSpan, (request) => {
    requireCamera(services, request.body.cameraId);
    const span = createSpan(db, request.body, services.clock.now());
    audit(services, request, "audio.span.create", span.cameraId, {
      spanId: span.id,
      startMs: span.startMs,
      endMs: span.endMs,
    });
    return span;
  });

  registerRoute(app, audioRoutes.patchLabelSpan, (request) => {
    const { spanId } = request.params;
    const span = patchSpan(db, spanId, request.body, services.clock.now());
    if (!span) throw new HttpError(404, "not_found", "unknown span");
    audit(services, request, "audio.span.update", span.cameraId, {
      spanId,
      fields: Object.keys(request.body),
    });
    return span;
  });

  registerRoute(app, audioRoutes.deleteLabelSpan, (request) => {
    const span = deleteSpan(db, request.params.spanId);
    if (!span) throw new HttpError(404, "not_found", "unknown span");
    audit(services, request, "audio.span.delete", span.cameraId, {
      spanId: span.id,
      startMs: span.startMs,
      endMs: span.endMs,
      complete: span.complete,
    });
    return undefined;
  });

  registerRoute(app, audioRoutes.evaluation, (request) => {
    const { spanIds, tolerancePct, toleranceAbs, dedupe } = request.query;
    let selected = heldOutSpans(db);
    if (spanIds !== undefined) {
      selected = spansByIds(db, spanIds);
      if (selected.length !== new Set(spanIds).size) {
        throw new HttpError(404, "not_found", "unknown span");
      }
    }
    const complete = selected.filter((s) => s.complete);
    return evaluate({
      spans: complete,
      episodes: complete.flatMap((s) => episodesForSpan(db, s)),
      labels: complete.flatMap((s) => labelsForSpan(db, s)),
      tolerancePct,
      toleranceAbs,
      dedupe,
      incompleteSpans: selected.length - complete.length,
      unreviewed: complete.reduce((n, s) => n + s.counts.unreviewed, 0),
    });
  });

  registerRoute(app, audioRoutes.startExport, (request) => {
    const ids = [...new Set(request.body.spanIds)];
    const spans = spansByIds(db, ids);
    if (spans.length !== ids.length) throw new HttpError(404, "not_found", "unknown span");
    // Held-out spans are the exit evaluation's data and must never become training data.
    const heldOut = spans.filter((s) => s.heldOut).map((s) => s.id);
    const refuseHeldOut = (err: HeldOutSpanError) =>
      new HttpError(400, "held_out_span", err.message);
    if (heldOut.length > 0) throw refuseHeldOut(new HeldOutSpanError(heldOut));
    let jobId: string;
    try {
      jobId = exporter.start(spans);
    } catch (err) {
      if (err instanceof HeldOutSpanError) throw refuseHeldOut(err);
      if (err instanceof ExportBusyError) {
        throw new HttpError(409, "export_busy", "an export is already running");
      }
      throw err;
    }
    audit(services, request, "audio.export", null, { jobId, spans: ids.length });
    return { jobId };
  });

  registerRoute(app, audioRoutes.exportJob, (request) => {
    const job = exporter.get(request.params.jobId);
    if (!job) throw new HttpError(404, "not_found", "unknown export");
    return job;
  });
}

// Statistics routes (design-5, apiRoutes.stats): the ten contracts of packages/shared api/stats.ts.
// Reads come from the rollup tables only (queries.ts); baseline flags are computed at read time.
// The routes take a structural slice of Services plus the StatsService, so they compile and test
// on their own; http/server.ts wires them in. Authentication and CSRF come from the shared route
// hooks; the rebuild writes an audit row with days only.
import { createReadStream } from "node:fs";
import { auditLog } from "@doggodash/db";
import { statsRoutes } from "@doggodash/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError, sendError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import { cameraExists } from "../playback/timeline.js";
import type { Services } from "../services.js";
import {
  barkCalendar,
  baselines,
  dayList,
  heat,
  overview,
  type ReadContext,
  series,
  today,
  zoneStats,
} from "./queries.js";
import { HeatSnapshots, snapshotCacheDir } from "./snapshot.js";
import type { StatsService } from "./types.js";

/** What the stats routes need. */
export type StatsRouteServices = Pick<
  Services,
  "db" | "clock" | "settings" | "config" | "paths" | "log" | "secrets"
> & { stats: StatsService };

export interface StatsRoutesOptions {
  /** Replaces the heatmap still cutter (tests). */
  snapshots?: Pick<HeatSnapshots, "get">;
}

/** apiRoutes.stats: overview, days, barks calendar, series, heat, heat still, zones, baselines,
 * status, rebuild. */
export function registerStatsRoutes(
  app: FastifyInstance,
  services: StatsRouteServices,
  options: StatsRoutesOptions = {},
): void {
  const db = services.db.db;
  const readContext = (): ReadContext => ({
    timezone: services.stats.timezone(),
    nowMs: services.clock.now(),
    anomaly: services.settings.get().stats.anomaly,
    night: services.settings.get().stats.night,
  });
  const snapshots =
    options.snapshots ??
    new HeatSnapshots({
      db,
      log: services.log.child({ area: "stats" }),
      now: () => services.clock.now(),
      cacheDir: snapshotCacheDir(services.paths.dataDir),
      recordingsDir: services.config.recordings.dir,
      ffmpeg: services.config.ffmpeg.ffmpeg,
      redact: (text) => services.secrets.redact(text),
    });
  const requireCamera = (cameraId: string) => {
    if (!cameraExists(db, cameraId)) throw new HttpError(404, "not_found", "unknown camera");
  };

  registerRoute(app, statsRoutes.overview, (request) => {
    const rc = readContext();
    return overview(db, request.query.day ?? today(rc), rc);
  });

  registerRoute(app, statsRoutes.days, (request) => {
    if (request.query.camera !== "*") requireCamera(request.query.camera);
    return dayList(db, request.query, readContext());
  });

  registerRoute(app, statsRoutes.barkCalendar, (request) =>
    barkCalendar(db, request.query, readContext()),
  );

  registerRoute(app, statsRoutes.series, (request) => {
    if (request.query.camera !== "*") requireCamera(request.query.camera);
    return series(db, request.query, readContext());
  });

  registerRoute(app, statsRoutes.heat, (request) => {
    requireCamera(request.query.camera);
    return heat(db, request.query, readContext());
  });

  registerRoute(app, statsRoutes.heatSnapshot, async (request, reply) => {
    const { camera, preset } = request.query;
    requireCamera(camera);
    const file = await snapshots.get(camera, preset);
    if (file === null) return sendError(reply, 404, "no_snapshot", "no still for this preset yet");
    return reply
      .type("image/jpeg")
      .header("cache-control", "private, max-age=3600")
      .send(createReadStream(file));
  });

  registerRoute(app, statsRoutes.zones, (request) => zoneStats(db, request.query, readContext()));

  registerRoute(app, statsRoutes.baselines, (request) => {
    const rc = readContext();
    return baselines(db, request.query.day ?? today(rc), request.query.dogKey, rc);
  });

  registerRoute(app, statsRoutes.status, () => services.stats.statsStatus());

  registerRoute(app, statsRoutes.rebuild, async (request) => {
    const { from, to } = request.body;
    const result = await services.stats.rebuild(from, to);
    audit(services, request, "stats.rebuild", { from, to, days: result.days });
    return { days: result.days };
  });
}

function audit(
  services: StatsRouteServices,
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

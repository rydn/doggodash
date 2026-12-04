// Retention and storage (T9, design-2): every 5 min one pass (age deletion, then the free-space
// guard; see pass.ts), the disk_low notification, and GET /api/storage + /api/storage/daily.
// Phase 2 (design-4 s16/s17): age deletion also keeps footage around protected-class tracks
// (event-aware policy), an hourly prune trims analytics data, and the track thumbnailer runs
// here because its files follow retention. Phase 3 (design-5): labelled audio spans always keep
// their footage, bark episodes keep it while protectBarkFootage is on, and the prune trims bark
// episodes and audio coverage too. Phase 5 (design-7): the prune holds back the raw rows of a day
// still waiting for its statistics rebuild (stats-guard.ts; at most 48 h, then a degraded status)
// and returns freed pages afterwards.
import { existsSync } from "node:fs";
import {
  type Settings,
  type Storage,
  type StorageDailyEntry,
  storageRoutes,
} from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import {
  ANALYTICS_PRUNE_INTERVAL_MS,
  type PruneResult,
  pruneAnalytics,
} from "../analytics/prune.js";
import { anyPolicy, eventAwarePolicy } from "../analytics/retention-policy.js";
import { Thumbnailer, type ThumbnailerOptions } from "../analytics/thumbnails.js";
import { type AudioPruneResult, pruneAudio } from "../audio/prune.js";
import { barkPolicy, labelSpanPolicy } from "../audio/retention-policy.js";
import { registerRoute } from "../http/routes.js";
import type { NotifyService } from "../notify/index.js";
import { isMountPoint, type RecorderService, VOLUME_MISSING } from "../recorder/index.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentStatus, Core, Services } from "../services.js";
import { type DayKey, dayStartMs, hostTimeZone, resolveTimeZone } from "../stats/time.js";
import {
  BATCH_SIZE,
  HYSTERESIS_BYTES,
  type PassResult,
  type RetentionPolicy,
  retainUntilPolicy,
  runRetentionPass,
  VACUUM_PAGES,
} from "./pass.js";
import { HOLD_BACK_MAX_AGE_MS, staleDirtyDays, statsHoldBack } from "./stats-guard.js";
import {
  cameraUsage,
  DAY_MS,
  dailyUsage,
  freeThresholdBytes,
  GIB,
  nodeStatfs,
  projectedDaysLeft,
  type StatfsFn,
  utcDayStart,
  type VolumeSpace,
} from "./usage.js";

export {
  type PassResult,
  type RetentionPolicy,
  retainUntilPolicy,
  runRetentionPass,
  type SegmentRef,
} from "./pass.js";
export { freeThresholdBytes, type StatfsFn, type VolumeSpace } from "./usage.js";

export interface RetentionDeps extends Core {
  recorder: RecorderService;
  notify: NotifyService;
}

export interface RetentionRun {
  atMs: number;
  deletedSegments: number;
  freedBytes: number;
}

/** start(): the 5 min retention pass (age, then free-space guard) on core.scheduler. */
export interface RetentionService extends Component {
  /** One pass now (also used by tests and after settings changes). */
  runOnce(): Promise<RetentionRun>;
  lastRun(): RetentionRun | null;
  /** One analytics prune now (samples, thumbnails, tracks, events_in, coverage, audio). */
  pruneAnalytics(): Promise<AnalyticsPruneResult>;
}

/** The analytics prune with the audio part (bark episodes, audio coverage). */
export type AnalyticsPruneResult = PruneResult & { audio: AudioPruneResult };

export interface RetentionOptions {
  statfs: StatfsFn;
  isMountPoint: (path: string) => boolean;
  /**
   * Default: retain_until_ms, a protected-class track overlapping the segment, a labelled audio
   * span, or (protectBarkFootage) a bark episode.
   */
  policy: RetentionPolicy;
  intervalMs: number;
  /** First pass after start() (a full disk should not wait 5 min). */
  initialDelayMs: number;
  hysteresisBytes: number;
  batchSize: number;
  analyticsPruneIntervalMs: number;
  /** Test seams of the thumbnailer (ffmpeg runner, waits). */
  thumbnails: Partial<Omit<ThumbnailerOptions, "db" | "log" | "clock" | "events" | "scheduler">>;
}

export const RETENTION_INTERVAL_MS = 5 * 60_000;
/** The first analytics prune runs this long after start(). */
export const ANALYTICS_PRUNE_DELAY_MS = 10 * 60_000;

/** What the routes need besides Core (kept off the public RetentionService type). */
interface RetentionInternals {
  volume(): Promise<{ mounted: boolean; space: VolumeSpace | null }>;
}

const internals = new WeakMap<RetentionService, RetentionInternals>();

export function createRetention(
  deps: RetentionDeps,
  overrides: Partial<RetentionOptions> = {},
): RetentionService {
  /** Settings of the pass in progress: the policy reads them once per pass, not per segment. */
  let passSettings: Settings | null = null;
  const analyticsSettings = () => (passSettings ?? deps.settings.get()).analytics;
  const options: RetentionOptions = {
    statfs: nodeStatfs,
    isMountPoint,
    policy: anyPolicy(
      retainUntilPolicy,
      eventAwarePolicy(deps.db, analyticsSettings),
      labelSpanPolicy(deps.db),
      barkPolicy(deps.db, analyticsSettings),
    ),
    intervalMs: RETENTION_INTERVAL_MS,
    initialDelayMs: 30_000,
    hysteresisBytes: HYSTERESIS_BYTES,
    batchSize: BATCH_SIZE,
    analyticsPruneIntervalMs: ANALYTICS_PRUNE_INTERVAL_MS,
    thumbnails: {},
    ...overrides,
  };
  const log = deps.log.child({ area: "retention" });
  const rec = deps.config.recordings;
  const thumbnailer = new Thumbnailer({
    db: deps.db,
    log: deps.log.child({ area: "thumbnails" }),
    clock: deps.clock,
    events: deps.events,
    scheduler: deps.scheduler,
    recordingsDir: rec.dir,
    thumbnailsDir: deps.paths.thumbnailsDir,
    ffmpeg: deps.config.ffmpeg.ffmpeg,
    redact: (text) => deps.secrets.redact(text),
    ...options.thumbnails,
  });

  let state: ComponentStatus["state"] = "stopped";
  let detail: string | null = null;
  let last: RetentionRun | null = null;
  let task: ScheduledTask | null = null;
  let pruneTask: ScheduledTask | null = null;
  let unsubscribe: (() => void) | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let wasShort = false;
  /** The dirty day the last prune was held back for (logged once per day, not every hour). */
  let heldBackDay: DayKey | null = null;
  /**
   * The oldest dirty day the prune stopped waiting for (first marked over HOLD_BACK_MAX_AGE_MS
   * ago: its rebuild keeps failing or never ran). Shown as a degraded status until it is gone.
   */
  let staleDay: DayKey | null = null;
  let statsZone: string | null = null;
  /** Local day start in the stats time zone (config.stats.timezone; null: the host zone). */
  const statsDayStart = (day: DayKey): number => {
    if (statsZone === null) {
      try {
        statsZone = resolveTimeZone(deps.config.stats.timezone);
      } catch {
        statsZone = hostTimeZone();
      }
    }
    return dayStartMs(day, statsZone);
  };

  /** Mounted (require_mount) or at least present: never statfs or unlink on the internal disk. */
  const volumeReady = (): boolean =>
    rec.require_mount !== null ? options.isMountPoint(rec.require_mount) : existsSync(rec.dir);

  const notifyDiskLow = (result: PassResult) => {
    const free = result.space ? `${(result.space.freeBytes / GIB).toFixed(1)} GiB` : "unknown";
    const body =
      result.guard === "impossible"
        ? `The free-space threshold is larger than the recordings volume, so it is ignored and ` +
          `no footage is deleted for it. Lower the minimum free space in Settings (free: ${free}).`
        : result.guard === "short"
          ? `The recordings volume is below its free-space threshold and there is no more footage ` +
            `to delete (free: ${free}).`
          : `The free-space guard deleted ${result.guardDeletedYoung} recordings younger than the ` +
            `retention period to keep space free (free now: ${free}).`;
    deps.notify
      .notify({
        kind: "disk_low",
        title: "Recordings disk low",
        body,
        priority: 4,
        dedupeKey: "disk_low",
      })
      .catch((err: unknown) => log.warn({ err }, "notify failed"));
  };

  const pass = async (): Promise<RetentionRun> => {
    const nowMs = deps.clock.now();
    if (!volumeReady()) {
      if (detail !== VOLUME_MISSING) log.warn("recordings volume missing; retention skipped");
      state = "error";
      detail = VOLUME_MISSING;
      last = { atMs: nowMs, deletedSegments: 0, freedBytes: 0 };
      return last;
    }
    let result: PassResult;
    try {
      passSettings = deps.settings.get();
      result = await runRetentionPass({
        db: deps.db,
        recordingsDir: rec.dir,
        nowMs,
        settings: passSettings,
        openFiles: deps.recorder.openFiles(),
        statfs: options.statfs,
        policy: options.policy,
        hysteresisBytes: options.hysteresisBytes,
        guardMinAgeMs: rec.guard_min_age_hours * 3_600_000,
        batchSize: options.batchSize,
        log,
      });
    } catch (err) {
      state = "error";
      detail = "retention pass failed";
      throw err;
    } finally {
      passSettings = null;
    }
    const deleted = result.ageDeleted + result.guardDeleted;
    last = { atMs: nowMs, deletedSegments: deleted, freedBytes: result.freedBytes };
    if (result.guard === "short" || result.guard === "impossible") {
      state = "degraded";
      detail =
        result.guard === "impossible"
          ? "free-space threshold exceeds the volume"
          : "free space below threshold";
    } else if (result.guard === "unknown") {
      state = "degraded";
      detail = "cannot read free space";
    } else {
      state = "running";
      detail = null;
    }
    if (deleted > 0) {
      log.info(
        {
          ageDeleted: result.ageDeleted,
          guardDeleted: result.guardDeleted,
          freedBytes: result.freedBytes,
        },
        "retention pass deleted footage",
      );
      deps.events.emit({ type: "storage.updated" });
    }
    // A disk that stays full would otherwise add an outbox row every pass: only on the way in.
    const short = result.guard === "short" || result.guard === "impossible";
    if (result.guardDeletedYoung > 0 || (short && !wasShort)) notifyDiskLow(result);
    wasShort = short;
    return last;
  };

  /** Passes never overlap: a call during a pass runs after it. */
  const runOnce = (): Promise<RetentionRun> => {
    const next = chain.then(pass);
    chain = next.catch(() => undefined);
    return next;
  };

  /** Analytics prune, queued behind (never alongside) a retention pass. */
  const prune = (): Promise<AnalyticsPruneResult> => {
    const next = chain.then(async () => {
      const nowMs = deps.clock.now();
      const settings = deps.settings.get().analytics;
      // Rule P3: nothing a pending rollup rebuild still reads is pruned before the rebuild ran,
      // but no day is waited for longer than HOLD_BACK_MAX_AGE_MS (review F8).
      const bound = { nowMs, maxAgeMs: HOLD_BACK_MAX_AGE_MS };
      const hold = statsHoldBack(deps.db.db, statsDayStart, bound);
      const stale = staleDirtyDays(deps.db.db, bound)[0] ?? null;
      if (stale !== null && stale !== staleDay) {
        log.warn(
          { day: stale, maxAgeHours: HOLD_BACK_MAX_AGE_MS / 3_600_000 },
          "statistics rebuild pending too long; prune no longer held back for it",
        );
      }
      staleDay = stale;
      const latestCutoff =
        nowMs - Math.min(settings.sampleRetentionDays, settings.trackRetentionDays) * DAY_MS;
      const holdBackMs = hold !== null && hold.startMs < latestCutoff ? hold.startMs : null;
      if (hold !== null && holdBackMs !== null && hold.day !== heldBackDay) {
        log.info({ day: hold.day }, "prune held back for pending statistics");
      }
      heldBackDay = holdBackMs === null ? null : (hold?.day ?? null);
      const result = await pruneAnalytics({
        db: deps.db,
        thumbnailsDir: deps.paths.thumbnailsDir,
        cropsDir: deps.paths.cropsDir,
        nowMs,
        settings,
        log,
        holdBackMs,
      });
      const audio = await pruneAudio({ db: deps.db, nowMs, settings, log, holdBackMs });
      const deleted =
        result.samples +
        result.tracks +
        result.eventsIn +
        result.coverage +
        result.embeddings +
        audio.episodes +
        audio.coverage;
      if (deleted > 0) deps.db.sqlite.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
      return { ...result, audio };
    });
    chain = next.catch(() => undefined);
    return next;
  };

  const service: RetentionService = {
    name: "retention",
    async start() {
      if (task) return;
      state = "running";
      detail = null;
      task = deps.scheduler.every("retention", options.intervalMs, runOnce, {
        initialDelayMs: options.initialDelayMs,
      });
      pruneTask = deps.scheduler.every("analytics.prune", options.analyticsPruneIntervalMs, prune, {
        initialDelayMs: Math.min(ANALYTICS_PRUNE_DELAY_MS, options.analyticsPruneIntervalMs),
      });
      thumbnailer.start();
      // A shorter retention or a higher threshold applies right away, not 5 min later.
      unsubscribe = deps.settings.onChange(() => {
        void runOnce().catch((err: unknown) => log.error({ err }, "retention pass failed"));
      });
    },
    async stop() {
      task?.cancel();
      task = null;
      pruneTask?.cancel();
      pruneTask = null;
      unsubscribe?.();
      unsubscribe = null;
      await thumbnailer.stop();
      await chain;
      state = "stopped";
      detail = null;
      staleDay = null;
    },
    status: () =>
      state === "running" && staleDay !== null
        ? {
            name: "retention",
            state: "degraded",
            detail: `statistics rebuild of ${staleDay} pending too long; prune no longer waits`,
          }
        : { name: "retention", state, detail },
    runOnce,
    lastRun: () => last,
    pruneAnalytics: prune,
  };
  internals.set(service, {
    async volume() {
      if (!volumeReady()) return { mounted: false, space: null };
      try {
        return { mounted: true, space: await options.statfs(rec.dir) };
      } catch {
        return { mounted: true, space: null };
      }
    },
  });
  return service;
}

/** The GET /api/storage body. */
export async function storageSummary(services: Services): Promise<Storage> {
  const rec = services.config.recordings;
  const settings = services.settings.get();
  const volume = await (internals.get(services.retention)?.volume() ??
    Promise.resolve({ mounted: existsSync(rec.dir), space: null }));
  const space = volume.space;
  const thresholdBytes = freeThresholdBytes(settings, space?.totalBytes ?? null);
  const cameras = cameraUsage(services.db.db, services.clock.now());
  const usedBytes = cameras.reduce((sum, c) => sum + c.bytes, 0);
  const dailyBytes = cameras.reduce((sum, c) => sum + c.dailyBytes, 0);
  return {
    volume: {
      path: rec.require_mount ?? rec.dir,
      mounted: volume.mounted,
      totalBytes: space?.totalBytes ?? null,
      freeBytes: space?.freeBytes ?? null,
    },
    thresholdBytes,
    retentionDays: settings.retentionDays,
    cameras: cameras.map(({ cameraId, bytes, oldestMs, gbPerDay7d }) => ({
      cameraId,
      bytes,
      oldestMs,
      gbPerDay7d,
    })),
    projectedDaysLeft: projectedDaysLeft({
      usedBytes,
      freeBytes: space?.freeBytes ?? null,
      thresholdBytes,
      dailyBytes,
    }),
    lastRetentionRun: services.retention.lastRun(),
  };
}

/** The GET /api/storage/daily body: the last `days` UTC days, today included. */
export function storageDaily(services: Services, days: number): StorageDailyEntry[] {
  const now = services.clock.now();
  const from = utcDayStart(now) - (days - 1) * DAY_MS;
  return dailyUsage(services.db.db, from, utcDayStart(now) + DAY_MS);
}

/** storageRoutes: summary (GET /api/storage), daily. */
export function registerRetentionRoutes(app: FastifyInstance, services: Services): void {
  registerRoute(app, storageRoutes.summary, () => storageSummary(services));
  registerRoute(app, storageRoutes.daily, (request) => storageDaily(services, request.query.days));
}

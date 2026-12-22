import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type DbHandle, migrateWithBackup, openDb } from "@doggodash/db";
import { serverDataPaths } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { reconcileCameras } from "./cameras/reconcile.js";
import { loadConfig, SettingsStore } from "./config.js";
import { EventBus } from "./http/events.js";
import { buildHttpServer, type HttpOptions } from "./http/server.js";
import type { Logger, LoggerHandle } from "./log.js";
import { type Clock, Scheduler, systemClock } from "./scheduler.js";
import { collectSecrets, type Secrets } from "./secrets.js";
import {
  type Areas,
  areaStatuses,
  type Core,
  createAreas,
  type Services,
  startAreas,
  stopAreas,
} from "./services.js";
import { acquireInstanceLock, killStaleChildren } from "./supervisor/pidfiles.js";

/**
 * launchd's ExitTimeOut and the systemd unit's TimeoutStopSec (deploy/linux) are 30 s: everything
 * must be down well before that.
 */
export const SHUTDOWN_TIMEOUT_MS = 25_000;

export interface BootOptions {
  logger: LoggerHandle;
  /** Secrets shared with the logger's redact hook; filled from the camera config here. */
  secrets: Secrets;
  serverConfigPath?: string;
  cameraConfigPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  clock?: Clock;
  /** Override the listen port (tests use 0). */
  port?: number;
  /** false: build everything but do not listen (tests use app.inject). */
  listen?: boolean;
  http?: HttpOptions;
  /** Replace the area services (tests). */
  createAreas?: (core: Core) => Areas;
  /** Called with each shutdown step name, in order (tests). */
  onShutdownStep?: (step: string) => void;
}

export interface RunningServer {
  app: FastifyInstance;
  services: Services;
  /** "http://host:port" once listening, else null. */
  address: string | null;
  /** Idempotent; resolves when everything is down. */
  shutdown(reason: string): Promise<void>;
}

function closeDb(db: DbHandle, log: Logger): void {
  try {
    db.sqlite.pragma("optimize");
  } catch (err) {
    log.warn({ err }, "PRAGMA optimize failed");
  }
  db.sqlite.close();
}

/**
 * Startup order (design-1): config (camera file must be 0600) -> secrets -> data dirs -> stale
 * children -> DB (backup if migrations pending, migrate) -> reconcile cameras -> areas (go2rtc,
 * recorders, timers, ...) -> HTTP listen. A failure before the areas start aborts the boot;
 * area failures are logged and reported through their status instead.
 */
export async function bootServer(options: BootOptions): Promise<RunningServer> {
  const log = options.logger.logger;
  const clock = options.clock ?? systemClock;
  const loaded = loadConfig({
    ...(options.serverConfigPath !== undefined ? { server: options.serverConfigPath } : {}),
    ...(options.cameraConfigPath !== undefined ? { cameras: options.cameraConfigPath } : {}),
  });
  options.secrets.set(collectSecrets(loaded.cameras, options.env ?? process.env));
  const config = loaded.server;
  log.level = config.log_level;
  log.info(
    { serverConfig: loaded.serverConfigPath, cameras: loaded.cameras.cameras.map((c) => c.id) },
    "config loaded",
  );

  const paths = serverDataPaths(config);
  for (const dir of [paths.dataDir, paths.backupsDir, paths.runDir, paths.exportsDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  mkdirSync(paths.binDir, { recursive: true, mode: 0o755 });
  mkdirSync(dirname(paths.dbFile), { recursive: true, mode: 0o700 });

  // First of all: a second server on this data dir must not treat the first one's children as stale.
  const releaseLock = acquireInstanceLock(paths.runDir);
  let db: ReturnType<typeof openDb>;
  try {
    await killStaleChildren(paths.runDir, { log });
    db = openDb(paths.dbFile);
  } catch (err) {
    releaseLock();
    throw err;
  }
  let scheduler: Scheduler | null = null;
  let areas: Areas | null = null;
  let app: FastifyInstance | null = null;
  try {
    const migrated = migrateWithBackup(db, paths.backupsDir);
    if (migrated.applied > 0) {
      log.info({ applied: migrated.applied, backup: migrated.backupFile }, "database migrated");
    }
    const reconciled = reconcileCameras(db.db, loaded.cameras, clock.now());
    log.info(reconciled, "cameras reconciled");

    scheduler = new Scheduler({ log, clock });
    const core: Core = {
      config,
      cameras: loaded.cameras,
      paths,
      db,
      log,
      secrets: options.secrets,
      events: new EventBus(),
      scheduler,
      settings: new SettingsStore(db, config, clock),
      clock,
    };
    areas = (options.createAreas ?? createAreas)(core);
    const services: Services = { ...core, ...areas };
    app = await buildHttpServer(services, options.http);
    await startAreas(services);
    for (const status of areaStatuses(services)) {
      log.info({ area: status.name, state: status.state, detail: status.detail }, "area status");
    }

    let address: string | null = null;
    if (options.listen !== false) {
      address = await app.listen({
        host: config.http.host,
        port: options.port ?? config.http.port,
      });
      log.info({ address }, "listening");
    }

    let shuttingDown: Promise<void> | null = null;
    const httpApp = app;
    const runningScheduler = scheduler;
    const step = (name: string) => {
      options.onShutdownStep?.(name);
      log.info({ step: name }, "shutdown");
    };
    const shutdown = (reason: string): Promise<void> => {
      shuttingDown ??= (async () => {
        log.info({ reason }, "shutting down");
        step("http");
        await closeHttp(httpApp, log);
        step("scheduler");
        await runningScheduler.stop();
        step("areas");
        await stopAreas(services);
        step("db");
        closeDb(db, log);
        releaseLock();
        step("done");
      })();
      return shuttingDown;
    };
    return { app, services, address, shutdown };
  } catch (err) {
    // Undo what was started; the caller logs the error and exits.
    if (app) await app.close().catch(() => {});
    if (scheduler) await scheduler.stop().catch(() => {});
    if (areas) await stopAreas({ ...(areas as Areas), log } as Services, 5000).catch(() => {});
    closeDb(db, log);
    releaseLock();
    throw err;
  }
}

/** Stop accepting and close connections; give in-flight requests 5 s, then cut them. */
async function closeHttp(app: FastifyInstance, log: Logger): Promise<void> {
  const timer = setTimeout(() => {
    log.warn("HTTP connections still open after 5 s; closing them");
    app.server.closeAllConnections();
  }, 5000);
  try {
    await app.close();
  } catch (err) {
    log.error({ err }, "HTTP close failed");
  } finally {
    clearTimeout(timer);
  }
}

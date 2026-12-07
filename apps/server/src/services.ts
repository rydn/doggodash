import type { DbHandle } from "@doggodash/db";
import type { CameraConfig, ServerConfig, ServerDataPaths } from "@doggodash/shared";
import {
  type AnalyticsOptions,
  type AnalyticsService,
  createAnalytics,
} from "./analytics/index.js";
import { type AuthService, createAuth } from "./auth/index.js";
import { type BackupService, createBackup } from "./backup/index.js";
import type { SettingsStore } from "./config.js";
import { createDigest, type DigestService } from "./digest/index.js";
import { createGo2rtc, type Go2rtcService } from "./go2rtc/index.js";
import { createHealth, type HealthService } from "./health/index.js";
import type { EventBus } from "./http/events.js";
import { createLive, type LiveService } from "./live/index.js";
import type { Logger } from "./log.js";
import { createNotify, type NotifyService } from "./notify/index.js";
import { clipSegmentsInUse, createPlayback, type PlaybackService } from "./playback/index.js";
import { createPtz, type PtzService } from "./ptz/index.js";
import { createRecorder, type RecorderOptions, type RecorderService } from "./recorder/index.js";
import { createRetention, type RetentionService } from "./retention/index.js";
import type { Clock, Scheduler } from "./scheduler.js";
import type { Secrets } from "./secrets.js";
import { createStats, type StatsOptions, type StatsService } from "./stats/index.js";
import { createSystem, type SystemService } from "./system/index.js";
import { createTalkback, type TalkbackService } from "./talkback/index.js";
import { createVlm, type VlmOptions, type VlmService } from "./vlm/index.js";

/** What every area gets: config, database, logging, timers and the event bus. */
export interface Core {
  config: ServerConfig;
  /** cameras.local.yaml (holds secrets: never log or serialise it). */
  cameras: CameraConfig;
  paths: ServerDataPaths;
  db: DbHandle;
  log: Logger;
  secrets: Secrets;
  events: EventBus;
  scheduler: Scheduler;
  settings: SettingsStore;
  clock: Clock;
}

export type ComponentState = "stopped" | "starting" | "running" | "degraded" | "error";

export interface ComponentStatus {
  name: string;
  state: ComponentState;
  /** Short, redacted reason (e.g. "recordings volume missing"). */
  detail: string | null;
}

/** Lifecycle every area service implements. start() must not throw for runtime trouble (it
 * reports it through status()); it throws only for programming errors. */
export interface Component {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): ComponentStatus;
}

export interface Areas {
  notify: NotifyService;
  auth: AuthService;
  system: SystemService;
  go2rtc: Go2rtcService;
  recorder: RecorderService;
  health: HealthService;
  retention: RetentionService;
  backup: BackupService;
  playback: PlaybackService;
  ptz: PtzService;
  live: LiveService;
  talkback: TalkbackService;
  analytics: AnalyticsService;
  stats: StatsService;
  vlm: VlmService;
  digest: DigestService;
}

export type AreaName = keyof Areas;

/** Everything route handlers can reach. */
export type Services = Core & Areas;

/**
 * Start order (design-1): go2rtc must be up before the recorders, timers after them; HTTP
 * listens after all of these. Analytics late: it needs go2rtc and is not on the critical path.
 * Statistics after analytics: it only reads what the other areas write.
 */
export const START_ORDER: readonly AreaName[] = [
  "notify",
  "auth",
  "system",
  "go2rtc",
  "recorder",
  "health",
  "retention",
  "backup",
  "playback",
  "ptz",
  "live",
  "talkback",
  "analytics",
  "stats",
  // Phase 6: captions last; it only reads closed events and footage.
  "vlm",
  // Summaries: the evening digest reads what the others write (and asks vlm for prose).
  "digest",
];

/**
 * Stop order after HTTP has stopped accepting: client sessions first, then the vision daemon,
 * then timers, then the recorders (ffmpeg finalises the open segment, the last one is indexed)
 * and go2rtc last. Statistics before analytics, so shutdown waits for a running build.
 */
export const STOP_ORDER: readonly AreaName[] = [
  "digest",
  "live",
  "talkback",
  "vlm",
  "stats",
  "analytics",
  "ptz",
  "playback",
  "system",
  "health",
  "retention",
  "backup",
  "recorder",
  "go2rtc",
  "notify",
  "auth",
];

/** Test seams of the areas that have them (shorter timings); production passes none. */
export interface AreaOptions {
  recorder?: Partial<RecorderOptions>;
  analytics?: AnalyticsOptions;
  stats?: Partial<StatsOptions>;
  vlm?: VlmOptions;
}

/** Build every area service. Dependencies between areas are explicit and acyclic. */
export function createAreas(core: Core, options: AreaOptions = {}): Areas {
  const notify = createNotify(core);
  const auth = createAuth(core);
  const go2rtc = createGo2rtc(core);
  const recorder = createRecorder({ ...core, go2rtc, notify }, options.recorder);
  const health = createHealth({ ...core, go2rtc, recorder, notify });
  const playback = createPlayback(core);
  // Clip exports pin the segments they read (phase 6).
  const retention = createRetention({
    ...core,
    recorder,
    notify,
    clipsInUse: () => clipSegmentsInUse(playback),
  });
  const backup = createBackup({ ...core, notify });
  const ptz = createPtz(core);
  const live = createLive({ ...core, go2rtc });
  const analytics = createAnalytics({ ...core, go2rtc, ptz, recorder }, options.analytics);
  // Talk-back pauses analytics on its camera before freeing the sub stream (design-3 s13).
  const talkbackDeps = { ...core, go2rtc, live, analytics };
  const talkback = createTalkback(talkbackDeps);
  const stats = createStats({ ...core, notify }, options.stats);
  const vlm = createVlm({ ...core, notify, analytics }, options.vlm);
  const digest = createDigest({ ...core, notify, stats, vlm });
  const system = createSystem({
    ...core,
    go2rtc,
    recorder,
    health,
    ptz,
    talkback,
    notify,
    backup,
  });
  return {
    notify,
    auth,
    system,
    go2rtc,
    recorder,
    health,
    retention,
    backup,
    playback,
    ptz,
    live,
    talkback,
    analytics,
    stats,
    vlm,
    digest,
  };
}

/** Start every area in START_ORDER. A failing area is logged and the rest still start. */
export async function startAreas(services: Services): Promise<void> {
  for (const name of START_ORDER) {
    const area = services[name];
    try {
      await area.start();
    } catch (err) {
      services.log.error({ err, area: name }, "area failed to start");
    }
  }
}

/** Stop every area in STOP_ORDER, each within `timeoutMs`; errors are logged, never thrown. */
export async function stopAreas(services: Services, timeoutMs = 10_000): Promise<void> {
  for (const name of STOP_ORDER) {
    const area = services[name];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        area.stop(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`stop timed out after ${timeoutMs} ms`)),
            timeoutMs,
          );
        }),
      ]);
    } catch (err) {
      services.log.error({ err, area: name }, "area failed to stop");
    } finally {
      clearTimeout(timer);
    }
  }
}

export function areaStatuses(services: Services): ComponentStatus[] {
  return START_ORDER.map((name) => services[name].status());
}

/**
 * Lifecycle placeholder for an area that is not implemented yet: start/stop only flip the state.
 * Area tasks replace it with their real service.
 */
export function stubComponent(name: string): Component {
  let state: ComponentState = "stopped";
  return {
    name,
    async start() {
      state = "running";
    },
    async stop() {
      state = "stopped";
    },
    status: () => ({ name, state, detail: state === "running" ? "not implemented yet" : null }),
  };
}

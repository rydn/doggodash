// Analytics area (phase 2, design-4 s14). Runs dd-daemon under the ProcessSupervisor (pidfile,
// backoff 2 s -> 60 s, watchdog GET /v1/health with the per-start bearer token every 10 s), keeps
// its config file and runtime config in step with settings, zones, detection settings, camera
// enablement, PTZ poses and talk-back pauses, stores what it reports (ingest.ts) and records where
// analysis ran (coverage.ts). A missing binary or model leaves the area degraded (checked again
// on every tick); start() never throws for runtime trouble (go2rtc pattern).
import { randomBytes, randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants as fsConstants, mkdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { barkEpisodes, cameraPoseLog, detectionSettings, zones as zonesTable } from "@doggodash/db";
import {
  type AnalyticsState,
  type AnalyticsStatus,
  type AudioCameraHealth,
  type DetectionOverrides,
  detectionOverridesSchema,
  type EmbedStatus,
  type ProcessStatus,
} from "@doggodash/shared";
import {
  type AudioHealth,
  type AudioModelInfo,
  type AudioState,
  type CameraPose,
  type CameraState,
  type ConfigUpdate,
  type DaemonEnvelope,
  type EmbedHealth,
  type EmbedModelInfo,
  type EpStatus,
  type Health,
  type Hello,
  type ModelInfo,
  PROTOCOL_VERSION,
} from "@doggodash/shared/daemon";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { AudioCoverageTracker, audioCoverageStateOf } from "../audio/coverage.js";
import { closeStaleEpisodes, UNKNOWN_TAGGER } from "../audio/ingest.js";
import {
  type BehaviourOptions,
  type BehaviourService,
  createBehaviour,
} from "../behaviour/index.js";
import { enabledCameras, type Go2rtcService } from "../go2rtc/index.js";
import { createIdentity, type IdentityOptions, type IdentityService } from "../identity/index.js";
import { modelKey } from "../identity/settings.js";
import type { PtzService } from "../ptz/index.js";
import type { RecorderService } from "../recorder/index.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentStatus, Core } from "../services.js";
import { pidFilePath } from "../supervisor/pidfiles.js";
import { type BackoffOptions, ProcessSupervisor, type SpawnFn } from "../supervisor/supervisor.js";
import { DaemonClient, type DaemonClientOptions, type FrameResult } from "./client.js";
import {
  COVERAGE_EXTEND_MS,
  CoverageTracker,
  coverageStateOf,
  DAEMON_DOWN_AFTER_MS,
} from "./coverage.js";
import {
  AUDIO_GATE_HOLD_MS,
  AUDIO_INPUT_QUERY,
  type AudioEpisodeParams,
  AudioStreamGate,
  buildDaemonConfigFile,
  buildRuntimeConfig,
  DAEMON_CONFIG_FILE,
  DAEMON_TOKEN_ENV,
  MAIN_GATE_HOLD_MS,
  MAIN_INPUT_QUERY,
  MainStreamGate,
  runtimeConfigKey,
  SUB_INPUT_QUERY,
  serializeDaemonConfigFile,
  writeDaemonConfigFile,
} from "./daemon-config.js";
import { createIngest, type IngestOutcome } from "./ingest.js";

export { CoverageTracker, coverageStateOf } from "./coverage.js";
export {
  AUDIO_EPISODE_DEFAULTS,
  AUDIO_GATE_HOLD_MS,
  type AudioEpisodeParams,
  DAEMON_CONFIG_FILE,
  DAEMON_TOKEN_ENV,
  type DaemonConfigFile,
  MAIN_GATE_HOLD_MS,
} from "./daemon-config.js";

/** pauseForTalk waits at most this long for the daemon's `paused` (design-3 s13). */
export const PAUSE_FOR_TALK_MAX_MS = 2000;
/** Housekeeping: coverage, daemon_down, pose reconciliation, the missing-file re-check. */
export const ANALYTICS_TICK_MS = 10_000;
/** Open tracks the daemon cannot own are closed at least this often while connected. */
export const CLOSE_OUT_INTERVAL_MS = 60_000;
/** The runtime config is rebuilt this often even without a change notification. */
const CONFIG_RECHECK_MS = 60_000;
/** dd-daemon restarts (design-1 s1). */
export const DAEMON_BACKOFF: Partial<BackoffOptions> = { initialMs: 2000, maxMs: 60_000 };
/** SIGTERM, then SIGKILL after this long (the daemon flushes its spool within 5 s). */
export const DAEMON_STOP_TIMEOUT_MS = 8000;

export interface AnalyticsDeps extends Core {
  go2rtc: Pick<Go2rtcService, "rtspUrl">;
  ptz: Pick<PtzService, "isMoving" | "onPoseChange">;
  /** Gates the daemon's main stream reader (MainStreamGate). */
  recorder: Pick<RecorderService, "state">;
}

/** Test seams; production uses the defaults. */
export interface AnalyticsOptions {
  spawn?: SpawnFn;
  fetch?: typeof fetch;
  /** pauseForTalk cap (default PAUSE_FOR_TALK_MAX_MS). */
  pauseMaxMs?: number;
  tickMs?: number;
  /** WebSocket down this long: daemon_down coverage (default DAEMON_DOWN_AFTER_MS). */
  daemonDownAfterMs?: number;
  /** Open coverage rows are extended this often (default COVERAGE_EXTEND_MS). */
  coverageExtendMs?: number;
  /** Recording on main this long opens the main stream gate (default MAIN_GATE_HOLD_MS). */
  mainGateHoldMs?: number;
  /** Recording a stream this long opens its audio (default AUDIO_GATE_HOLD_MS). */
  audioGateHoldMs?: number;
  /** How episodes open and close (default AUDIO_EPISODE_DEFAULTS). */
  audioEpisode?: AudioEpisodeParams;
  watchdogIntervalMs?: number;
  backoff?: Partial<BackoffOptions>;
  client?: Pick<
    DaemonClientOptions,
    "backoff" | "pingIntervalMs" | "pongTimeoutMs" | "ackIntervalMs"
  >;
  /** Identity service seams (gallery debounce, background chunking). */
  identity?: IdentityOptions;
  /** Behaviour service seams (scoring tick, prune interval). */
  behaviour?: BehaviourOptions;
}

/**
 * The analytics area. status() is the ComponentStatus for /api/system/status; analyticsStatus()
 * is GET /api/analytics/status.
 */
export interface AnalyticsService extends Component {
  /** GET /api/analytics/status (analyticsStatusSchema). */
  analyticsStatus(): AnalyticsStatus;
  /**
   * Talk-back needs the camera's sub stream free (design-3 s13): pause analytics on the camera
   * and wait until the daemon replied `paused` (its tracks there ended with reason "paused" and
   * its ffmpeg on <camera>_sub exited), at most PAUSE_FOR_TALK_MAX_MS. Resolves at once when
   * the daemon is not connected; the pause is also kept in the config file, so a daemon
   * (re)started during the talk leaves the stream alone. Never rejects. Call resume() when the
   * talk session ends, on every path.
   */
  pauseForTalk(cameraId: string): Promise<void>;
  /** End the talk-back pause of the camera (idempotent). */
  resume(cameraId: string): void;
  isPaused(cameraId: string): boolean;
  /** The daemon's last health message while connected, else null. */
  daemonHealth(): Health | null;
  /**
   * Re-read settings, zones and detection settings and push them to the daemon if they changed.
   * Call after creating, changing or deleting zones and after detection changes (settings
   * changes are picked up on their own).
   */
  reloadConfig(): void;
  /** Supervisor status of the dd-daemon child; null until it was launched. */
  processStatus(): ProcessStatus | null;
  /**
   * Dog identity (phase 4): fed by the ingest (embeddings, ended tracks) and the hello's
   * embedder; started and stopped with the area (also while the daemon is disabled, so labels
   * and corrections keep working).
   */
  readonly identity: IdentityService;
  /**
   * Behaviour (phase 6): scoring through the daemon's head, segments, labels' export, prune.
   * Started and stopped with the area like identity.
   */
  readonly behaviour: BehaviourService;
}

interface CameraDaemonState {
  state: CameraState;
  reason: string | null;
  sinceMs: number;
}

interface CameraAudioState {
  state: AudioState;
  reason: string | null;
}

/** The status API's view of a camera's audio health. */
function audioStatusOf(health: AudioHealth, openEpisodeId: number | null): AudioCameraHealth {
  return {
    state: health.state,
    levelDbfs: health.levelDbfsP50,
    floorDbfs: health.floorDbfs,
    gateOpenRatio:
      health.windows > 0
        ? Math.min(1, Math.max(0, (health.windows - health.windowsGated) / health.windows))
        : null,
    inferMsP95: health.inferMsP95,
    chunksDropped: health.chunksDropped,
    restarts: health.restarts,
    openEpisodeId,
  };
}

/** Nearest-rank percentile of `values` (null when empty). */
function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] ?? null;
}

/**
 * The status API's view of the embedder: the hello's model and the latest health. Null when
 * neither says anything (no embedder block, or a daemon from before phase 4).
 */
export function embedStatusOf(
  info: EmbedModelInfo | null,
  health: EmbedHealth | null,
  poseInfo: ModelInfo | null = null,
): EmbedStatus | null {
  if (info === null && health === null) return null;
  return {
    state: health?.state ?? "ready",
    reason: health?.reason ?? null,
    model: info ? modelKey(info) : null,
    ep: health?.ep ?? null,
    postureHead: info?.postureHead != null,
    inferP50Ms: percentile(health?.inferMs ?? [], 50),
    inferP95Ms: percentile(health?.inferMs ?? [], 95),
    queued: health?.queued ?? 0,
    embedded: health?.embedded ?? 0,
    dropped: health?.dropped ?? 0,
    cropWriteErrors: health?.cropWriteErrors ?? 0,
    pose: poseStatusOf(poseInfo, health),
    behaviourQueued: health?.behaviourQueued ?? 0,
    behaviourDropped: health?.behaviourDropped ?? 0,
  };
}

/** The pose model's status (phase 6): null when neither the hello nor the health has one. */
export function poseStatusOf(
  info: ModelInfo | null,
  health: EmbedHealth | null,
): NonNullable<EmbedStatus["pose"]> | null {
  const pose = health?.pose ?? null;
  if (info === null && pose === null) return null;
  return {
    state: pose?.state ?? "ready",
    reason: pose?.reason ?? null,
    model: info ? modelKey(info) : null,
    ep: pose?.ep ?? null,
    inferP50Ms: percentile(pose?.inferMs ?? [], 50),
    inferP95Ms: percentile(pose?.inferMs ?? [], 95),
    errors: pose?.errors ?? 0,
  };
}

interface PauseWaiter {
  cameraId: string;
  done: () => void;
}

/** True when `binary` (a path, or a bare name looked up in PATH) is an executable file. */
function isExecutable(binary: string): boolean {
  const candidates = binary.includes("/")
    ? [binary]
    : (process.env["PATH"] ?? "")
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, binary));
  return candidates.some((file) => {
    try {
      accessSync(file, fsConstants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function createAnalytics(
  deps: AnalyticsDeps,
  options: AnalyticsOptions = {},
): AnalyticsService {
  const log = deps.log.child({ area: "analytics" });
  const cfg = deps.config.analytics;
  const doFetch = options.fetch ?? fetch;
  const pauseMaxMs = options.pauseMaxMs ?? PAUSE_FOR_TALK_MAX_MS;
  const daemonDownAfterMs = options.daemonDownAfterMs ?? DAEMON_DOWN_AFTER_MS;
  const coverageExtendMs = options.coverageExtendMs ?? COVERAGE_EXTEND_MS;
  const configFile = join(deps.paths.runDir, DAEMON_CONFIG_FILE);
  const cameraIds = deps.cameras.cameras.map((cam) => cam.id);
  const known = new Set(cameraIds);
  // One bearer token per server start, handed to the daemon only through its env (design-1 s1).
  const token = randomBytes(32).toString("base64url");
  const authorization = `Bearer ${token}`;

  const coverage = new CoverageTracker(deps.db, log);
  const audioCoverage = new AudioCoverageTracker(deps.db, log);
  const attributionWindowMs = () => deps.settings.get().analytics.audio.attributionWindowS * 1000;
  const identity = createIdentity(
    {
      db: deps.db,
      log,
      clock: deps.clock,
      events: deps.events,
      settings: deps.settings,
      paths: deps.paths,
    },
    options.identity,
  );
  const behaviour = createBehaviour(
    {
      db: deps.db,
      log,
      clock: deps.clock,
      events: deps.events,
      scheduler: deps.scheduler,
      settings: deps.settings,
      paths: deps.paths,
    },
    options.behaviour,
  );
  const ingest = createIngest({
    db: deps.db,
    log,
    clock: deps.clock,
    identity,
    audio: () => ({
      attributionWindowMs: attributionWindowMs(),
      tagger: hello?.audioModel?.name ?? UNKNOWN_TAGGER,
    }),
  });

  let started = false;
  let launched = false;
  let client: DaemonClient | null = null;
  let tickTask: ScheduledTask | null = null;
  const unsubscribe: (() => void)[] = [];

  let state: AnalyticsState = "starting";
  let detail: string | null = null;
  let sinceMs = deps.clock.now();
  /** The daemon reported no usable model (ep none): state error while connected. */
  let epError = false;

  let hello: Hello | null = null;
  let model: ModelInfo | null = null;
  /** The audio tagger of the last hello (null: audio off or not loaded). */
  let audioModel: AudioModelInfo | null = null;
  const audioStates = new Map<string, CameraAudioState>();
  let connectedSinceMs: number | null = null;
  let disconnectedSinceMs: number | null = null;
  let spawnedAtMs: number | null = null;
  let lastHealth: Health | null = null;
  let lastHealthMs: number | null = null;
  let lastExtendMs = 0;
  let lastCloseOutMs = 0;
  let lastConfigCheckMs = 0;
  const cameraStates = new Map<string, CameraDaemonState>();

  let rev = 0;
  let contentKey: string | null = null;
  let fileText: string | null = null;
  /** The runtime config last built (and written). */
  let runtime: ConfigUpdate | null = null;
  const warned = new Set<string>();
  const poses = new Map<string, CameraPose>();
  const paused = new Set<string>();
  const waiters = new Map<string, PauseWaiter>();
  const mainGate = new MainStreamGate(options.mainGateHoldMs ?? MAIN_GATE_HOLD_MS);
  const audioGate = new AudioStreamGate(options.audioGateHoldMs ?? AUDIO_GATE_HOLD_MS);

  // ---- state ----------------------------------------------------------------------------------

  function setState(next: AnalyticsState, nextDetail: string | null): void {
    if (next === state && nextDetail === detail) return;
    if (next !== state) sinceMs = deps.clock.now();
    state = next;
    detail = nextDetail;
    log.info({ state, detail }, "analytics state");
    deps.events.emit({ type: "analytics.status", state, detail });
  }

  function evaluateEp(ep: EpStatus): void {
    if (ep.active === "none") {
      epError = true;
      setState("error", ep.error ? `dd-daemon: ${ep.error}` : "dd-daemon has no usable model");
    } else if (epError || state !== "running") {
      epError = false;
      setState("running", null);
    }
  }

  // ---- runtime config and the config file -----------------------------------------------------

  function parseOverrides(cameraId: string, json: string | null): DetectionOverrides | null {
    if (json === null) return null;
    try {
      const parsed = detectionOverridesSchema.safeParse(JSON.parse(json));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    warnOnce(`camera ${cameraId}: invalid detection overrides ignored`);
    return null;
  }

  function warnOnce(message: string): void {
    if (warned.has(message)) return;
    warned.add(message);
    log.warn(message);
  }

  /** The camera's latest settled preset from the pose log (startup or move_end), else null. */
  function settledPreset(cameraId: string): number | null {
    const row = deps.db.db
      .select({ event: cameraPoseLog.event, presetId: cameraPoseLog.presetId })
      .from(cameraPoseLog)
      .where(eq(cameraPoseLog.cameraId, cameraId))
      .orderBy(desc(cameraPoseLog.tsMs), desc(cameraPoseLog.id))
      .limit(1)
      .get();
    return row && (row.event === "startup" || row.event === "move_end") ? row.presetId : null;
  }

  function poseOf(cameraId: string): CameraPose {
    return poses.get(cameraId) ?? { moving: false, presetId: null, poseEpoch: 0 };
  }

  /** The camera's main stream URL while its gate is open, else null (updates the gate). */
  function mainInputUrl(cameraId: string, nowMs: number): string | null {
    return mainGate.update(cameraId, deps.recorder.state(cameraId), nowMs)
      ? `${deps.go2rtc.rtspUrl(cameraId, "main")}${MAIN_INPUT_QUERY}`
      : null;
  }

  /**
   * The camera's audio URL (`?audio` on the stream the recorder has steadily held for the
   * hold time, design-5), else null (updates the gate). Never the sub stream while only the
   * daemon's video reader holds it; a degrade or restart clears it at once.
   */
  function audioInputUrl(cameraId: string, nowMs: number): string | null {
    const stream = audioGate.update(cameraId, deps.recorder.state(cameraId), nowMs);
    return stream === null ? null : `${deps.go2rtc.rtspUrl(cameraId, stream)}${AUDIO_INPUT_QUERY}`;
  }

  /** Feed both stream gates the camera's recorder state now. */
  function updateGates(cameraId: string, nowMs: number): void {
    const recorder = deps.recorder.state(cameraId);
    mainGate.update(cameraId, recorder, nowMs);
    audioGate.update(cameraId, recorder, nowMs);
  }

  /** True when a camera's main stream or audio gate changed since the last runtime config. */
  function gatesChanged(nowMs: number): boolean {
    let changed = false;
    for (const cameraId of cameraIds) {
      const sent = runtime?.cameras.find((cam) => cam.cameraId === cameraId);
      if (mainInputUrl(cameraId, nowMs) !== (sent?.mainInputUrl ?? null)) changed = true;
      if (audioInputUrl(cameraId, nowMs) !== (sent?.audioInputUrl ?? null)) changed = true;
    }
    return changed;
  }

  /** Listening is on for the camera in the runtime config last sent. */
  function audioOn(cameraId: string): boolean {
    const cam = runtime?.cameras.find((c) => c.cameraId === cameraId);
    if (!cam || !runtime) return false;
    return cam.enabled && (cam.detection ?? runtime.settings).audio.enabled;
  }

  function buildRuntime(): ConfigUpdate {
    const now = deps.clock.now();
    const enabled = new Set(enabledCameras(deps).map((cam) => cam.id));
    const detection = new Map(
      deps.db.db
        .select()
        .from(detectionSettings)
        .all()
        .map((row) => [row.cameraId, row]),
    );
    const zoneRows = deps.db.db
      .select()
      .from(zonesTable)
      .where(and(eq(zonesTable.enabled, true), isNull(zonesTable.deletedMs)))
      .all();
    const { config, warnings } = buildRuntimeConfig({
      rev,
      settings: deps.settings.get().analytics,
      idleFps: cfg.idle_fps,
      activeFps: cfg.active_fps,
      tileFps: cfg.tile_fps,
      cropFps: cfg.crop_fps,
      cameras: cameraIds.map((cameraId) => {
        const row = detection.get(cameraId);
        return {
          cameraId,
          inputUrl: `${deps.go2rtc.rtspUrl(cameraId, "sub")}${SUB_INPUT_QUERY}`,
          mainInputUrl: mainInputUrl(cameraId, now),
          audioInputUrl: audioInputUrl(cameraId, now),
          cameraEnabled: enabled.has(cameraId),
          detectionEnabled: row?.enabled ?? true,
          overrides: row ? parseOverrides(cameraId, row.overrides) : null,
          paused: paused.has(cameraId),
          pose: poseOf(cameraId),
        };
      }),
      zones: zoneRows,
      ...(options.audioEpisode ? { audioEpisode: options.audioEpisode } : {}),
    });
    for (const warning of warnings) warnOnce(warning);
    return config;
  }

  /**
   * Rebuild the runtime config; send it when settings, zones or cameras changed (`always`: in
   * any case, e.g. after a hello), and rewrite the config file when anything in it changed
   * (poses and pauses too: they have their own messages but must survive a daemon restart).
   */
  function applyConfig(send: "changed" | "always" = "changed"): void {
    if (!launched) return;
    lastConfigCheckMs = deps.clock.now();
    let next: ConfigUpdate;
    try {
      next = buildRuntime();
    } catch (err) {
      log.error({ err }, "could not build the dd-daemon config");
      return;
    }
    const key = runtimeConfigKey(next, false);
    const changed = key !== contentKey;
    if (changed) {
      rev++;
      contentKey = key;
    }
    next.rev = rev;
    runtime = next;
    const text = serializeDaemonConfigFile(buildDaemonConfigFile(deps.config, deps.paths, next));
    if (text !== fileText) {
      try {
        writeDaemonConfigFile(configFile, text);
        fileText = text;
      } catch (err) {
        log.error({ err }, "could not write the dd-daemon config file");
      }
    }
    if (changed || send === "always") client?.send({ type: "config", ...next });
  }

  function safely(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      log.error({ err }, what);
    }
  }

  // ---- poses ------------------------------------------------------------------------------------

  function setPose(cameraId: string, moving: boolean, presetId: number | null): void {
    const pose: CameraPose = {
      moving,
      presetId: moving ? null : presetId,
      poseEpoch: poseOf(cameraId).poseEpoch + 1,
    };
    poses.set(cameraId, pose);
    client?.send({ type: "pose", cameraId, ...pose });
    applyConfig();
  }

  function initPoses(): void {
    for (const cameraId of cameraIds) {
      if (poses.has(cameraId)) continue;
      const moving = deps.ptz.isMoving(cameraId);
      poses.set(cameraId, {
        moving,
        presetId: moving ? null : settledPreset(cameraId),
        poseEpoch: 0,
      });
    }
  }

  /** PTZ logs its startup pose without a pose change: pick up settled poses from the pose log. */
  function reconcilePoses(): void {
    for (const cameraId of cameraIds) {
      if (deps.ptz.isMoving(cameraId)) continue;
      const current = poseOf(cameraId);
      const presetId = settledPreset(cameraId);
      if (current.moving || current.presetId !== presetId) setPose(cameraId, false, presetId);
    }
  }

  // ---- daemon messages --------------------------------------------------------------------------

  function applyCameraState(
    cameraId: string,
    cameraState: CameraState,
    reason: string | null,
    atMs: number,
    nowMs: number,
  ): void {
    if (!known.has(cameraId)) return;
    cameraStates.set(cameraId, { state: cameraState, reason, sinceMs: atMs });
    coverage.set(cameraId, coverageStateOf(cameraState), atMs, nowMs);
  }

  function applyAudioState(
    cameraId: string,
    audioState: AudioState,
    reason: string | null,
    atMs: number,
    nowMs: number,
  ): void {
    if (!known.has(cameraId)) return;
    audioStates.set(cameraId, { state: audioState, reason });
    // Health carries no reason: an off camera is disabled unless it should be listening.
    const offReason = () => (audioOn(cameraId) ? "no_stream" : "disabled");
    audioCoverage.set(cameraId, audioCoverageStateOf(audioState, reason, offReason), atMs, nowMs);
  }

  /**
   * Close open tracks the connected boot cannot own (design-3 s12). Runs on live messages only,
   * which the daemon sends after its replay, so a replayed real end comes first.
   */
  function closeOut(nowMs: number): void {
    const bootId = hello?.bootId;
    if (!bootId) return;
    lastCloseOutMs = nowMs;
    safely("could not close tracks of a previous daemon run", () => {
      for (const event of ingest.closeStaleTracks(bootId, spawnedAtMs ?? 0)) {
        deps.events.emit(event);
      }
    });
    safely("could not close bark episodes of a previous daemon run", () => {
      // An old boot listened at most until this boot was spawned (or connected).
      const boundMs = spawnedAtMs ?? connectedSinceMs ?? nowMs;
      const events = closeStaleEpisodes(
        deps.db,
        bootId,
        spawnedAtMs ?? 0,
        boundMs,
        attributionWindowMs(),
      );
      if (events.length > 0) log.info({ events: events.length }, "closed stale bark episodes");
      for (const event of events) deps.events.emit(event);
    });
  }

  function onHealth(health: Health, nowMs: number): void {
    lastHealth = health;
    lastHealthMs = nowMs;
    for (const cam of health.cameras) {
      if (cameraStates.get(cam.cameraId)?.state !== cam.state) {
        applyCameraState(cam.cameraId, cam.state, null, nowMs, nowMs);
      }
      if (cam.audio && audioStates.get(cam.cameraId)?.state !== cam.audio.state) {
        applyAudioState(cam.cameraId, cam.audio.state, null, nowMs, nowMs);
      }
    }
    evaluateEp(health.ep);
    closeOut(nowMs);
  }

  function onReady(daemonHello: Hello, envelope: DaemonEnvelope): void {
    const now = deps.clock.now();
    hello = daemonHello;
    model = daemonHello.model;
    audioModel = daemonHello.audioModel;
    // The gallery is keyed by the embedder's model: a new model file starts a new gallery.
    safely("could not set the identity model", () =>
      identity.setModel(daemonHello.embedModel ?? null),
    );
    safely("could not set the pose model", () =>
      identity.setPoseModel(daemonHello.poseModel ?? null),
    );
    safely("could not set the behaviour head", () => {
      behaviour.setDaemon({
        head: daemonHello.behaviourHead ?? null,
        embedder: daemonHello.embedModel != null,
      });
      behaviour.setSender((message) => client?.send(message) ?? false);
    });
    connectedSinceMs = now;
    disconnectedSinceMs = null;
    lastHealth = null;
    lastExtendMs = now;
    // The replay comes first: close-out waits for a live message (or the interval).
    lastCloseOutMs = now;
    log.info(
      {
        bootId: daemonHello.bootId,
        daemonVersion: daemonHello.daemonVersion,
        ep: daemonHello.ep.active,
      },
      "dd-daemon connected",
    );
    const reported = new Set<string>();
    for (const cam of daemonHello.cameras) {
      reported.add(cam.cameraId);
      applyCameraState(cam.cameraId, cam.state, null, envelope.tsMs, now);
    }
    for (const cameraId of cameraIds) {
      if (!reported.has(cameraId)) {
        cameraStates.delete(cameraId);
        coverage.set(cameraId, null, now, now);
      }
      // The hello carries no audio states: unknown until the boot's audio.state messages (it
      // sends one per change, also on start) or its health say more.
      audioStates.delete(cameraId);
      audioCoverage.set(cameraId, null, now, now);
    }
    evaluateEp(daemonHello.ep);
    applyConfig("always");
  }

  function onEnvelopes(envelopes: DaemonEnvelope[]): FrameResult {
    const bootId = hello?.bootId;
    if (!bootId) return { ok: true, upToSeq: null };
    let outcome: IngestOutcome;
    try {
      outcome = ingest.ingest(envelopes, bootId);
    } catch (err) {
      log.error({ err }, "could not store dd-daemon messages; reconnecting so they are replayed");
      return { ok: false, upToSeq: null };
    }
    const now = deps.clock.now();
    for (const change of outcome.cameraStates) {
      applyCameraState(change.cameraId, change.state, change.reason, change.sinceMs, now);
    }
    for (const change of outcome.audioStates) {
      applyAudioState(change.cameraId, change.state, change.reason, change.atMs, now);
    }
    for (const event of outcome.events) deps.events.emit(event);
    // Post-commit identity work (tracks whose in-frame recompute must be retried).
    safely("identity work after the frame failed", () => identity.afterCommit(outcome));
    for (const { body } of envelopes) {
      if (body.type === "health") {
        onHealth(body, now);
      } else if (body.type === "paused") {
        waiters.get(body.requestId)?.done();
        closeOut(now);
      } else if (body.type === "behaviour.result") {
        // Live, never spooled: the ingest skips it.
        const { type: _type, ...result } = body;
        behaviour.onResult(result);
      }
    }
    return { ok: true, upToSeq: outcome.upToSeq };
  }

  function resolveWaiters(cameraId?: string): void {
    for (const waiter of [...waiters.values()]) {
      if (cameraId === undefined || waiter.cameraId === cameraId) waiter.done();
    }
  }

  function onDisconnect(info: { wasReady: boolean }): void {
    behaviour.setSender(null);
    hello = null;
    connectedSinceMs = null;
    lastHealth = null;
    resolveWaiters();
    if (!started) return;
    if (info.wasReady) {
      const now = deps.clock.now();
      disconnectedSinceMs = now;
      coverage.extend(now);
      audioCoverage.extend(now);
      lastExtendMs = now;
    }
    if (state === "running" || epError) {
      epError = false;
      setState("disconnected", "dd-daemon connection lost");
    }
  }

  function onMismatch(daemonHello: Hello): void {
    setState(
      "error",
      `daemon protocol mismatch (daemon ${daemonHello.protocolVersion}, server ${PROTOCOL_VERSION})`,
    );
  }

  // ---- supervision ------------------------------------------------------------------------------

  async function probe(): Promise<boolean> {
    try {
      const res = await doFetch(`http://127.0.0.1:${cfg.port}/v1/health`, {
        headers: { authorization },
        signal: AbortSignal.timeout(3000),
      });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  const supervisor = new ProcessSupervisor({
    spec: {
      name: "dd-daemon",
      command: cfg.binary,
      args: ["--config", configFile],
      env: { [DAEMON_TOKEN_ENV]: token },
    },
    log,
    redact: (text) => deps.secrets.redact(text),
    pidFile: pidFilePath(deps.paths.runDir, "dd-daemon"),
    watchdog: { intervalMs: options.watchdogIntervalMs ?? 10_000, failures: 3, probe },
    backoff: { ...DAEMON_BACKOFF, ...options.backoff },
    stopTimeoutMs: DAEMON_STOP_TIMEOUT_MS,
    ...(options.spawn ? { spawn: options.spawn } : {}),
  });
  supervisor.on("state", (next) => {
    if (!started || !launched) return;
    if (next === "running") {
      spawnedAtMs = deps.clock.now();
      if (state !== "running") setState("starting", null);
      client?.reconnectNow();
    } else if (next === "backoff") {
      const why = supervisor.lastError;
      setState("disconnected", why ? `dd-daemon ${why}; restarting` : "dd-daemon restarting");
    } else if (next === "failed") {
      setState("error", supervisor.lastError ?? "dd-daemon could not be started");
    }
  });

  function missingFiles(): string[] {
    const missing: string[] = [];
    if (!isExecutable(cfg.binary)) missing.push("dd-daemon binary (analytics.binary)");
    if (!isFile(cfg.model)) missing.push("model file (analytics.model)");
    return missing;
  }

  /** Launch the daemon once its binary and model exist; until then the area is degraded. */
  function launchIfReady(): void {
    const missing = missingFiles();
    if (missing.length > 0) {
      const why = `${missing.join(" and ")} not found`;
      if (detail !== why) log.warn({ binary: cfg.binary, model: cfg.model }, why);
      setState("degraded", why);
      return;
    }
    try {
      for (const dir of [
        deps.paths.analyticsDir,
        deps.paths.analyticsSpoolDir,
        deps.paths.coremlCacheDir,
      ]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      if (cfg.embedder !== "off") {
        // Crops are pictures of the garden: private to the server user, also when the dir
        // already existed (the daemon creates the per-camera and per-day dirs 0700 itself).
        mkdirSync(deps.paths.cropsDir, { recursive: true, mode: 0o700 });
        chmodSync(deps.paths.cropsDir, 0o700);
      }
    } catch (err) {
      log.error({ err }, "could not create the analytics data directories");
      setState("error", "could not create the analytics data directories");
      return;
    }
    deps.secrets.add(token);
    launched = true;
    initPoses();
    applyConfig();
    disconnectedSinceMs = deps.clock.now();
    client = new DaemonClient({
      url: `ws://127.0.0.1:${cfg.port}/v1/ws`,
      token,
      log,
      handlers: { onReady, onEnvelopes, onDisconnect, onMismatch },
      ...options.client,
    });
    setState("starting", null);
    supervisor.start();
    client.start();
  }

  function tick(): void {
    if (!started) return;
    const now = deps.clock.now();
    // Checked on every tick (also before the launch, so the holds are already running): a gate
    // opens here; a recorder.state event closes it at once.
    const gateChanged = gatesChanged(now);
    if (!launched) {
      launchIfReady();
      return;
    }
    if (client?.ready) {
      if (now - lastExtendMs >= coverageExtendMs) {
        coverage.extend(now);
        audioCoverage.extend(now);
        lastExtendMs = now;
      }
      if (now - lastCloseOutMs >= CLOSE_OUT_INTERVAL_MS) closeOut(now);
    } else {
      const downSince = disconnectedSinceMs;
      if (downSince !== null && now - downSince >= daemonDownAfterMs) {
        for (const cam of runtime?.cameras ?? []) {
          coverage.set(cam.cameraId, cam.enabled ? "daemon_down" : "disabled", downSince, now);
          audioCoverage.set(
            cam.cameraId,
            audioOn(cam.cameraId) ? "daemon_down" : "disabled",
            downSince,
            now,
          );
        }
        if (now - lastExtendMs >= coverageExtendMs) {
          coverage.extend(now);
          audioCoverage.extend(now);
          lastExtendMs = now;
        }
        if (state === "starting") setState("disconnected", "dd-daemon is not reachable");
      }
    }
    reconcilePoses();
    if (gateChanged || now - lastConfigCheckMs >= CONFIG_RECHECK_MS) applyConfig();
  }

  // ---- status -----------------------------------------------------------------------------------

  function detectionEnabled(): Map<string, boolean> {
    return new Map(
      deps.db.db
        .select({ cameraId: detectionSettings.cameraId, enabled: detectionSettings.enabled })
        .from(detectionSettings)
        .all()
        .map((row) => [row.cameraId, row.enabled]),
    );
  }

  function analyticsStatus(): AnalyticsStatus {
    const now = deps.clock.now();
    const ready = client?.ready === true && hello !== null;
    // The host's local midnight, like the web app's day filters.
    const dayStart = new Date(now).setHours(0, 0, 0, 0);
    const switches = detectionEnabled();
    const openEpisodes = openEpisodeIds(
      ready ? (lastHealth?.cameras.flatMap((c) => c.audio?.openEpisode ?? []) ?? []) : [],
    );
    return {
      state: started ? state : "disabled",
      detail: started ? detail : "not started",
      sinceMs,
      daemon:
        ready && hello && connectedSinceMs !== null
          ? {
              version: hello.daemonVersion,
              bootId: hello.bootId,
              protocolVersion: hello.protocolVersion,
              connectedSinceMs,
            }
          : null,
      ep: ready ? (lastHealth?.ep ?? hello?.ep ?? null) : null,
      model: model
        ? { name: model.name, sha256: model.sha256, inputSize: Math.max(1, model.input.width) }
        : null,
      rssBytes: ready ? (lastHealth?.rssBytes ?? null) : null,
      spool: ready ? (lastHealth?.spool ?? null) : null,
      lastHealthMs,
      cameras: cameraIds.map((cameraId) => {
        const daemonState = ready ? cameraStates.get(cameraId) : undefined;
        const health = ready ? lastHealth?.cameras.find((c) => c.cameraId === cameraId) : undefined;
        return {
          cameraId,
          enabled: switches.get(cameraId) ?? true,
          state: daemonState?.state ?? null,
          reason: daemonState?.reason ?? null,
          sinceMs: daemonState?.sinceMs ?? null,
          health: health
            ? {
                fpsIn: health.fpsIn,
                fpsInferred: health.fpsInferred,
                framesDropped: health.framesDropped,
                decodeRestarts: health.decodeRestarts,
                inferMsP50: health.inferMsP50,
                inferMsP95: health.inferMsP95,
                lastFrameMs: health.lastFrameMs,
                main: health.main,
              }
            : null,
          coverageToday: coverage.fraction(cameraId, dayStart, now, ready ? now : undefined),
          audio: health?.audio
            ? audioStatusOf(
                health.audio,
                health.audio.openEpisode === null
                  ? null
                  : (openEpisodes.get(health.audio.openEpisode) ?? null),
              )
            : null,
        };
      }),
      audioModel: audioModel
        ? {
            name: audioModel.name,
            sha256: audioModel.sha256,
            headVersion:
              audioModel.headVersion !== null && audioModel.headVersion >= 1
                ? audioModel.headVersion
                : null,
            ep: audioModel.ep,
          }
        : null,
      embed: ready
        ? embedStatusOf(
            hello?.embedModel ?? null,
            lastHealth?.embed ?? null,
            hello?.poseModel ?? null,
          )
        : null,
    };
  }

  /** Database ids of the daemon's open episodes (by uuid; not stored yet: left out). */
  function openEpisodeIds(uuids: string[]): Map<string, number> {
    if (uuids.length === 0) return new Map();
    return new Map(
      deps.db.db
        .select({ uuid: barkEpisodes.uuid, id: barkEpisodes.id })
        .from(barkEpisodes)
        .where(inArray(barkEpisodes.uuid, uuids))
        .all()
        .map((row) => [row.uuid, row.id]),
    );
  }

  function status(): ComponentStatus {
    const name = "analytics";
    if (!started) return { name, state: "stopped", detail: null };
    switch (state) {
      case "disabled":
        return { name, state: "stopped", detail: "disabled (analytics.enabled is false)" };
      case "starting":
        return { name, state: "starting", detail };
      case "running":
        return { name, state: "running", detail };
      case "disconnected":
        return { name, state: "degraded", detail: detail ?? "dd-daemon disconnected" };
      case "degraded":
        return { name, state: "degraded", detail };
      case "error":
        return { name, state: "error", detail };
    }
  }

  return {
    name: "analytics",
    async start() {
      if (started) return;
      started = true;
      safely("could not start identity", () => identity.start());
      safely("could not start behaviour", () => behaviour.start());
      if (!cfg.enabled) {
        setState("disabled", null);
        return;
      }
      unsubscribe.push(
        deps.ptz.onPoseChange((change) => {
          if (!known.has(change.cameraId)) return;
          safely("could not forward a pose change", () =>
            setPose(change.cameraId, change.moving, change.presetId),
          );
        }),
        deps.settings.onChange(() => safely("could not apply settings", () => applyConfig())),
        // Enabling or disabling a camera restarts its recorder (system.updateCamera), and the
        // recorder's state gates the main stream pass and the audio (a degraded recorder closes
        // the main gate and clears the audio URL at once).
        deps.events.on("recorder.state", (event) =>
          safely("could not apply a camera change", () => {
            // The gate follows every flap, also before the daemon launches (applyConfig returns
            // then): a recorder restarted since the last tick must restart the hold.
            if (cameraIds.includes(event.cameraId)) updateGates(event.cameraId, deps.clock.now());
            applyConfig();
          }),
        ),
      );
      tickTask = deps.scheduler.every("analytics.tick", options.tickMs ?? ANALYTICS_TICK_MS, tick);
      launchIfReady();
    },
    async stop() {
      if (!started) return;
      started = false;
      tickTask?.cancel();
      tickTask = null;
      for (const off of unsubscribe.splice(0)) off();
      safely("could not stop identity", () => identity.stop());
      safely("could not stop behaviour", () => behaviour.stop());
      resolveWaiters();
      if (launched) {
        // The daemon ends its tracks ("shutdown") and flushes its spool on SIGTERM; what reaches
        // Node before it exits is still stored and acked, the rest is replayed next start.
        await supervisor.stop();
        await client?.stop();
        coverage.closeAll(deps.clock.now());
        audioCoverage.closeAll(deps.clock.now());
      }
      launched = false;
      client = null;
      hello = null;
      connectedSinceMs = null;
      lastHealth = null;
    },
    status,
    analyticsStatus,
    async pauseForTalk(cameraId) {
      if (!known.has(cameraId)) return;
      paused.add(cameraId);
      safely("could not record the talk-back pause", () => applyConfig());
      const ready = client;
      if (!ready?.ready) return;
      const requestId = randomUUID();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!waiters.delete(requestId)) return;
          log.warn(
            { cameraId, waitedMs: pauseMaxMs },
            "dd-daemon did not confirm the pause; continuing",
          );
          resolve();
        }, pauseMaxMs);
        const waiter: PauseWaiter = {
          cameraId,
          done: () => {
            clearTimeout(timer);
            waiters.delete(requestId);
            resolve();
          },
        };
        waiters.set(requestId, waiter);
        if (!ready.send({ type: "pause", requestId, cameraId, reason: "talk" })) waiter.done();
      });
    },
    resume(cameraId) {
      if (!known.has(cameraId)) return;
      resolveWaiters(cameraId);
      if (paused.delete(cameraId)) safely("could not record the resume", () => applyConfig());
      client?.send({ type: "resume", cameraId });
    },
    isPaused: (cameraId) => paused.has(cameraId),
    daemonHealth: () => (client?.ready ? lastHealth : null),
    reloadConfig() {
      safely("could not reload the dd-daemon config", () => applyConfig());
    },
    processStatus: () => (launched ? supervisor.status() : null),
    identity,
    behaviour,
  };
}

export { registerAnalyticsRoutes } from "./routes.js";

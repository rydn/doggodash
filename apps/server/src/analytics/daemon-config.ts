// What Node tells dd-daemon (design-1 s1, design-3 s11). Two shapes:
// - the runtime config (`ConfigUpdate`: detection settings, zones, cameras with their pose and
//   talk-back pause), sent as the `config` message after every hello and on every change;
// - the config file <run>/dd-daemon.json (0600, atomic, NO secrets: the token is only in the
//   DD_DAEMON_TOKEN env), which adds the static parts (listen port, model, execution provider,
//   paths, the identity embedder) so a daemon restart while Node is busy starts from the latest
//   state.
// Everything here is pure except writeDaemonConfigFile and the stream gates' memory.
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type AnalyticsSettings,
  type DetectionOverrides,
  defaultAnalyticsSettings,
  type RecorderState,
  type ServerConfig,
  type ServerDataPaths,
} from "@doggodash/shared";
import {
  type CameraPose,
  type ConfigUpdate,
  type AudioSettings as DaemonAudioSettings,
  type CameraConfig as DaemonCamera,
  type Zone as DaemonZone,
  DEFAULT_BEHAVIOUR_SETTINGS,
  type DetectionSettings,
  zoneSchema as daemonZoneSchema,
  type EmbedSettings,
  PROTOCOL_VERSION,
} from "@doggodash/shared/daemon";

/** How the daemon opens and closes bark episodes: server constants, not user settings. */
export type AudioEpisodeParams = Pick<
  DaemonAudioSettings,
  "openWindows" | "openOf" | "closeQuietMs" | "mergeGapMs" | "maxEpisodeMs"
>;

/** design-5: 3 positive windows of 5 open an episode; 4 s quiet closes it; 30 min at most. */
export const AUDIO_EPISODE_DEFAULTS: Readonly<AudioEpisodeParams> = {
  openWindows: 3,
  openOf: 5,
  closeQuietMs: 4000,
  mergeGapMs: 5000,
  maxEpisodeMs: 1_800_000,
};

/** Format version of the config file (crates/dd-daemon/src/config.rs must accept it). */
export const DAEMON_CONFIG_VERSION = 1;
/** ONNX Runtime intra-op threads written to the daemon config (the CPU fallback needs ~4 for 2 cameras). */
export const DAEMON_INTRA_THREADS = 4;
/** The embedder's own intra-op threads (design-3: one, its rate is capped by maxPerSecond). */
export const EMBED_INTRA_THREADS = 1;
/** In the run dir, next to the pidfiles. */
export const DAEMON_CONFIG_FILE = "dd-daemon.json";
/** The per-start bearer token: env only, never argv or a file. */
export const DAEMON_TOKEN_ENV = "DD_DAEMON_TOKEN";
/** go2rtc 1.10.0 then offers the video track only (verified in task #63). */
export const SUB_INPUT_QUERY = "?video";
/** The same for the daemon's main stream reader. */
export const MAIN_INPUT_QUERY = "?video";
/** The recorder must have recorded the main stream this long before the daemon may read it. */
export const MAIN_GATE_HOLD_MS = 30_000;
/** go2rtc then offers the audio track only (the daemon's audio reader). */
export const AUDIO_INPUT_QUERY = "?audio";
/** The recorder must have recorded a stream this long before the daemon may listen to it. */
export const AUDIO_GATE_HOLD_MS = 30_000;
/** Spool age cap (design-3 s12); the size cap is the spoolMaxMb setting. */
export const SPOOL_MAX_AGE_DAYS = 7;

/** dd-daemon's log filter, from the server's log_level. */
export type DaemonLogLevel = "off" | "error" | "warn" | "info" | "debug" | "trace";

/** <run>/dd-daemon.json. camelCase like the protocol; nothing optional (null when unset). */
export interface DaemonConfigFile {
  version: typeof DAEMON_CONFIG_VERSION;
  /** PROTOCOL_VERSION Node speaks. */
  protocolVersion: number;
  /** The daemon's HTTP + WebSocket listener (GET /v1/health, GET /v1/ws). */
  listen: { host: "127.0.0.1"; port: number };
  model: { path: string; sha256: string };
  /** auto: CPU first, CoreML swapped in once compiled; cuda: the same with CUDA; cpu: neither. */
  ep: ServerConfig["analytics"]["execution_provider"];
  hwaccel: ServerConfig["analytics"]["hwaccel"];
  /** Decoder of the main stream reader (small dogs). */
  mainHwaccel: ServerConfig["analytics"]["main_hwaccel"];
  /** Run the main stream pass on the CPU EP too (normally CoreML or CUDA only). */
  mainOnCpu: boolean;
  /** The ffmpeg binary (a bare name is looked up in PATH). */
  ffmpeg: string;
  logLevel: DaemonLogLevel;
  /** ONNX Runtime intra-op threads. */
  intraThreads: number;
  /** Compiled CoreML models; the daemon adds a per-model subdirectory. */
  coremlCacheDir: string;
  spoolDir: string;
  /** Bark detection's tagger (and optional head). A missing file: audio state no_model. */
  audio: DaemonAudioConfig;
  /** Identity embeddings (design-3); null when analytics.embedder is off. */
  embedder: DaemonEmbedderConfig | null;
  /**
   * The CUDA runtime (crates/dd-daemon/src/config.rs CudaDaemonConfig). Always written: a
   * dd-daemon built with the cuda feature loads ONNX Runtime from libDir even for the CPU, and
   * other builds ignore it.
   */
  cuda: DaemonCudaConfig;
  /** Same content as the latest `config` message. */
  runtime: ConfigUpdate;
}

/** The `audio` block of dd-daemon.json (crates/dd-daemon/src/config.rs AudioDaemonConfig). */
export interface DaemonAudioConfig {
  tagger: { kind: "yamnet"; path: string; sha256: string } | { kind: "tone"; markerHz: number };
  head: { path: string; sha256: string } | null;
  /** cuda with execution_provider cuda, else cpu (CoreML gains nothing on YAMNet). */
  ep: "cpu" | "cuda";
}

/** The `cuda` block of dd-daemon.json. */
export interface DaemonCudaConfig {
  /** Absolute; libonnxruntime.so and the CUDA/cuDNN libraries (tools/fetch-cuda). */
  libDir: string;
  deviceId: number;
  /** Arena cap of each CUDA session in MiB. */
  memLimitMb: number;
}

/**
 * The `embedder` block of dd-daemon.json (crates/dd-daemon/src/config.rs EmbedderDaemonConfig).
 * A missing model file is the daemon's to report (embed state no_model).
 */
export interface DaemonEmbedderConfig {
  embedder: { kind: "dinov2"; path: string; sha256: string } | { kind: "fake" };
  postureHead: { path: string; sha256: string } | null;
  /**
   * Pose keypoints on every embedded crop (phase 6). A missing file or another hash is the
   * daemon's to report (pose state no_model / wrong_model); embeddings continue.
   */
  pose: { kind: "rtmpose"; path: string; sha256: string } | { kind: "fake" } | null;
  /** The behaviour head behaviour.score uses (tools/behaviour-head JSON), or null. */
  behaviourHead: { path: string; sha256: string } | null;
  /** Absolute; <cropDir>/<camera>/<YYYY-MM-DD>/<embeddingId>.jpg. */
  cropDir: string;
  ep: ServerConfig["analytics"]["embed_ep"];
  intraThreads: number;
}

/** One configured camera as the runtime config needs it. */
export interface DaemonCameraInput {
  cameraId: string;
  /** Loopback RTSP URL of the camera's sub stream, without credentials. */
  inputUrl: string;
  /** Loopback RTSP URL of the camera's main stream while MainStreamGate is open, else null. */
  mainInputUrl: string | null;
  /** Loopback RTSP URL with ?audio of the stream AudioStreamGate opened, else null. */
  audioInputUrl: string | null;
  /** Enabled in the cameras table (not archived). */
  cameraEnabled: boolean;
  /** The camera's detection switch (detection_settings.enabled, true without a row). */
  detectionEnabled: boolean;
  /** Per-camera overrides of the global settings ({} or null: none). */
  overrides: DetectionOverrides | null;
  /** Paused for talk-back. */
  paused: boolean;
  pose: CameraPose;
}

/** A zones row (packages/db schema), unfiltered. */
export interface ZoneRowInput {
  id: number;
  cameraId: string;
  presetId: number | null;
  kind: "include" | "exclude";
  /** JSON [[x, y], ...]. */
  polygon: string;
  inertia: number;
  /** JSON array of classes, or null. */
  classes: string | null;
  enabled: boolean;
  deletedMs: number | null;
}

/** Analysis rates from the server config (analytics.idle_fps, ...); cameras override tile/crop. */
export interface DaemonRates {
  idleFps: number;
  activeFps: number;
  tileFps: number;
  cropFps: number;
}

export interface RuntimeConfigInput extends DaemonRates {
  rev: number;
  settings: AnalyticsSettings;
  cameras: readonly DaemonCameraInput[];
  zones: readonly ZoneRowInput[];
  /** Default AUDIO_EPISODE_DEFAULTS (tests shorten them). */
  audioEpisode?: AudioEpisodeParams;
}

export interface RuntimeConfigResult {
  config: ConfigUpdate;
  /** What was left out or replaced, for a log line (ids only, never row content). */
  warnings: string[];
}

type DetectionValues = Pick<
  AnalyticsSettings,
  | "classes"
  | "minScore"
  | "threshold"
  | "minArea"
  | "maxArea"
  | "spoolMaxMb"
  | "audio"
  | "identity"
  | "behaviour"
>;

/** The daemon's embed settings: embeddings run only while identity and embed are both on. */
function daemonEmbedSettings(identity: AnalyticsSettings["identity"]): EmbedSettings {
  return { ...identity.embed, enabled: identity.enabled && identity.embed.enabled };
}

/**
 * The daemon's behaviour sampling: the user's rate and cap; the speed gate stays the protocol
 * default (design-6 s2.3, 0.5 body lengths per second). sampleHz 0 turns sampling off.
 */
export function daemonBehaviourSettings(
  behaviour: AnalyticsSettings["behaviour"],
): DetectionSettings["behaviour"] {
  return {
    sampleHz: behaviour.sampleHz,
    maxPerSecond: behaviour.maxPerSecond,
    maxSpeed: DEFAULT_BEHAVIOUR_SETTINGS.maxSpeed,
  };
}

/**
 * The daemon's DetectionSettings. The settings API has no cross-field check, but the daemon
 * needs minArea < maxArea: when that does not hold, both fall back to the built-in defaults.
 */
export function daemonDetectionSettings(
  values: DetectionValues,
  rates: DaemonRates,
  warnings: string[],
  what = "analytics settings",
  episode: AudioEpisodeParams = AUDIO_EPISODE_DEFAULTS,
): DetectionSettings {
  let { minArea, maxArea } = values;
  if (!(minArea < maxArea)) {
    const defaults = defaultAnalyticsSettings();
    warnings.push(`${what}: minArea is not below maxArea, using the default area limits`);
    minArea = defaults.minArea;
    maxArea = defaults.maxArea;
  }
  return {
    classes: [...values.classes],
    minScore: values.minScore,
    threshold: values.threshold,
    minArea,
    maxArea,
    idleFps: rates.idleFps,
    activeFps: rates.activeFps,
    tileFps: rates.tileFps,
    cropFps: rates.cropFps,
    audio: {
      enabled: values.audio.enabled,
      thresholds: { ...values.audio.thresholds },
      kinds: [...values.audio.kinds],
      gateDbfs: values.audio.gateDbfs,
      ...episode,
    },
    embed: daemonEmbedSettings(values.identity),
    behaviour: daemonBehaviourSettings(values.behaviour),
    spoolMaxMb: values.spoolMaxMb,
    spoolMaxAgeDays: SPOOL_MAX_AGE_DAYS,
  };
}

function hasOverrides(overrides: DetectionOverrides | null): overrides is DetectionOverrides {
  return overrides !== null && Object.values(overrides).some((v) => v !== undefined);
}

/**
 * The global values with the camera's overrides on top. A camera listens only when both the
 * global and its own audio switch are on; its thresholds replace the global ones kind by kind.
 */
function withOverrides(settings: DetectionValues, overrides: DetectionOverrides): DetectionValues {
  return {
    classes: overrides.classes ?? settings.classes,
    minScore: overrides.minScore ?? settings.minScore,
    threshold: overrides.threshold ?? settings.threshold,
    minArea: overrides.minArea ?? settings.minArea,
    maxArea: overrides.maxArea ?? settings.maxArea,
    spoolMaxMb: settings.spoolMaxMb,
    behaviour: settings.behaviour,
    audio: {
      ...settings.audio,
      enabled: settings.audio.enabled && (overrides.audioEnabled ?? true),
      thresholds: {
        bark: overrides.audioThresholds?.bark ?? settings.audio.thresholds.bark,
        howl: overrides.audioThresholds?.howl ?? settings.audio.thresholds.howl,
        whine: overrides.audioThresholds?.whine ?? settings.audio.thresholds.whine,
        growl: overrides.audioThresholds?.growl ?? settings.audio.thresholds.growl,
      },
    },
    // The camera's embed values replace the global ones key by key (identity.enabled stays global).
    identity: overrides.embed
      ? {
          ...settings.identity,
          embed: {
            ...settings.identity.embed,
            ...Object.fromEntries(
              Object.entries(overrides.embed).filter(([, value]) => value !== undefined),
            ),
          },
        }
      : settings.identity,
  };
}

/** The server config's rates with the camera's tile and crop rates on top. */
function ratesWithOverrides(rates: DaemonRates, overrides: DetectionOverrides): DaemonRates {
  return {
    ...rates,
    tileFps: overrides.tileFps ?? rates.tileFps,
    cropFps: overrides.cropFps ?? rates.cropFps,
  };
}

/** The recorder fields MainStreamGate reads. */
export type RecorderView = Pick<RecorderState, "state" | "stream">;

/**
 * Gates each camera's main stream pass (Phase 2b design, part 1). The daemon's main reader rides
 * on the go2rtc main producer the recorder already holds. While the recorder is on the sub stream
 * (degraded) or restarting, the reader would make go2rtc open the main stream itself: an extra
 * camera session or session churn. So the gate opens only once the recorder has been recording
 * the main stream for `holdMs`, and closes at once on any other state.
 */
export class MainStreamGate {
  readonly #holdMs: number;
  /** Per camera: since when the recorder has been seen recording the main stream. */
  readonly #since = new Map<string, number>();

  constructor(holdMs = MAIN_GATE_HOLD_MS) {
    this.#holdMs = holdMs;
  }

  /** Record the camera's recorder state at `nowMs`; true while the gate is open. */
  update(cameraId: string, recorder: RecorderView, nowMs: number): boolean {
    if (recorder.state !== "recording" || recorder.stream !== "main") {
      this.#since.delete(cameraId);
      return false;
    }
    const since = this.#since.get(cameraId) ?? nowMs;
    this.#since.set(cameraId, since);
    return nowMs - since >= this.#holdMs;
  }
}

/**
 * Picks the stream each camera's audio is read from (design-5). Like MainStreamGate, the
 * daemon's audio reader must ride on a go2rtc producer the recorder already holds: never sub
 * while only the daemon's own video reader holds sub. So it opens on the stream the recorder has
 * been recording for `holdMs` without a break (main normally, sub while degraded), and closes at
 * once on any other state; a change of stream (degrade, recovery) restarts the hold.
 */
export class AudioStreamGate {
  readonly #holdMs: number;
  /** Per camera: the stream the recorder records and since when it has been seen doing so. */
  readonly #since = new Map<string, { stream: "main" | "sub"; sinceMs: number }>();

  constructor(holdMs = AUDIO_GATE_HOLD_MS) {
    this.#holdMs = holdMs;
  }

  /** Record the camera's recorder state at `nowMs`; the stream to listen to, or null. */
  update(cameraId: string, recorder: RecorderView, nowMs: number): "main" | "sub" | null {
    const stream = recorder.stream;
    if (recorder.state !== "recording" && recorder.state !== "degraded") {
      this.#since.delete(cameraId);
      return null;
    }
    if (stream === null) {
      this.#since.delete(cameraId);
      return null;
    }
    const seen = this.#since.get(cameraId);
    const since = seen?.stream === stream ? seen.sinceMs : nowMs;
    this.#since.set(cameraId, { stream, sinceMs: since });
    return nowMs - since >= this.#holdMs ? stream : null;
  }
}

/** An enabled, not deleted zone of a configured camera, or null (with a warning if invalid). */
function daemonZone(row: ZoneRowInput, warnings: string[]): DaemonZone | null {
  if (!row.enabled || row.deletedMs !== null) return null;
  let polygon: unknown;
  let classes: unknown;
  try {
    polygon = JSON.parse(row.polygon);
    classes = row.classes === null ? null : JSON.parse(row.classes);
  } catch {
    warnings.push(`zone ${row.id}: invalid JSON, left out`);
    return null;
  }
  const parsed = daemonZoneSchema.safeParse({
    zoneId: row.id,
    cameraId: row.cameraId,
    presetId: row.presetId,
    kind: row.kind,
    polygon,
    inertia: row.inertia,
    classes,
  });
  if (!parsed.success) {
    warnings.push(`zone ${row.id}: invalid polygon, inertia or classes, left out`);
    return null;
  }
  return parsed.data;
}

/**
 * The runtime config: global detection settings, the enabled zones of the configured cameras
 * (by id) and every configured camera in config order. A camera is analysed only when it is
 * enabled and its detection switch is on; `detection` is null unless it has overrides.
 */
export function buildRuntimeConfig(input: RuntimeConfigInput): RuntimeConfigResult {
  const warnings: string[] = [];
  const rates: DaemonRates = {
    idleFps: input.idleFps,
    activeFps: input.activeFps,
    tileFps: input.tileFps,
    cropFps: input.cropFps,
  };
  const episode = input.audioEpisode ?? AUDIO_EPISODE_DEFAULTS;
  const settings = daemonDetectionSettings(
    input.settings,
    rates,
    warnings,
    "analytics settings",
    episode,
  );
  const cameras: DaemonCamera[] = input.cameras.map((cam) => ({
    cameraId: cam.cameraId,
    inputUrl: cam.inputUrl,
    mainInputUrl: cam.mainInputUrl,
    audioInputUrl: cam.audioInputUrl,
    enabled: cam.cameraEnabled && cam.detectionEnabled,
    paused: cam.paused,
    pose: { ...cam.pose },
    detection: hasOverrides(cam.overrides)
      ? daemonDetectionSettings(
          withOverrides(input.settings, cam.overrides),
          ratesWithOverrides(rates, cam.overrides),
          warnings,
          `camera ${cam.cameraId} overrides`,
          episode,
        )
      : null,
  }));
  const known = new Set(input.cameras.map((cam) => cam.cameraId));
  const zones = [...input.zones]
    .filter((row) => known.has(row.cameraId))
    .sort((a, b) => a.id - b.id)
    .flatMap((row) => daemonZone(row, warnings) ?? []);
  return { config: { rev: input.rev, settings, zones, cameras }, warnings };
}

/**
 * Identity of a runtime config for change detection. Poses and pause flags have their own
 * messages (pose, pause/resume), so with `withPoses` false they do not count as a change.
 */
export function runtimeConfigKey(config: ConfigUpdate, withPoses: boolean): string {
  return JSON.stringify({
    settings: config.settings,
    zones: config.zones,
    cameras: withPoses
      ? config.cameras
      : config.cameras.map(({ pose: _pose, paused: _paused, ...cam }) => cam),
  });
}

const LOG_LEVELS: Record<ServerConfig["log_level"], DaemonLogLevel> = {
  fatal: "error",
  error: "error",
  warn: "warn",
  info: "info",
  debug: "debug",
  trace: "trace",
  silent: "off",
};

/** The `audio` block from the server config (analytics.audio_*). */
export function daemonAudioConfig(analytics: ServerConfig["analytics"]): DaemonAudioConfig {
  return {
    tagger:
      analytics.audio_tagger === "tone"
        ? { kind: "tone", markerHz: analytics.audio_marker_hz }
        : { kind: "yamnet", path: analytics.audio_model, sha256: analytics.audio_model_sha256 },
    head:
      analytics.audio_head !== null && analytics.audio_head_sha256 !== null
        ? { path: analytics.audio_head, sha256: analytics.audio_head_sha256 }
        : null,
    ep: analytics.execution_provider === "cuda" ? "cuda" : "cpu",
  };
}

/** The `cuda` block from the server config (analytics.cuda). */
export function daemonCudaConfig(analytics: ServerConfig["analytics"]): DaemonCudaConfig {
  return {
    libDir: analytics.cuda.lib_dir,
    deviceId: analytics.cuda.device_id,
    memLimitMb: analytics.cuda.mem_limit_mb,
  };
}

/**
 * The `embedder` block from the server config (analytics.embedder, embed_*, posture_head*,
 * pose*, behaviour_head*).
 */
export function daemonEmbedderConfig(
  analytics: ServerConfig["analytics"],
  paths: Pick<ServerDataPaths, "cropsDir">,
): DaemonEmbedderConfig | null {
  if (analytics.embedder === "off") return null;
  return {
    embedder:
      analytics.embedder === "fake"
        ? { kind: "fake" }
        : { kind: "dinov2", path: analytics.embed_model, sha256: analytics.embed_model_sha256 },
    postureHead:
      analytics.posture_head !== null && analytics.posture_head_sha256 !== null
        ? { path: analytics.posture_head, sha256: analytics.posture_head_sha256 }
        : null,
    pose:
      analytics.pose === "off"
        ? null
        : analytics.pose === "fake"
          ? { kind: "fake" }
          : { kind: "rtmpose", path: analytics.pose_model, sha256: analytics.pose_model_sha256 },
    behaviourHead:
      analytics.behaviour_head !== null && analytics.behaviour_head_sha256 !== null
        ? { path: analytics.behaviour_head, sha256: analytics.behaviour_head_sha256 }
        : null,
    cropDir: paths.cropsDir,
    ep: analytics.embed_ep,
    intraThreads: EMBED_INTRA_THREADS,
  };
}

/** The whole config file for a runtime config. */
export function buildDaemonConfigFile(
  config: ServerConfig,
  paths: ServerDataPaths,
  runtime: ConfigUpdate,
): DaemonConfigFile {
  return {
    version: DAEMON_CONFIG_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    listen: { host: "127.0.0.1", port: config.analytics.port },
    model: { path: config.analytics.model, sha256: config.analytics.model_sha256 },
    ep: config.analytics.execution_provider,
    hwaccel: config.analytics.hwaccel,
    mainHwaccel: config.analytics.main_hwaccel,
    mainOnCpu: config.analytics.main_on_cpu,
    ffmpeg: config.ffmpeg.ffmpeg,
    logLevel: LOG_LEVELS[config.log_level],
    intraThreads: DAEMON_INTRA_THREADS,
    coremlCacheDir: paths.coremlCacheDir,
    spoolDir: paths.analyticsSpoolDir,
    audio: daemonAudioConfig(config.analytics),
    embedder: daemonEmbedderConfig(config.analytics, paths),
    cuda: daemonCudaConfig(config.analytics),
    runtime,
  };
}

export function serializeDaemonConfigFile(file: DaemonConfigFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** Write the file 0600 via a temp file and rename, so the daemon never reads half of it. */
export function writeDaemonConfigFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

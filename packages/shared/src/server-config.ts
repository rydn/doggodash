import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";
import {
  CROP_FPS,
  DEFAULT_CROP_FPS,
  DEFAULT_TILE_FPS,
  defaultAnalyticsSettings,
  TILE_FPS,
} from "./api/analytics.js";
import { defaultStatsSettings } from "./api/stats.js";
import type { Settings } from "./api/system.js";
import { defaultVlmSettings, type VlmPlatform } from "./api/vlm.js";

/** Default location of the local (gitignored) server config, relative to the repo root. */
export const DEFAULT_SERVER_CONFIG_PATH = fileURLToPath(
  new URL("../../../config/server.local.yaml", import.meta.url),
);

/** The committed template that the missing-file error points to. */
export const EXAMPLE_SERVER_CONFIG_PATH = "config/server.example.yaml";

/** Environment variable that overrides the config path. */
export const SERVER_CONFIG_ENV = "DOGGODASH_SERVER_CONFIG";

/**
 * Default arena cap of one dd-daemon CUDA session in MiB (analytics.cuda.mem_limit_mb; equal to
 * DEFAULT_CUDA_MEM_LIMIT_MB in crates/dd-vision/src/session.rs).
 */
export const DEFAULT_CUDA_MEM_LIMIT_MB = 1024;

/** The optional ntfy access token comes from the environment, never from the yaml. */
export const NTFY_TOKEN_ENV = "DOGGODASH_NTFY_TOKEN";

/** Names allowed in http.allowed_clients (no literal CIDRs). */
export const ALLOWED_CLIENTS = ["loopback", "private", "tailscale"] as const;
export type AllowedClient = (typeof ALLOWED_CLIENTS)[number];

/**
 * The ipaddr.js range() names each http.allowed_clients entry admits (IPv4-mapped IPv6 is
 * unwrapped first). Tailscale uses 100.64.0.0/10 (carrierGradeNat) and an fd7a: ULA.
 */
export const ALLOWED_CLIENT_RANGES: Readonly<Record<AllowedClient, readonly string[]>> = {
  loopback: ["loopback"],
  private: ["private", "uniqueLocal"],
  tailscale: ["carrierGradeNat", "uniqueLocal"],
};

/** sha256 of models/rfdetr-n.onnx, RF-DETR N (models/MODELS.md); the default analytics.model_sha256. */
export const RFDETR_N_SHA256 = "9a56ccc483bab0d36a79ba2dce4b447aef9025746ff0e633fb9fc1dd81db1334";

/** sha256 of models/yamnet.onnx (models/MODELS.md); the default analytics.audio_model_sha256. */
export const YAMNET_SHA256 = "22e2ca3fc62e6de923f748e2a5828e3d5bd0efc9082a191d77d04d14ffa0cfd0";

/**
 * sha256 of models/dinov2-s.onnx, DINOv2-S exported by tools/export-dinov2 (models/MODELS.md);
 * the default analytics.embed_model_sha256.
 */
export const DINOV2_S_SHA256 = "94cdb0269ffe47a00758ce59b8f1b2bf59116f0aa64fedbbac1ded6e497b48b8";

/**
 * sha256 of models/rtmpose-m-ap10k.onnx, RTMPose-m AP-10K exported by tools/export-rtmpose
 * (models/MODELS.md); the default analytics.pose_model_sha256. deploy/lib/common.sh reads it.
 */
export const RTMPOSE_M_AP10K_SHA256 =
  "8494d535dcd788c5586459d226306a24524ac0b75e3b09865aa6d1148013209a";

/**
 * sha256 of models/vlm/Qwen3VL-2B-Instruct-Q4_K_M.gguf (Qwen/Qwen3-VL-2B-Instruct-GGUF, fetched by
 * tools/fetch-vlm; models/MODELS.md); the default vlm.model_sha256. deploy/lib/common.sh reads it.
 */
export const QWEN3_VL_2B_Q4_K_M_SHA256 =
  "089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae";

/**
 * sha256 of models/vlm/mmproj-Qwen3VL-2B-Instruct-F16.gguf, the F16 projector of the model above
 * (models/MODELS.md); the default vlm.mmproj_sha256. deploy/lib/common.sh reads it.
 */
export const QWEN3_VL_2B_MMPROJ_F16_SHA256 =
  "c3d5afbef5287953acd57b4043d2269456e5761a4eaccb3b71b062996970aea5";

/** Default file names under <data_dir>/models (tools/export-rtmpose and tools/fetch-vlm). */
export const RTMPOSE_MODEL_FILE = "rtmpose-m-ap10k.onnx";
export const VLM_MODEL_FILE = "vlm/qwen3-vl-2b-instruct-q4_k_m.gguf";
export const VLM_MMPROJ_FILE = "vlm/qwen3-vl-2b-instruct-mmproj-f16.gguf";
/** Default Gemini API key file under <data_dir> (vlm.gemini.api_key_file); mode 0600. */
export const GEMINI_KEY_FILE = "secrets/gemini-api-key";

const AUDIO_SAMPLE_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
/** ffmpeg decodes at 10 fps; the daemon analyses every frame, or every 2nd, 4th or 5th. */
const ANALYTICS_FPS = [2, 2.5, 5, 10];
const HOSTNAME =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** "host:port", "[v6]:port" or ":port"; null when malformed. Hosts are not validated here. */
function splitHostPort(value: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9A-Fa-f:.]+)\]|([^\s:[\]]*)):(\d{1,5})$/.exec(value);
  if (!m) return null;
  const portNumber = Number(m[3]);
  if (portNumber < 1 || portNumber > 65535) return null;
  if (m[1] !== undefined) return isIP(m[1]) === 6 ? { host: m[1], port: portNumber } : null;
  return { host: m[2] ?? "", port: portNumber };
}

function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

/** An IANA time zone this runtime knows (Intl resolves it). */
function isTimeZone(value: string): boolean {
  if (value.length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isHttpUrlWithoutCredentials(value: string): boolean {
  try {
    const url = new URL(value);
    const http = url.protocol === "http:" || url.protocol === "https:";
    return http && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

// Every message below is fixed text: config errors never echo the offending value.
const port = z.number().int().min(1).max(65535);
const seconds = z.number().int().min(1).max(86_400);
const analyticsFps = z
  .number()
  .refine((v) => ANALYTICS_FPS.includes(v), `must be one of ${ANALYTICS_FPS.join(", ")}`);
const tileFps = z
  .number()
  .refine((v) => TILE_FPS.includes(v), `must be one of ${TILE_FPS.join(", ")}`);
const cropFps = z
  .number()
  .refine((v) => CROP_FPS.includes(v), `must be one of ${CROP_FPS.join(", ")}`);

const pathValue = z
  .string()
  .min(1)
  .refine((v) => !v.includes("\0"), "must not contain a NUL character")
  .refine(
    (v) => !v.startsWith("~") || v === "~" || v.startsWith("~/"),
    "only ~ and ~/ are expanded",
  );

/** An executable: a bare name (looked up in PATH) or a path like any other. */
/** Video decoders the daemon can ask ffmpeg for (dd-ingest HwAccel). */
const hwaccelValue = z.enum(["none", "videotoolbox", "cuda"]);
export type Hwaccel = z.infer<typeof hwaccelValue>;

/** The main stream decoder when the config does not say: VideoToolbox on macOS only. */
export function defaultMainHwaccel(platform: string = process.platform): Hwaccel {
  return platform === "darwin" ? "videotoolbox" : "none";
}

/** Where ffmpeg and ffprobe are when the config does not say: Homebrew on macOS, apt elsewhere. */
export function defaultFfmpegDir(platform: string = process.platform): string {
  return platform === "darwin" ? "/opt/homebrew/bin" : "/usr/bin";
}

const executable = pathValue;

/** A model file's hash: the daemon refuses a file with another one. */
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex digits");

const listenAddress = z.string().refine((v) => {
  const hp = splitHostPort(v);
  return hp !== null && (hp.host === "" || isIP(hp.host) !== 0);
}, 'must be ":port", "<ipv4>:port" or "[<ipv6>]:port"');

// go2rtc resolves a "stun:<port>" candidate through public STUN servers: not allowed (no WAN).
const candidate = z.string().refine((v) => {
  const hp = splitHostPort(v);
  if (hp === null || hp.host === "" || hp.host.toLowerCase() === "stun") return false;
  return isIP(hp.host) !== 0 || HOSTNAME.test(hp.host);
}, 'must be "<address>:port" (IPv6 in brackets, no stun:)');

export const serverConfigSchema = z
  .strictObject({
    version: z.literal(1),
    /** db/, backups/, run/, exports/, bin/, models/, analytics/, thumbnails/ (serverDataPaths). */
    data_dir: pathValue.default("~/Library/Application Support/DoggoDash"),
    recordings: z.strictObject({
      dir: pathValue,
      /** Recorders refuse to start unless this path is a mounted volume. */
      require_mount: pathValue.nullable().default(null),
      segment_seconds: z.number().int().min(5).max(600).default(60),
      retention_days: z.number().int().min(1).max(365).default(14),
      /** Default of the analytics.eventRetentionDays setting (footage around dog tracks). */
      event_retention_days: z.number().int().min(1).max(3650).default(90),
      min_free_gib: z.number().min(0).max(100_000).default(100),
      min_free_percent: z.number().min(0).max(50).default(10),
      /** The free-space guard never deletes footage newer than this; it stops and notifies. */
      guard_min_age_hours: z.number().int().min(0).max(720).default(24),
      audio: z
        .strictObject({
          bitrate_kbps: z.number().int().min(16).max(320).default(64),
          sample_rate: z
            .number()
            .int()
            .refine(
              (v) => AUDIO_SAMPLE_RATES.includes(v),
              `must be one of ${AUDIO_SAMPLE_RATES.join(", ")}`,
            )
            .default(16000),
        })
        .prefault({}),
    }),
    http: z
      .strictObject({
        host: z
          .string()
          .refine((v) => v === "localhost" || isIP(v) !== 0, "must be an IP address or localhost")
          .default("0.0.0.0"),
        port: port.default(8080),
        allowed_clients: z
          .array(z.enum(ALLOWED_CLIENTS))
          .min(1)
          .refine((v) => new Set(v).size === v.length, "must not repeat entries")
          .default(() => [...ALLOWED_CLIENTS]),
        /** Honour X-Forwarded-For/-Proto from 127.0.0.1/::1 (tailscale serve, Caddy). */
        trust_proxy_loopback: z.boolean().default(true),
        /** Extra allowed Origins besides the request host. */
        public_origins: z
          .array(z.string().refine(isOrigin, "must be an origin like https://host[:port]"))
          .default(() => []),
      })
      .prefault({}),
    go2rtc: z
      .strictObject({
        /** Defaults to <data_dir>/bin/go2rtc. */
        binary: executable.optional(),
        /** API and RTSP always listen on 127.0.0.1. */
        api_port: port.default(1984),
        rtsp_port: port.default(8554),
        /** WebRTC media (TCP+UDP). All interfaces by default so browsers can reach it. */
        webrtc_listen: listenAddress.default(":8555"),
        /** Addresses browsers can reach the WebRTC listener on, e.g. LAN and Tailscale IPs. */
        webrtc_candidates: z.array(candidate).default(() => []),
      })
      .prefault({}),
    ffmpeg: z
      .strictObject({
        /** Defaults to Homebrew's on macOS, /usr/bin's (apt) elsewhere (defaultFfmpegDir). */
        ffmpeg: executable.optional(),
        ffprobe: executable.optional(),
      })
      .prefault({}),
    analytics: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** The dd-daemon binary. Defaults to <data_dir>/bin/dd-daemon. */
        binary: executable.optional(),
        /** The daemon's health and WebSocket listener, always bound to 127.0.0.1. */
        port: port.default(1986),
        /** Defaults to <data_dir>/models/rfdetr-n.onnx. */
        model: pathValue.optional(),
        /** The daemon refuses a model file with another hash. */
        model_sha256: sha256.default(RFDETR_N_SHA256),
        /**
         * auto: CPU first, CoreML swapped in once compiled (macOS); cuda: CPU first, CUDA swapped
         * in once built (Linux, NVIDIA, a dd-daemon built with the cuda feature; the audio tagger
         * runs on CUDA too); cpu: neither. A failed CoreML or CUDA session is reported on the
         * Health page while the CPU keeps running.
         */
        execution_provider: z.enum(["auto", "coreml", "cuda", "cpu"]).default("auto"),
        /**
         * Decoding the 640x360 substream in software costs little; videotoolbox (macOS) or cuda
         * (NVDEC, Linux with an NVIDIA GPU and an ffmpeg built with it) to compare.
         */
        hwaccel: hwaccelValue.default("none"),
        /** Frames analysed per second without, and while there is, a dog track. */
        idle_fps: analyticsFps.default(5),
        active_fps: analyticsFps.default(10),
        /**
         * Small dogs: 2x2 tile passes per second over the main stream (0: off), and crops per
         * second that follow a small dog track. Cameras can override both.
         */
        tile_fps: tileFps.default(DEFAULT_TILE_FPS),
        crop_fps: cropFps.default(DEFAULT_CROP_FPS),
        /**
         * Decoding the 2K main stream in software is costly: videotoolbox by default on macOS,
         * none elsewhere (defaultMainHwaccel); cuda decodes on an NVIDIA GPU (NVDEC).
         */
        main_hwaccel: hwaccelValue.optional(),
        /** The main stream pass normally needs CoreML or CUDA; true also runs it on the CPU (tests). */
        main_on_cpu: z.boolean().default(false),
        /**
         * Bark detection: yamnet scores audio with the model file below; tone hears only the
         * fake camera's synthetic barks (a marker tone at audio_marker_hz; tests).
         */
        audio_tagger: z.enum(["yamnet", "tone"]).default("yamnet"),
        /** Defaults to <data_dir>/models/yamnet.onnx. A missing file: audio state no_model. */
        audio_model: pathValue.optional(),
        audio_model_sha256: sha256.default(YAMNET_SHA256),
        /** Optional bark head trained with tools/bark-head (JSON); set with its sha256. */
        audio_head: pathValue.nullable().default(null),
        audio_head_sha256: sha256.nullable().default(null),
        /** The tone tagger's marker frequency. */
        audio_marker_hz: z.number().min(100).max(7000).default(1000),
        /**
         * Dog identity embeddings: dinov2 embeds crops with the model file below (a missing file:
         * embed state no_model); fake derives colour features (tests); off: no embeddings.
         */
        embedder: z.enum(["dinov2", "fake", "off"]).default("dinov2"),
        /** Defaults to <data_dir>/models/dinov2-s.onnx. */
        embed_model: pathValue.optional(),
        embed_model_sha256: sha256.default(DINOV2_S_SHA256),
        /**
         * The embedder's and pose model's execution provider: cpu, auto (CoreML where available)
         * or cuda (falls back to the CPU, with the reason on the Health page, when CUDA fails).
         */
        embed_ep: z.enum(["cpu", "auto", "cuda"]).default("cpu"),
        /** Optional posture head trained with tools/posture-head (JSON); set with its sha256. */
        posture_head: pathValue.nullable().default(null),
        posture_head_sha256: sha256.nullable().default(null),
        /**
         * Pose keypoints (phase 6): rtmpose runs RTMPose-m AP-10K on every embedded crop (a missing
         * file: pose state no_model; another hash: wrong_model); fake derives keypoints from the box
         * (tests); off: no poses. Embeddings continue in every case.
         */
        pose: z.enum(["rtmpose", "fake", "off"]).default("rtmpose"),
        /** Defaults to <data_dir>/models/rtmpose-m-ap10k.onnx. */
        pose_model: pathValue.optional(),
        /** The daemon refuses a pose model with another hash (pose state wrong_model). */
        pose_model_sha256: sha256.default(RTMPOSE_M_AP10K_SHA256),
        /** Optional behaviour head trained with tools/behaviour-head (JSON); set with its sha256. */
        behaviour_head: pathValue.nullable().default(null),
        behaviour_head_sha256: sha256.nullable().default(null),
        /**
         * The CUDA runtime of a dd-daemon built with the cuda feature (Linux, NVIDIA):
         * deploy/linux/install.sh --cuda-libs installs the pinned CUDA 12 ONNX Runtime and the
         * CUDA/cuDNN libraries (tools/fetch-cuda) into lib_dir. Ignored by other builds.
         */
        cuda: z
          .strictObject({
            /** Defaults to <data_dir>/lib/cuda. */
            lib_dir: pathValue.optional(),
            device_id: z.number().int().min(0).max(15).default(0),
            /**
             * Arena cap of each CUDA session in MiB (detector, embedder, pose model, audio tagger
             * each have one; cuDNN workspaces and the CUDA context come on top).
             */
            mem_limit_mb: z.number().int().min(64).max(65536).default(DEFAULT_CUDA_MEM_LIMIT_MB),
          })
          .prefault({}),
      })
      .prefault({}),
    /**
     * The local VLM server (phase 6): llama.cpp llama-server, always bound to 127.0.0.1 on a free
     * port with a per-start key; it never downloads anything. Whether it runs at all is the vlm
     * runtime setting (off by default).
     */
    vlm: z
      .strictObject({
        /** Defaults to <data_dir>/bin/llama-server. */
        server_binary: executable.optional(),
        /** GGUF model and its multimodal projector; default under <data_dir>/models/vlm/. */
        model: pathValue.optional(),
        mmproj: pathValue.optional(),
        /**
         * The files' hashes (models/MODELS.md); default the pinned Qwen3-VL-2B files that
         * deploy/install.sh installs. null: state no_model until set.
         */
        model_sha256: sha256.nullable().default(QWEN3_VL_2B_Q4_K_M_SHA256),
        mmproj_sha256: sha256.nullable().default(QWEN3_VL_2B_MMPROJ_F16_SHA256),
        /** Shown with every caption. */
        model_name: z
          .string()
          .regex(/^[A-Za-z0-9._-]{1,100}$/, "must be 1-100 letters, digits, . _ or -")
          .default("qwen3-vl-2b-instruct-q4_k_m"),
        threads: z.number().int().min(1).max(32).default(4),
        /** Layers offloaded to the GPU, Metal on macOS, Vulkan on Linux (0: CPU only). */
        gpu_layers: z.number().int().min(0).max(999).default(99),
        ctx_size: z.number().int().min(1024).max(32768).default(4096),
        /**
         * Google Gemini as a caption provider (docs/summaries-design.md section 8). Opt-in in the
         * web settings; the key lives only in its file, never in this yaml.
         */
        gemini: z
          .strictObject({
            /** false: Gemini can never be chosen (state cloud_disabled), whatever the settings. */
            allow: z.boolean().default(true),
            /** Defaults to <data_dir>/secrets/gemini-api-key; must be mode 0600. */
            api_key_file: pathValue.optional(),
            /** Per HTTP call. */
            timeout_s: z.number().int().min(5).max(120).default(30),
          })
          .prefault({}),
      })
      .prefault({}),
    health: z
      .strictObject({
        offline_after_s: seconds.default(60),
        online_after_s: seconds.default(30),
        notify_after_s: seconds.default(120),
      })
      .prefault({}),
    notify: z
      .strictObject({
        ntfy_url: z
          .string()
          .refine(isHttpUrlWithoutCredentials, "must be an http(s) URL without credentials")
          .nullable()
          .default(null),
        ntfy_topic: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,64}$/, "must be 1-64 letters, digits, _ or -")
          .nullable()
          .default(null),
        camera_offline: z.boolean().default(true),
        disk_low: z.boolean().default(true),
        recorder_degraded: z.boolean().default(true),
        // Statistics alerts (phase 5).
        anomalies: z.boolean().default(true),
        long_bark: z.boolean().default(true),
        unknown_animal: z.boolean().default(true),
      })
      .prefault({}),
    stats: z
      .strictObject({
        /** IANA zone of the local stats days; null: the host's zone. */
        timezone: z
          .string()
          .refine(isTimeZone, "must be an IANA time zone like Europe/London")
          .nullable()
          .default(null),
      })
      .prefault({}),
    log_level: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
  })
  .superRefine((config, ctx) => {
    const ports: [path: (string | number)[], name: string, value: number | undefined][] = [
      [["http", "port"], "http.port", config.http.port],
      [["go2rtc", "api_port"], "go2rtc.api_port", config.go2rtc.api_port],
      [["go2rtc", "rtsp_port"], "go2rtc.rtsp_port", config.go2rtc.rtsp_port],
      [
        ["go2rtc", "webrtc_listen"],
        "go2rtc.webrtc_listen",
        splitHostPort(config.go2rtc.webrtc_listen)?.port,
      ],
      [["analytics", "port"], "analytics.port", config.analytics.port],
    ];
    ports.forEach(([path, , value], i) => {
      const clash = ports.slice(0, i).find(([, , other]) => other === value);
      if (clash && value !== undefined) {
        ctx.addIssue({ code: "custom", path, message: `port clashes with ${clash[1]}` });
      }
    });
    if ((config.notify.ntfy_url === null) !== (config.notify.ntfy_topic === null)) {
      ctx.addIssue({
        code: "custom",
        path: ["notify"],
        message: "ntfy_url and ntfy_topic must be set together",
      });
    }
    if ((config.analytics.audio_head === null) !== (config.analytics.audio_head_sha256 === null)) {
      ctx.addIssue({
        code: "custom",
        path: ["analytics", "audio_head"],
        message: "audio_head and audio_head_sha256 must be set together",
      });
    }
    if (
      (config.analytics.posture_head === null) !==
      (config.analytics.posture_head_sha256 === null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["analytics", "posture_head"],
        message: "posture_head and posture_head_sha256 must be set together",
      });
    }
    if (
      (config.analytics.behaviour_head === null) !==
      (config.analytics.behaviour_head_sha256 === null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["analytics", "behaviour_head"],
        message: "behaviour_head and behaviour_head_sha256 must be set together",
      });
    }
    if (config.analytics.active_fps < config.analytics.idle_fps) {
      ctx.addIssue({
        code: "custom",
        path: ["analytics", "active_fps"],
        message: "must be at least idle_fps",
      });
    }
  });

type RawServerConfig = z.output<typeof serverConfigSchema>;

/**
 * Validated server config with every path absolute (~ expanded) and go2rtc.binary, ffmpeg.*,
 * analytics.main_hwaccel, analytics.binary, analytics.model, analytics.audio_model, analytics.embed_model,
 * analytics.pose_model, vlm.server_binary / model / mmproj and vlm.gemini.api_key_file filled in.
 */
export type ServerConfig = RawServerConfig & {
  go2rtc: RawServerConfig["go2rtc"] & { binary: string };
  ffmpeg: { ffmpeg: string; ffprobe: string };
  analytics: RawServerConfig["analytics"] & {
    main_hwaccel: Hwaccel;
    binary: string;
    model: string;
    audio_model: string;
    embed_model: string;
    pose_model: string;
    cuda: RawServerConfig["analytics"]["cuda"] & { lib_dir: string };
  };
  vlm: RawServerConfig["vlm"] & {
    server_binary: string;
    model: string;
    mmproj: string;
    gemini: RawServerConfig["vlm"]["gemini"] & { api_key_file: string };
  };
};

export class ServerConfigError extends Error {
  override name = "ServerConfigError";
}

export interface ParseServerConfigOptions {
  /** Relative paths are resolved against this directory (the config file's directory). */
  baseDir: string;
  /** Name used in error messages. */
  source?: string;
  /** Home directory for ~ (default: os.homedir()). */
  homeDir?: string;
  /** Picks the platform defaults (ffmpeg paths, main_hwaccel); default: process.platform. */
  platform?: string;
}

function expandPath(value: string, baseDir: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return resolve(baseDir, value);
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Resolve the config path: explicit argument, then $DOGGODASH_SERVER_CONFIG, then the default. */
export function resolveServerConfigPath(path?: string): string {
  return path ?? process.env[SERVER_CONFIG_ENV] ?? DEFAULT_SERVER_CONFIG_PATH;
}

/** Parse and validate config text. Error messages never echo values. */
export function parseServerConfig(text: string, options: ParseServerConfigOptions): ServerConfig {
  const source = options.source ?? "server config";
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    // YAML errors quote the offending source line: report the position only.
    if (err instanceof YAMLParseError) {
      const at = err.linePos?.[0];
      const where = at ? ` at line ${at.line}, column ${at.col}` : "";
      throw new ServerConfigError(`${source}: invalid YAML${where} (${err.code})`);
    }
    throw new ServerConfigError(`${source}: invalid YAML`);
  }
  const result = serverConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new ServerConfigError(`${source} is invalid:\n${issues}`);
  }

  const config = result.data;
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const path = (value: string) => expandPath(value, options.baseDir, home);
  // A bare executable name stays as is and is looked up in PATH; write ./name for a local file.
  const exe = (value: string) =>
    value.includes("/") || value.startsWith("~") ? path(value) : value;

  const dataDir = path(config.data_dir);
  const recordingsDir = path(config.recordings.dir);
  const mount =
    config.recordings.require_mount === null ? null : path(config.recordings.require_mount);
  if (mount !== null && !isInside(recordingsDir, mount)) {
    throw new ServerConfigError(
      `${source} is invalid:\n  - recordings.dir: must be inside recordings.require_mount`,
    );
  }
  return {
    ...config,
    data_dir: dataDir,
    recordings: { ...config.recordings, dir: recordingsDir, require_mount: mount },
    go2rtc: {
      ...config.go2rtc,
      binary:
        config.go2rtc.binary === undefined
          ? join(dataDir, "bin", "go2rtc")
          : exe(config.go2rtc.binary),
    },
    ffmpeg: {
      ffmpeg: exe(config.ffmpeg.ffmpeg ?? join(defaultFfmpegDir(platform), "ffmpeg")),
      ffprobe: exe(config.ffmpeg.ffprobe ?? join(defaultFfmpegDir(platform), "ffprobe")),
    },
    analytics: {
      ...config.analytics,
      main_hwaccel: config.analytics.main_hwaccel ?? defaultMainHwaccel(platform),
      binary:
        config.analytics.binary === undefined
          ? join(dataDir, "bin", "dd-daemon")
          : exe(config.analytics.binary),
      model:
        config.analytics.model === undefined
          ? join(dataDir, "models", "rfdetr-n.onnx")
          : path(config.analytics.model),
      audio_model:
        config.analytics.audio_model === undefined
          ? join(dataDir, "models", "yamnet.onnx")
          : path(config.analytics.audio_model),
      audio_head: config.analytics.audio_head === null ? null : path(config.analytics.audio_head),
      embed_model:
        config.analytics.embed_model === undefined
          ? join(dataDir, "models", "dinov2-s.onnx")
          : path(config.analytics.embed_model),
      posture_head:
        config.analytics.posture_head === null ? null : path(config.analytics.posture_head),
      pose_model:
        config.analytics.pose_model === undefined
          ? join(dataDir, "models", RTMPOSE_MODEL_FILE)
          : path(config.analytics.pose_model),
      behaviour_head:
        config.analytics.behaviour_head === null ? null : path(config.analytics.behaviour_head),
      cuda: {
        ...config.analytics.cuda,
        lib_dir:
          config.analytics.cuda.lib_dir === undefined
            ? join(dataDir, "lib", "cuda")
            : path(config.analytics.cuda.lib_dir),
      },
    },
    vlm: {
      ...config.vlm,
      server_binary:
        config.vlm.server_binary === undefined
          ? join(dataDir, "bin", "llama-server")
          : exe(config.vlm.server_binary),
      model:
        config.vlm.model === undefined
          ? join(dataDir, "models", VLM_MODEL_FILE)
          : path(config.vlm.model),
      mmproj:
        config.vlm.mmproj === undefined
          ? join(dataDir, "models", VLM_MMPROJ_FILE)
          : path(config.vlm.mmproj),
      gemini: {
        ...config.vlm.gemini,
        api_key_file:
          config.vlm.gemini.api_key_file === undefined
            ? join(dataDir, GEMINI_KEY_FILE)
            : path(config.vlm.gemini.api_key_file),
      },
    },
  };
}

/** Load the server config; relative paths in it are relative to the file. */
export function loadServerConfig(path?: string): ServerConfig {
  const file = resolve(resolveServerConfigPath(path));
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ServerConfigError(
        `server config not found at ${file}. Copy ${EXAMPLE_SERVER_CONFIG_PATH} to ` +
          `config/server.local.yaml (or set ${SERVER_CONFIG_ENV}) and adjust it.`,
      );
    }
    throw err;
  }
  return parseServerConfig(text, { baseDir: dirname(file), source: file });
}

export interface ServerDataPaths {
  dataDir: string;
  dbFile: string;
  backupsDir: string;
  /** Pidfiles, the generated go2rtc.yaml, the setup token. */
  runDir: string;
  exportsDir: string;
  binDir: string;
  /** Model files; the default analytics.model lives here. */
  modelsDir: string;
  /** dd-daemon state: spool/ and coreml-cache/ below. */
  analyticsDir: string;
  /** The daemon's outbox of unacknowledged messages. */
  analyticsSpoolDir: string;
  /** Compiled CoreML models (per model hash and ort version subdirectory). */
  coremlCacheDir: string;
  /** Track thumbnails, <camera>/<YYYY-MM-DD>/<uuid>.jpg. */
  thumbnailsDir: string;
  /** Identity crops written by the daemon, <camera>/<YYYY-MM-DD>/<embedding uuid>.jpg. */
  cropsDir: string;
  /** Scratch files, e.g. vlm/ (frames sent to the VLM, deleted after each call). */
  tmpDir: string;
  vlmTmpDir: string;
  /** Secret files such as the Gemini API key (vlm.gemini.api_key_file default). */
  secretsDir: string;
}

/**
 * Fixed layout under data_dir. Logs are not here: launchd's plist points DOGGODASH_LOG_FILE at
 * ~/Library/Logs/DoggoDash (newsyslog cannot rotate paths with a space).
 */
export function serverDataPaths(config: ServerConfig): ServerDataPaths {
  const dataDir = config.data_dir;
  return {
    dataDir,
    dbFile: join(dataDir, "db", "doggodash.sqlite"),
    backupsDir: join(dataDir, "backups"),
    runDir: join(dataDir, "run"),
    exportsDir: join(dataDir, "exports"),
    binDir: join(dataDir, "bin"),
    modelsDir: join(dataDir, "models"),
    analyticsDir: join(dataDir, "analytics"),
    analyticsSpoolDir: join(dataDir, "analytics", "spool"),
    coremlCacheDir: join(dataDir, "analytics", "coreml-cache"),
    thumbnailsDir: join(dataDir, "thumbnails"),
    cropsDir: join(dataDir, "analytics", "crops"),
    tmpDir: join(dataDir, "tmp"),
    vlmTmpDir: join(dataDir, "tmp", "vlm"),
    secretsDir: join(dataDir, "secrets"),
  };
}

/**
 * The yaml layer of the runtime settings (settings rows override it). `platform` picks the default
 * caption provider (local on macOS arm64 and Linux x64, off elsewhere; apps/server
 * vlm/platform.ts); without it the local VLM counts as unsupported.
 */
export function settingsFromServerConfig(
  config: ServerConfig,
  platform: VlmPlatform = { localSupported: false },
): Settings {
  return {
    retentionDays: config.recordings.retention_days,
    minFreeGib: config.recordings.min_free_gib,
    minFreePercent: config.recordings.min_free_percent,
    notify: {
      cameraOffline: config.notify.camera_offline,
      diskLow: config.notify.disk_low,
      recorderDegraded: config.notify.recorder_degraded,
      anomalies: config.notify.anomalies,
      longBark: config.notify.long_bark,
      unknownAnimal: config.notify.unknown_animal,
      // The evening digest has no yaml key: off until turned on in the settings.
      dailyDigest: false,
    },
    analytics: defaultAnalyticsSettings(config.recordings.event_retention_days),
    stats: defaultStatsSettings(),
    // null: follow retentionDays (pre-phase-6 behaviour); see resolveRetentionSettings.
    retention: null,
    vlm: defaultVlmSettings(platform),
  };
}

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defaultBehaviourSettings,
  defaultIdentitySettings,
  defaultStatsSettings,
  defaultVlmSettings,
  loadServerConfig,
  parseCameraConfig,
  parseServerConfig,
  QWEN3_VL_2B_MMPROJ_F16_SHA256,
  QWEN3_VL_2B_Q4_K_M_SHA256,
  RTMPOSE_M_AP10K_SHA256,
  resolveServerConfigPath,
  SERVER_CONFIG_ENV,
  ServerConfigError,
  serverDataPaths,
  settingsFromServerConfig,
} from "../src/index.js";
import {
  DEFAULT_CUDA_MEM_LIMIT_MB,
  DINOV2_S_SHA256,
  RFDETR_N_SHA256,
  YAMNET_SHA256,
} from "../src/server-config.js";

const CONFIG_DIR = fileURLToPath(new URL("../../../config/", import.meta.url));
const read = (name: string) => readFileSync(join(CONFIG_DIR, name), "utf8");
const BASE = "/srv/doggodash/config";
const HOME = "/Users/someone";
// The macOS defaults (ffmpeg paths, main_hwaccel) on every CI host; Linux ones are tested below.
const parse = (text: string, platform = "darwin") =>
  parseServerConfig(text, { baseDir: BASE, homeDir: HOME, platform });
const MINIMAL = "version: 1\nrecordings:\n  dir: /Volumes/Footage/rec\n";

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return String(err);
  }
  throw new Error("expected an error");
}

describe("parseServerConfig", () => {
  it("accepts the committed example", () => {
    const config = parse(read("server.example.yaml"));
    expect(config.data_dir).toBe(`${HOME}/Library/Application Support/DoggoDash`);
    expect(config.recordings.require_mount).toBe("/Volumes/DoggoDash");
    expect(config.go2rtc.webrtc_listen).toBe(":8555");
    expect(config.go2rtc.webrtc_candidates).toEqual([]);
    expect(config.notify.ntfy_url).toBeNull();
  });

  it("example values equal the defaults", () => {
    const example = parse(read("server.example.yaml"));
    const minimal = parse(
      "version: 1\nrecordings:\n  dir: /Volumes/DoggoDash/recordings\n" +
        "  require_mount: /Volumes/DoggoDash\n",
    );
    expect(minimal).toEqual(example);
  });

  it("accepts the committed dev config, everything under <repo>/.dev-data", () => {
    const config = parseServerConfig(read("server.dev.yaml"), { baseDir: CONFIG_DIR });
    const devData = fileURLToPath(new URL("../../../.dev-data", import.meta.url));
    expect(config.data_dir).toBe(devData);
    expect(config.recordings.dir).toBe(join(devData, "recordings"));
    expect(config.go2rtc.binary).toBe(join(devData, "bin", "go2rtc"));
    expect(config.http.host).toBe("127.0.0.1");
    expect(config.ffmpeg).toEqual({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
    expect(config.analytics).toMatchObject({
      enabled: true,
      binary: repo("target/debug/dd-daemon"),
      model: repo("models/rfdetr-n.onnx"),
      port: 21986,
    });
  });

  it("the committed dev cameras parse and point at the fake camera on loopback", () => {
    const cams = parseCameraConfig(read("cameras.dev.yaml")).cameras;
    expect(cams.map((c) => c.id)).toEqual(["fake-1", "fake-2"]);
    expect(cams.every((c) => c.host === "127.0.0.1" && c.rtsp.port === 18554)).toBe(true);
    expect(cams.map((c) => c.onvif.port)).toEqual([12020, 12021]);
  });

  it("applies defaults", () => {
    const config = parse(MINIMAL);
    expect(config).toMatchObject({
      data_dir: `${HOME}/Library/Application Support/DoggoDash`,
      recordings: {
        dir: "/Volumes/Footage/rec",
        require_mount: null,
        segment_seconds: 60,
        retention_days: 14,
        event_retention_days: 90,
        min_free_gib: 100,
        min_free_percent: 10,
        guard_min_age_hours: 24,
        audio: { bitrate_kbps: 64, sample_rate: 16000 },
      },
      http: {
        host: "0.0.0.0",
        port: 8080,
        allowed_clients: ["loopback", "private", "tailscale"],
        trust_proxy_loopback: true,
        public_origins: [],
      },
      go2rtc: {
        binary: `${HOME}/Library/Application Support/DoggoDash/bin/go2rtc`,
        api_port: 1984,
        rtsp_port: 8554,
        webrtc_listen: ":8555",
        webrtc_candidates: [],
      },
      ffmpeg: { ffmpeg: "/opt/homebrew/bin/ffmpeg", ffprobe: "/opt/homebrew/bin/ffprobe" },
      analytics: {
        enabled: true,
        binary: `${HOME}/Library/Application Support/DoggoDash/bin/dd-daemon`,
        port: 1986,
        model: `${HOME}/Library/Application Support/DoggoDash/models/rfdetr-n.onnx`,
        model_sha256: RFDETR_N_SHA256,
        execution_provider: "auto",
        hwaccel: "none",
        idle_fps: 5,
        active_fps: 10,
        tile_fps: 1,
        crop_fps: 5,
        main_hwaccel: "videotoolbox",
        main_on_cpu: false,
        audio_tagger: "yamnet",
        audio_model: `${HOME}/Library/Application Support/DoggoDash/models/yamnet.onnx`,
        audio_model_sha256: YAMNET_SHA256,
        audio_head: null,
        audio_head_sha256: null,
        audio_marker_hz: 1000,
      },
      health: { offline_after_s: 60, online_after_s: 30, notify_after_s: 120 },
      notify: {
        ntfy_url: null,
        ntfy_topic: null,
        camera_offline: true,
        disk_low: true,
        recorder_degraded: true,
        anomalies: true,
        long_bark: true,
        unknown_animal: true,
      },
      stats: { timezone: null },
      log_level: "info",
    });
  });

  it("does not share default arrays between parses", () => {
    const a = parse(MINIMAL);
    a.http.allowed_clients.pop();
    a.go2rtc.webrtc_candidates.push("192.0.2.1:8555");
    const b = parse(MINIMAL);
    expect(b.http.allowed_clients).toHaveLength(3);
    expect(b.go2rtc.webrtc_candidates).toEqual([]);
  });

  it("expands ~ and resolves relative paths against the config directory", () => {
    const config = parse(`version: 1
data_dir: ~/dd
recordings: { dir: ../footage/rec, require_mount: ../footage }
go2rtc: { binary: ./bin/go2rtc }
ffmpeg: { ffmpeg: ~/bin/ffmpeg, ffprobe: ffprobe }
`);
    expect(config.data_dir).toBe(`${HOME}/dd`);
    expect(config.recordings.dir).toBe("/srv/doggodash/footage/rec");
    expect(config.recordings.require_mount).toBe("/srv/doggodash/footage");
    expect(config.go2rtc.binary).toBe(`${BASE}/bin/go2rtc`);
    expect(config.ffmpeg.ffmpeg).toBe(`${HOME}/bin/ffmpeg`);
    expect(config.ffmpeg.ffprobe).toBe("ffprobe"); // bare name: PATH lookup
    expect(parse("version: 1\ndata_dir: '~'\nrecordings: { dir: r }\n").data_dir).toBe(HOME);
  });

  it("defaults the go2rtc binary to <data_dir>/bin/go2rtc", () => {
    const config = parse("version: 1\ndata_dir: /data/dd\nrecordings: { dir: /data/rec }\n");
    expect(config.go2rtc.binary).toBe("/data/dd/bin/go2rtc");
  });

  it("defaults the analytics binary and model under data_dir and resolves given paths", () => {
    const defaults = parse("version: 1\ndata_dir: /data/dd\nrecordings: { dir: /data/rec }\n");
    expect(defaults.analytics.binary).toBe("/data/dd/bin/dd-daemon");
    expect(defaults.analytics.model).toBe("/data/dd/models/rfdetr-n.onnx");
    const given = parse(`${MINIMAL}analytics: { binary: dd-daemon, model: ./m/n.onnx }\n`);
    expect(given.analytics.binary).toBe("dd-daemon"); // bare name: PATH lookup
    expect(given.analytics.model).toBe(`${BASE}/m/n.onnx`);
    const home = parse(`${MINIMAL}analytics: { binary: ~/bin/dd-daemon, model: ~/n.onnx }\n`);
    expect(home.analytics.binary).toBe(`${HOME}/bin/dd-daemon`);
    expect(home.analytics.model).toBe(`${HOME}/n.onnx`);
  });

  it("the default model hash is RF-DETR N's in models/MODELS.md", () => {
    const models = readFileSync(new URL("../../../models/MODELS.md", import.meta.url), "utf8");
    const section = models.slice(models.indexOf("### RF-DETR N"), models.indexOf("### RF-DETR S"));
    expect(section).toContain("`models/rfdetr-n.onnx`");
    expect(section).toContain(`\`${RFDETR_N_SHA256}\``);
  });

  it("the default audio model hash is YAMNet's in models/MODELS.md", () => {
    const models = readFileSync(new URL("../../../models/MODELS.md", import.meta.url), "utf8");
    const section = models.slice(models.indexOf("### YAMNet"));
    expect(section).toContain("`models/yamnet.onnx`");
    expect(section).toContain(`\`${YAMNET_SHA256}\``);
  });

  it("the default embedding model hash is DINOv2-S's in models/MODELS.md", () => {
    const models = readFileSync(new URL("../../../models/MODELS.md", import.meta.url), "utf8");
    const section = models.slice(models.indexOf("### DINOv2-S"));
    expect(section).toContain("`models/dinov2-s.onnx`");
    expect(section).toContain(`\`${DINOV2_S_SHA256}\``);
  });

  it("defaults the embedder under data_dir and resolves the identity paths", () => {
    const defaults = parse("version: 1\ndata_dir: /data/dd\nrecordings: { dir: /data/rec }\n");
    expect(defaults.analytics).toMatchObject({
      embedder: "dinov2",
      embed_model: "/data/dd/models/dinov2-s.onnx",
      embed_model_sha256: DINOV2_S_SHA256,
      embed_ep: "cpu",
      posture_head: null,
      posture_head_sha256: null,
    });
    const head = "c".repeat(64);
    const given = parse(
      `${MINIMAL}analytics: { embedder: fake, embed_ep: auto, embed_model: ./m/d.onnx, posture_head: ~/p.json, posture_head_sha256: "${head}" }\n`,
    );
    expect(given.analytics).toMatchObject({
      embedder: "fake",
      embed_ep: "auto",
      embed_model: `${BASE}/m/d.onnx`,
      posture_head: `${HOME}/p.json`,
      posture_head_sha256: head,
    });
  });

  it("rejects a bad identity config", () => {
    expect(() =>
      parse(`${MINIMAL}analytics: { posture_head_sha256: "${"d".repeat(64)}" }\n`),
    ).toThrow(/analytics\.posture_head: posture_head and posture_head_sha256 must be set together/);
    expect(() => parse(`${MINIMAL}analytics: { embedder: clip }\n`)).toThrow(/analytics\.embedder/);
    expect(() => parse(`${MINIMAL}analytics: { embed_ep: coreml }\n`)).toThrow(
      /analytics\.embed_ep/,
    );
    expect(() => parse(`${MINIMAL}analytics: { embed_model_sha256: "ABC" }\n`)).toThrow(
      /analytics\.embed_model_sha256: must be 64 lowercase hex digits/,
    );
  });

  it("defaults the audio model under data_dir and resolves the audio paths", () => {
    const defaults = parse("version: 1\ndata_dir: /data/dd\nrecordings: { dir: /data/rec }\n");
    expect(defaults.analytics).toMatchObject({
      audio_tagger: "yamnet",
      audio_model: "/data/dd/models/yamnet.onnx",
      audio_model_sha256: YAMNET_SHA256,
      audio_head: null,
      audio_head_sha256: null,
    });
    const head = "a".repeat(64);
    const given = parse(
      `${MINIMAL}analytics: { audio_model: ./m/y.onnx, audio_head: ~/head.json, audio_head_sha256: "${head}" }\n`,
    );
    expect(given.analytics.audio_model).toBe(`${BASE}/m/y.onnx`);
    expect(given.analytics.audio_head).toBe(`${HOME}/head.json`);
    expect(given.analytics.audio_head_sha256).toBe(head);
    const tone = parse(`${MINIMAL}analytics: { audio_tagger: tone, audio_marker_hz: 1500 }\n`);
    expect(tone.analytics).toMatchObject({ audio_tagger: "tone", audio_marker_hz: 1500 });
  });

  it("rejects a bad audio config", () => {
    expect(() => parse(`${MINIMAL}analytics: { audio_head: ./h.json }\n`)).toThrow(
      /analytics\.audio_head: audio_head and audio_head_sha256 must be set together/,
    );
    expect(() => parse(`${MINIMAL}analytics: { audio_tagger: panns }\n`)).toThrow(
      /analytics\.audio_tagger/,
    );
    expect(() => parse(`${MINIMAL}analytics: { audio_marker_hz: 50 }\n`)).toThrow(
      /analytics\.audio_marker_hz/,
    );
    expect(() => parse(`${MINIMAL}analytics: { audio_model_sha256: "ABC" }\n`)).toThrow(
      /analytics\.audio_model_sha256: must be 64 lowercase hex digits/,
    );
  });

  it("picks the platform defaults: Homebrew ffmpeg and videotoolbox on macOS only", () => {
    const mac = parse(MINIMAL, "darwin");
    expect(mac.ffmpeg).toEqual({
      ffmpeg: "/opt/homebrew/bin/ffmpeg",
      ffprobe: "/opt/homebrew/bin/ffprobe",
    });
    expect(mac.analytics.main_hwaccel).toBe("videotoolbox");
    const linux = parse(MINIMAL, "linux");
    expect(linux.ffmpeg).toEqual({ ffmpeg: "/usr/bin/ffmpeg", ffprobe: "/usr/bin/ffprobe" });
    expect(linux.analytics.main_hwaccel).toBe("none");
    expect(linux.analytics.hwaccel).toBe("none");
    expect(linux.analytics.execution_provider).toBe("auto");
    // Set explicitly, the platform does not matter; cuda is NVDEC on Linux.
    const cuda = parse(
      `${MINIMAL}ffmpeg: { ffmpeg: ffmpeg }\nanalytics: { hwaccel: cuda, main_hwaccel: cuda }\n`,
      "linux",
    );
    expect(cuda.ffmpeg.ffmpeg).toBe("ffmpeg");
    expect(cuda.ffmpeg.ffprobe).toBe("/usr/bin/ffprobe");
    expect(cuda.analytics).toMatchObject({ hwaccel: "cuda", main_hwaccel: "cuda" });
    expect(
      parse(`${MINIMAL}analytics: { main_hwaccel: videotoolbox }\n`, "linux").analytics,
    ).toMatchObject({ main_hwaccel: "videotoolbox" });
  });

  it("takes CUDA for the detector and the embedder, with the runtime under data_dir", () => {
    const defaults = parse("version: 1\ndata_dir: /data/dd\nrecordings: { dir: /data/rec }\n");
    expect(defaults.analytics.cuda).toEqual({
      lib_dir: "/data/dd/lib/cuda",
      device_id: 0,
      mem_limit_mb: DEFAULT_CUDA_MEM_LIMIT_MB,
    });
    const cuda = parse(
      `${MINIMAL}analytics:\n  execution_provider: cuda\n  embed_ep: cuda\n  cuda: { lib_dir: ~/cuda, device_id: 1, mem_limit_mb: 2560 }\n`,
      "linux",
    );
    expect(cuda.analytics).toMatchObject({
      execution_provider: "cuda",
      embed_ep: "cuda",
      cuda: { lib_dir: `${HOME}/cuda`, device_id: 1, mem_limit_mb: 2560 },
    });
    for (const bad of [
      "cuda: { mem_limit_mb: 32 }",
      "cuda: { device_id: -1 }",
      "cuda: { gpu: 0 }",
      "execution_provider: tensorrt",
    ]) {
      expect(() => parse(`${MINIMAL}analytics: { ${bad} }\n`), bad).toThrow(/analytics\./);
    }
  });

  it("accepts the analytics options", () => {
    const config = parse(`${MINIMAL}analytics:
  enabled: false
  execution_provider: cpu
  hwaccel: videotoolbox
  idle_fps: 2.5
  active_fps: 2.5
  model_sha256: "${"0".repeat(64)}"
  tile_fps: 0.5
  crop_fps: 2.5
  main_hwaccel: none
  main_on_cpu: true
`);
    expect(config.analytics).toMatchObject({
      enabled: false,
      execution_provider: "cpu",
      hwaccel: "videotoolbox",
      idle_fps: 2.5,
      active_fps: 2.5,
      model_sha256: "0".repeat(64),
      tile_fps: 0.5,
      crop_fps: 2.5,
      main_hwaccel: "none",
      main_on_cpu: true,
    });
    for (const tile_fps of [0, 0.5, 1, 2]) {
      expect(parse(`${MINIMAL}analytics: { tile_fps: ${tile_fps} }\n`).analytics.tile_fps).toBe(
        tile_fps,
      );
    }
    for (const crop_fps of [2, 2.5, 5]) {
      expect(parse(`${MINIMAL}analytics: { crop_fps: ${crop_fps} }\n`).analytics.crop_fps).toBe(
        crop_fps,
      );
    }
  });

  it("rejects ~user paths", () => {
    expect(() => parse("version: 1\nrecordings: { dir: ~other/rec }\n")).toThrow(
      /recordings\.dir: only ~ and ~\/ are expanded/,
    );
  });

  it("requires recordings.dir and version 1", () => {
    expect(() => parse("version: 1\n")).toThrow(/recordings/);
    expect(() => parse("version: 2\nrecordings: { dir: r }\n")).toThrow(/version/);
    expect(() => parse("")).toThrow(ServerConfigError);
  });

  it("rejects unknown keys at every level", () => {
    expect(() => parse(`${MINIMAL}extra: true\n`)).toThrow(/Unrecognized key/);
    expect(() => parse(`${MINIMAL}  typo_days: 3\n`)).toThrow(/recordings: Unrecognized key/);
    expect(() => parse(`${MINIMAL}http: { prot: 80 }\n`)).toThrow(/http: Unrecognized key/);
    expect(() => parse(`${MINIMAL}go2rtc: { webrtc_port: 8555 }\n`)).toThrow(/go2rtc/);
    expect(() => parse(`${MINIMAL}notify: { ntfy_token: x }\n`)).toThrow(/notify/);
    expect(() => parse(`${MINIMAL}analytics: { token: x }\n`)).toThrow(/analytics/);
  });

  it.each([
    ["recordings: { dir: r, segment_seconds: 1 }", "recordings.segment_seconds"],
    ["recordings: { dir: r, retention_days: 0 }", "recordings.retention_days"],
    ["recordings: { dir: r, retention_days: 366 }", "recordings.retention_days"],
    ["recordings: { dir: r, min_free_percent: 95 }", "recordings.min_free_percent"],
    ["recordings: { dir: r, min_free_percent: 51 }", "recordings.min_free_percent"],
    ["recordings: { dir: r, min_free_gib: 1000000 }", "recordings.min_free_gib"],
    ["recordings: { dir: r, guard_min_age_hours: -1 }", "recordings.guard_min_age_hours"],
    ["recordings: { dir: r, audio: { sample_rate: 12345 } }", "recordings.audio.sample_rate"],
    ["recordings: { dir: r }\nhttp: { port: 70000 }", "http.port"],
    ["recordings: { dir: r }\nhttp: { host: example.org }", "http.host"],
    ["recordings: { dir: r }\nhttp: { allowed_clients: [] }", "http.allowed_clients"],
    ["recordings: { dir: r }\nhttp: { allowed_clients: [anywhere] }", "http.allowed_clients.0"],
    ["recordings: { dir: r }\nhttp: { allowed_clients: [private, private] }", "allowed_clients"],
    ['recordings: { dir: r }\nhttp: { public_origins: ["https://h.example/"] }', "public_origins"],
    ['recordings: { dir: r }\ngo2rtc: { webrtc_listen: "8555" }', "go2rtc.webrtc_listen"],
    ['recordings: { dir: r }\ngo2rtc: { webrtc_listen: "host.lan:8555" }', "webrtc_listen"],
    ['recordings: { dir: r }\ngo2rtc: { webrtc_candidates: [":8555"] }', "webrtc_candidates.0"],
    ['recordings: { dir: r }\ngo2rtc: { webrtc_candidates: ["stun:8555"] }', "webrtc_candidates"],
    ["recordings: { dir: r }\nhealth: { offline_after_s: 0 }", "health.offline_after_s"],
    ["recordings: { dir: r }\nlog_level: loud", "log_level"],
    ["recordings: { dir: r }\nanalytics: { enabled: 1 }", "analytics.enabled"],
    ["recordings: { dir: r }\nanalytics: { port: 0 }", "analytics.port"],
    ["recordings: { dir: r }\nanalytics: { model_sha256: ABC }", "analytics.model_sha256"],
    [`recordings: { dir: r }\nanalytics: { model_sha256: ${"A".repeat(64)} }`, "model_sha256"],
    ["recordings: { dir: r }\nanalytics: { execution_provider: gpu }", "analytics.execution_pr"],
    ["recordings: { dir: r }\nanalytics: { idle_fps: 3 }", "analytics.idle_fps"],
    ["recordings: { dir: r }\nanalytics: { active_fps: 20 }", "analytics.active_fps"],
    ["recordings: { dir: r }\nanalytics: { idle_fps: 10, active_fps: 5 }", "analytics.active_fps"],
    ["recordings: { dir: r }\nanalytics: { tile_fps: 5 }", "analytics.tile_fps"],
    ["recordings: { dir: r }\nanalytics: { tile_fps: -1 }", "analytics.tile_fps"],
    ["recordings: { dir: r }\nanalytics: { crop_fps: 0 }", "analytics.crop_fps"],
    ["recordings: { dir: r }\nanalytics: { crop_fps: 10 }", "analytics.crop_fps"],
    ["recordings: { dir: r }\nanalytics: { main_hwaccel: vaapi }", "analytics.main_hwaccel"],
    ["recordings: { dir: r }\nanalytics: { hwaccel: vaapi }", "analytics.hwaccel"],
    ["recordings: { dir: r }\nanalytics: { main_on_cpu: 1 }", "analytics.main_on_cpu"],
  ])("rejects %s", (body, path) => {
    expect(errorOf(() => parse(`version: 1\n${body}\n`))).toContain(path);
  });

  it("accepts IPv4, IPv6 and hostname listen addresses and candidates where allowed", () => {
    const config = parse(`version: 1
recordings: { dir: r }
http: { host: "::" }
go2rtc:
  webrtc_listen: "[::1]:9555"
  webrtc_candidates: ["192.0.2.20:8555", "[2001:db8::1]:8555", "mac.example.ts.net:8555"]
`);
    expect(config.http.host).toBe("::");
    expect(config.go2rtc.webrtc_candidates).toHaveLength(3);
    expect(
      parse(`${MINIMAL}go2rtc: { webrtc_listen: "0.0.0.0:8555" }\n`).go2rtc.webrtc_listen,
    ).toBe("0.0.0.0:8555");
  });

  it("rejects clashing ports", () => {
    const message = errorOf(() =>
      parse(`${MINIMAL}http: { port: 1984 }\ngo2rtc: { webrtc_listen: ":8554" }\n`),
    );
    expect(message).toContain("go2rtc.api_port: port clashes with http.port");
    expect(message).toContain("go2rtc.webrtc_listen: port clashes with go2rtc.rtsp_port");
    expect(errorOf(() => parse(`${MINIMAL}analytics: { port: 8080 }\n`))).toContain(
      "analytics.port: port clashes with http.port",
    );
  });

  it("requires ntfy_url and ntfy_topic together, without credentials in the URL", () => {
    expect(() => parse(`${MINIMAL}notify: { ntfy_topic: dd }\n`)).toThrow(
      /notify: ntfy_url and ntfy_topic must be set together/,
    );
    const ok = parse(`${MINIMAL}notify: { ntfy_url: "http://127.0.0.1:2586", ntfy_topic: dd }\n`);
    expect(ok.notify.ntfy_url).toBe("http://127.0.0.1:2586");
    expect(() =>
      parse(`${MINIMAL}notify: { ntfy_url: "https://u:p@ntfy.example", ntfy_topic: dd }\n`),
    ).toThrow(/notify\.ntfy_url/);
  });

  it("accepts an IANA stats timezone and rejects anything else", () => {
    expect(parse(`${MINIMAL}stats: { timezone: Europe/London }\n`).stats.timezone).toBe(
      "Europe/London",
    );
    expect(parse(`${MINIMAL}stats: { timezone: UTC }\n`).stats.timezone).toBe("UTC");
    expect(parse(`${MINIMAL}stats: { timezone: null }\n`).stats.timezone).toBeNull();
    for (const bad of ["Mars/Olympus", '""', "1"]) {
      expect(() => parse(`${MINIMAL}stats: { timezone: ${bad} }\n`)).toThrow(/stats\.timezone/);
    }
    expect(() => parse(`${MINIMAL}stats: { zone: UTC }\n`)).toThrow(/stats/);
  });

  it("requires recordings.dir inside require_mount", () => {
    expect(() =>
      parse("version: 1\nrecordings: { dir: /Volumes/A/rec, require_mount: /Volumes/AB }\n"),
    ).toThrow(/recordings\.dir: must be inside recordings\.require_mount/);
    const same = parse("version: 1\nrecordings: { dir: /Volumes/A, require_mount: /Volumes/A }\n");
    expect(same.recordings.dir).toBe("/Volumes/A");
  });

  it("never echoes values in errors", () => {
    const secret = "s3cretValue";
    const cases = [
      `recordings: { dir: r }\nnotify: { ntfy_url: "ftp://${secret}", ntfy_topic: dd }`,
      `recordings: { dir: r }\nnotify: { ntfy_url: "http://x", ntfy_topic: "${secret}!" }`,
      `recordings: { dir: r }\nlog_level: ${secret}`,
      `recordings: { dir: r }\nhttp: { port: ${secret}, host: ${secret} }`,
      `recordings: { dir: r }\nhttp: { public_origins: ["http://${secret}/x"] }`,
      `recordings: { dir: r }\ngo2rtc: { webrtc_candidates: ["${secret}"] }`,
      `recordings: { dir: "~${secret}" }`,
      `recordings: { dir: r }\nanalytics: { model_sha256: "${secret}" }`,
      `recordings: { dir: r }\nanalytics: { binary: "~${secret}/dd-daemon" }`,
      `recordings: { dir: r }\nstats: { timezone: "Europe/${secret}" }`,
    ];
    for (const body of cases) {
      const message = errorOf(() => parse(`version: 1\n${body}\n`));
      expect(message).toMatch(/is invalid/);
      expect(message).not.toContain(secret);
    }
  });

  it("reports YAML syntax errors without quoting the source", () => {
    const message = errorOf(() => parse('version: 1\nnotify:\n  ntfy_url: "http://s3cr3t\n'));
    expect(message).toMatch(/invalid YAML/);
    expect(message).not.toContain("s3cr3t");
  });
});

describe("phase 6 options", () => {
  it("defaults the pose model, behaviour head and VLM server", () => {
    const config = parse("version: 1\ndata_dir: /d\nrecordings: { dir: /r }\n");
    expect(config.analytics).toMatchObject({
      pose: "rtmpose",
      pose_model: "/d/models/rtmpose-m-ap10k.onnx",
      pose_model_sha256: RTMPOSE_M_AP10K_SHA256,
      behaviour_head: null,
      behaviour_head_sha256: null,
    });
    expect(config.vlm).toEqual({
      server_binary: "/d/bin/llama-server",
      model: "/d/models/vlm/qwen3-vl-2b-instruct-q4_k_m.gguf",
      mmproj: "/d/models/vlm/qwen3-vl-2b-instruct-mmproj-f16.gguf",
      model_sha256: QWEN3_VL_2B_Q4_K_M_SHA256,
      mmproj_sha256: QWEN3_VL_2B_MMPROJ_F16_SHA256,
      model_name: "qwen3-vl-2b-instruct-q4_k_m",
      threads: 4,
      gpu_layers: 99,
      ctx_size: 4096,
      gemini: { allow: true, api_key_file: "/d/secrets/gemini-api-key", timeout_s: 30 },
    });
  });

  it("resolves the phase 6 paths and keeps bare executables", () => {
    const sha = "c".repeat(64);
    const config = parse(`version: 1
data_dir: /d
recordings: { dir: /r }
analytics: { pose: fake, pose_model: m/pose.onnx, behaviour_head: ~/h.json, behaviour_head_sha256: ${sha} }
vlm: { server_binary: llama-server, model: m/v.gguf, mmproj: /abs/p.gguf, model_sha256: ${sha}, threads: 2, gpu_layers: 0 }
`);
    expect(config.analytics.pose).toBe("fake");
    expect(config.analytics.pose_model).toBe("/srv/doggodash/config/m/pose.onnx");
    expect(config.analytics.behaviour_head).toBe("/Users/someone/h.json");
    expect(config.vlm).toMatchObject({
      server_binary: "llama-server",
      model: "/srv/doggodash/config/m/v.gguf",
      mmproj: "/abs/p.gguf",
      model_sha256: sha,
      mmproj_sha256: QWEN3_VL_2B_MMPROJ_F16_SHA256,
      threads: 2,
      gpu_layers: 0,
    });
  });

  it("keeps a null VLM hash (captions stay no_model)", () => {
    const config = parse(`${MINIMAL}vlm: { model_sha256: null, mmproj_sha256: null }\n`);
    expect(config.vlm.model_sha256).toBeNull();
    expect(config.vlm.mmproj_sha256).toBeNull();
  });

  it.each([
    ["a behaviour head without its sha256", "analytics: { behaviour_head: h.json }"],
    [
      "a behaviour sha256 without its head",
      `analytics: { behaviour_head_sha256: ${"d".repeat(64)} }`,
    ],
    ["an unknown pose mode", "analytics: { pose: yes }"],
    ["a short pose sha256", "analytics: { pose_model_sha256: abc }"],
    ["an unknown vlm key", "vlm: { port: 9000 }"],
    ["a model name with a slash", "vlm: { model_name: a/b }"],
    ["zero threads", "vlm: { threads: 0 }"],
    ["a tiny context", "vlm: { ctx_size: 512 }"],
  ])("rejects %s", (_name, extra) => {
    expect(() => parse(`version: 1\nrecordings: { dir: /r }\n${extra}\n`)).toThrow(
      ServerConfigError,
    );
  });
});

describe("loadServerConfig", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "doggodash-server-config-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env[SERVER_CONFIG_ENV];
  });

  it("resolves relative paths against the file's directory", () => {
    mkdirSync(join(dir, "conf"));
    const file = join(dir, "conf", "server.yaml");
    writeFileSync(file, "version: 1\ndata_dir: ../data\nrecordings: { dir: ../rec }\n");
    const config = loadServerConfig(file);
    expect(config.data_dir).toBe(join(dir, "data"));
    expect(config.recordings.dir).toBe(join(dir, "rec"));
  });

  it("uses the environment override", () => {
    const file = join(dir, "server.yaml");
    writeFileSync(file, "version: 1\nrecordings: { dir: rec }\n");
    process.env[SERVER_CONFIG_ENV] = file;
    expect(resolveServerConfigPath()).toBe(file);
    expect(resolveServerConfigPath("/explicit.yaml")).toBe("/explicit.yaml");
    expect(loadServerConfig().recordings.dir).toBe(join(dir, "rec"));
  });

  it("points to the example when the file is missing", () => {
    expect(() => loadServerConfig(join(dir, "nope.yaml"))).toThrow(/server\.example\.yaml/);
  });

  it("names the file in validation errors", () => {
    const file = join(dir, "server.yaml");
    writeFileSync(file, "version: 1\n");
    expect(() => loadServerConfig(file)).toThrow(`${file} is invalid`);
  });
});

describe("derived values", () => {
  it("lays out the data dir", () => {
    const paths = serverDataPaths(parse("version: 1\ndata_dir: /d\nrecordings: { dir: /r }\n"));
    expect(paths).toEqual({
      dataDir: "/d",
      dbFile: "/d/db/doggodash.sqlite",
      backupsDir: "/d/backups",
      runDir: "/d/run",
      exportsDir: "/d/exports",
      binDir: "/d/bin",
      modelsDir: "/d/models",
      analyticsDir: "/d/analytics",
      analyticsSpoolDir: "/d/analytics/spool",
      coremlCacheDir: "/d/analytics/coreml-cache",
      thumbnailsDir: "/d/thumbnails",
      cropsDir: "/d/analytics/crops",
      tmpDir: "/d/tmp",
      vlmTmpDir: "/d/tmp/vlm",
      secretsDir: "/d/secrets",
    });
  });

  it("maps the yaml to runtime settings", () => {
    const config = parse(`version: 1
recordings: { dir: r, retention_days: 30, event_retention_days: 120, min_free_gib: 50, min_free_percent: 5 }
notify: { disk_low: false, long_bark: false }
`);
    const settings = settingsFromServerConfig(config);
    expect(settings).toEqual({
      retentionDays: 30,
      minFreeGib: 50,
      minFreePercent: 5,
      notify: {
        cameraOffline: true,
        diskLow: false,
        recorderDegraded: true,
        anomalies: true,
        longBark: false,
        unknownAnimal: true,
        dailyDigest: false,
      },
      stats: defaultStatsSettings(),
      retention: null,
      vlm: defaultVlmSettings(),
      analytics: {
        classes: ["dog", "cat", "person", "bird"],
        minScore: 0.5,
        threshold: 0.7,
        minArea: 0.0004,
        maxArea: 0.6,
        eventRetentionDays: 120,
        protectedClasses: ["dog"],
        trackRetentionDays: 365,
        sampleRetentionDays: 30,
        spoolMaxMb: 256,
        audio: {
          enabled: true,
          thresholds: { bark: 0.35, howl: 0.3, whine: 0.3, growl: 0.3 },
          kinds: ["bark", "howl", "whine", "growl"],
          gateDbfs: -50,
          attributionWindowS: 5,
          protectBarkFootage: false,
        },
        identity: defaultIdentitySettings(),
        behaviour: defaultBehaviourSettings(),
      },
    });
    // Each call returns fresh arrays.
    settings.analytics.protectedClasses.push("cat");
    expect(settingsFromServerConfig(config).analytics.protectedClasses).toEqual(["dog"]);
  });
});

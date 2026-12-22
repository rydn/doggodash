import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  defaultAnalyticsSettings,
  defaultBehaviourSettings,
  defaultMainHwaccel,
  RTMPOSE_M_AP10K_SHA256,
  serverDataPaths,
} from "@doggodash/shared";
import {
  configUpdateSchema,
  DEFAULT_BEHAVIOUR_SETTINGS,
  DEFAULT_EMBED_SETTINGS,
  PROTOCOL_VERSION,
} from "@doggodash/shared/daemon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUDIO_EPISODE_DEFAULTS,
  AUDIO_GATE_HOLD_MS,
  AudioStreamGate,
  buildDaemonConfigFile,
  buildRuntimeConfig,
  type DaemonCameraInput,
  type DaemonRates,
  MAIN_GATE_HOLD_MS,
  MainStreamGate,
  runtimeConfigKey,
  SPOOL_MAX_AGE_DAYS,
  serializeDaemonConfigFile,
  writeDaemonConfigFile,
  type ZoneRowInput,
} from "../../src/analytics/daemon-config.js";
import { tempDir, testConfigs } from "../helpers.js";

const URL1 = "rtsp://127.0.0.1:28554/fake-1_sub?video";
const URL2 = "rtsp://127.0.0.1:28554/fake-2_sub?video";
const MAIN1 = "rtsp://127.0.0.1:28554/fake-1_main?video";

function camera(cameraId: string, overrides: Partial<DaemonCameraInput> = {}): DaemonCameraInput {
  return {
    cameraId,
    inputUrl: cameraId === "fake-1" ? URL1 : URL2,
    mainInputUrl: null,
    audioInputUrl: null,
    cameraEnabled: true,
    detectionEnabled: true,
    overrides: null,
    paused: false,
    pose: { moving: false, presetId: null, poseEpoch: 0 },
    ...overrides,
  };
}

function zone(id: number, overrides: Partial<ZoneRowInput> = {}): ZoneRowInput {
  return {
    id,
    cameraId: "fake-1",
    presetId: 3,
    kind: "include",
    polygon: "[[0.1,0.1],[0.9,0.1],[0.5,0.8]]",
    inertia: 3,
    classes: null,
    enabled: true,
    deletedMs: null,
    ...overrides,
  };
}

function build(
  cameras: DaemonCameraInput[],
  zones: ZoneRowInput[] = [],
  settings = {},
  rates: Partial<DaemonRates> = {},
) {
  return buildRuntimeConfig({
    rev: 7,
    settings: { ...defaultAnalyticsSettings(), ...settings },
    idleFps: 5,
    activeFps: 10,
    tileFps: 1,
    cropFps: 5,
    ...rates,
    cameras,
    zones,
  });
}

describe("buildRuntimeConfig", () => {
  it("maps the behaviour sampling settings, globally and for cameras with overrides", () => {
    const behaviour = { ...defaultBehaviourSettings(), sampleHz: 0.5, maxPerSecond: 3 };
    const { config } = build([camera("fake-1", { overrides: { minScore: 0.4 } })], [], {
      behaviour,
    });
    const want = { sampleHz: 0.5, maxPerSecond: 3, maxSpeed: DEFAULT_BEHAVIOUR_SETTINGS.maxSpeed };
    expect(config.settings.behaviour).toEqual(want);
    expect(config.cameras[0]?.detection?.behaviour).toEqual(want);
    // sampleHz 0 turns sampling off.
    const off = build([camera("fake-1")], [], {
      behaviour: { ...defaultBehaviourSettings(), sampleHz: 0 },
    });
    expect(off.config.settings.behaviour.sampleHz).toBe(0);
    expect(configUpdateSchema.safeParse(off.config).success).toBe(true);
  });

  it("maps the global settings, cameras and zones into a valid config message", () => {
    const { config, warnings } = build(
      [
        camera("fake-1", { pose: { moving: false, presetId: 3, poseEpoch: 2 } }),
        camera("fake-2", { paused: true }),
      ],
      [zone(2, { kind: "exclude", classes: '["dog","cat"]' }), zone(1)],
    );
    expect(warnings).toEqual([]);
    expect(configUpdateSchema.parse(config)).toEqual(config);
    expect(config.rev).toBe(7);
    expect(config.settings).toEqual({
      classes: ["dog", "cat", "person", "bird"],
      minScore: 0.5,
      threshold: 0.7,
      minArea: 0.0004,
      maxArea: 0.6,
      idleFps: 5,
      activeFps: 10,
      tileFps: 1,
      cropFps: 5,
      audio: {
        enabled: true,
        thresholds: { bark: 0.35, howl: 0.3, whine: 0.3, growl: 0.3 },
        kinds: ["bark", "howl", "whine", "growl"],
        gateDbfs: -50,
        ...AUDIO_EPISODE_DEFAULTS,
      },
      embed: DEFAULT_EMBED_SETTINGS,
      behaviour: DEFAULT_BEHAVIOUR_SETTINGS,
      spoolMaxMb: 256,
      spoolMaxAgeDays: SPOOL_MAX_AGE_DAYS,
    });
    expect(config.cameras).toEqual([
      {
        cameraId: "fake-1",
        inputUrl: URL1,
        mainInputUrl: null,
        audioInputUrl: null,
        enabled: true,
        paused: false,
        pose: { moving: false, presetId: 3, poseEpoch: 2 },
        detection: null,
      },
      {
        cameraId: "fake-2",
        inputUrl: URL2,
        mainInputUrl: null,
        audioInputUrl: null,
        enabled: true,
        paused: true,
        pose: { moving: false, presetId: null, poseEpoch: 0 },
        detection: null,
      },
    ]);
    // By id, polygons and classes parsed.
    expect(config.zones.map((z) => z.zoneId)).toEqual([1, 2]);
    expect(config.zones[1]).toEqual({
      zoneId: 2,
      cameraId: "fake-1",
      presetId: 3,
      kind: "exclude",
      polygon: [
        [0.1, 0.1],
        [0.9, 0.1],
        [0.5, 0.8],
      ],
      inertia: 3,
      classes: ["dog", "cat"],
    });
  });

  it("analyses a camera only when it is enabled and its detection switch is on", () => {
    const { config } = build([
      camera("fake-1", { cameraEnabled: false }),
      camera("fake-2", { detectionEnabled: false }),
    ]);
    expect(config.cameras.map((c) => c.enabled)).toEqual([false, false]);
    expect(build([camera("fake-1")]).config.cameras[0]?.enabled).toBe(true);
  });

  it("puts per-camera overrides over the global settings", () => {
    const { config } = build([
      camera("fake-1", { overrides: { threshold: 0.8, classes: ["dog"] } }),
      camera("fake-2", { overrides: {} }),
    ]);
    expect(config.cameras[0]?.detection).toMatchObject({
      classes: ["dog"],
      threshold: 0.8,
      minScore: 0.5,
      idleFps: 5,
      spoolMaxMb: 256,
    });
    expect(config.cameras[1]?.detection).toBeNull();
    expect(configUpdateSchema.safeParse(config).success).toBe(true);
  });

  it("maps the embed settings: off with identity, and per-camera embed overrides key by key", () => {
    const identity = defaultAnalyticsSettings().identity;
    const { config } = build(
      [
        camera("fake-1", { overrides: { embed: { maxPerTrack: 6, minCropPx: 96 } } }),
        camera("fake-2"),
      ],
      [],
      { identity: { ...identity, embed: { ...identity.embed, intervalMs: 3000 } } },
    );
    expect(config.settings.embed).toEqual({ ...DEFAULT_EMBED_SETTINGS, intervalMs: 3000 });
    expect(config.cameras[0]?.detection?.embed).toEqual({
      ...DEFAULT_EMBED_SETTINGS,
      intervalMs: 3000,
      maxPerTrack: 6,
      minCropPx: 96,
    });
    expect(config.cameras[1]?.detection).toBeNull();
    expect(configUpdateSchema.parse(config)).toEqual(config);
    // identity.enabled off turns embeddings off without touching embed.enabled.
    const off = build([camera("fake-1")], [], { identity: { ...identity, enabled: false } });
    expect(off.config.settings.embed.enabled).toBe(false);
    const embedOff = build([camera("fake-1")], [], {
      identity: { ...identity, embed: { ...identity.embed, enabled: false } },
    });
    expect(embedOff.config.settings.embed.enabled).toBe(false);
  });

  it("maps the main stream rates, and a camera's tileFps 0 turns its main stream pass off", () => {
    const { config, warnings } = build(
      [
        camera("fake-1", { overrides: { tileFps: 0 } }),
        camera("fake-2", { overrides: { cropFps: 2.5, threshold: 0.8 } }),
      ],
      [],
      {},
      { tileFps: 2, cropFps: 2 },
    );
    expect(warnings).toEqual([]);
    expect(config.settings).toMatchObject({ idleFps: 5, activeFps: 10, tileFps: 2, cropFps: 2 });
    // A rate-only override still gives the camera its own settings.
    expect(config.cameras[0]?.detection).toEqual({ ...config.settings, tileFps: 0 });
    expect(config.cameras[1]?.detection).toEqual({
      ...config.settings,
      threshold: 0.8,
      tileFps: 2,
      cropFps: 2.5,
    });
    expect(configUpdateSchema.parse(config)).toEqual(config);
  });

  it("maps the audio settings, the per-camera audio overrides and the episode params", () => {
    const audio = {
      ...defaultAnalyticsSettings().audio,
      thresholds: { bark: 0.5, howl: 0.4, whine: 0.3, growl: 0.2 },
      kinds: ["bark" as const, "howl" as const],
      gateDbfs: -60,
    };
    const { config } = buildRuntimeConfig({
      rev: 1,
      settings: { ...defaultAnalyticsSettings(), audio },
      idleFps: 5,
      activeFps: 10,
      tileFps: 1,
      cropFps: 5,
      cameras: [
        camera("fake-1", { overrides: { audioThresholds: { bark: 0.7 } } }),
        camera("fake-2", { overrides: { audioEnabled: false } }),
      ],
      zones: [],
      audioEpisode: { ...AUDIO_EPISODE_DEFAULTS, closeQuietMs: 1000 },
    });
    expect(config.settings.audio).toEqual({
      enabled: true,
      thresholds: { bark: 0.5, howl: 0.4, whine: 0.3, growl: 0.2 },
      kinds: ["bark", "howl"],
      gateDbfs: -60,
      openWindows: 3,
      openOf: 5,
      closeQuietMs: 1000,
      mergeGapMs: 5000,
      maxEpisodeMs: 1_800_000,
    });
    expect(config.cameras[0]?.detection?.audio).toEqual({
      ...config.settings.audio,
      thresholds: { bark: 0.7, howl: 0.4, whine: 0.3, growl: 0.2 },
    });
    expect(config.cameras[1]?.detection?.audio).toEqual({
      ...config.settings.audio,
      enabled: false,
    });
    expect(configUpdateSchema.parse(config)).toEqual(config);
    // A camera cannot listen while the global switch is off.
    const off = build([camera("fake-1", { overrides: { audioEnabled: true } })], [], {
      audio: { ...defaultAnalyticsSettings().audio, enabled: false },
    }).config;
    expect(off.settings.audio.enabled).toBe(false);
    expect(off.cameras[0]?.detection?.audio.enabled).toBe(false);
  });

  it("passes the gated audio URL through", () => {
    const audio1 = "rtsp://127.0.0.1:28554/fake-1_main?audio";
    const { config } = build([camera("fake-1", { audioInputUrl: audio1 }), camera("fake-2")]);
    expect(config.cameras.map((c) => c.audioInputUrl)).toEqual([audio1, null]);
    expect(configUpdateSchema.parse(config)).toEqual(config);
    const a = build([camera("fake-1")]).config;
    expect(runtimeConfigKey(a, false)).not.toBe(runtimeConfigKey(config, false));
  });

  it("passes the gated main stream URL through", () => {
    const { config } = build([camera("fake-1", { mainInputUrl: MAIN1 }), camera("fake-2")]);
    expect(config.cameras.map((c) => c.mainInputUrl)).toEqual([MAIN1, null]);
    expect(configUpdateSchema.parse(config)).toEqual(config);
  });

  it("falls back to the default area limits when minArea is not below maxArea", () => {
    const { config, warnings } = build(
      [camera("fake-1", { overrides: { minArea: 0.5, maxArea: 0.4 } })],
      [],
      { minArea: 0.7, maxArea: 0.7 },
    );
    expect(config.settings).toMatchObject({ minArea: 0.0004, maxArea: 0.6 });
    expect(config.cameras[0]?.detection).toMatchObject({ minArea: 0.0004, maxArea: 0.6 });
    expect(warnings).toHaveLength(2);
    expect(configUpdateSchema.safeParse(config).success).toBe(true);
  });

  it("leaves out disabled, deleted, foreign and invalid zones", () => {
    const { config, warnings } = build(
      [camera("fake-1")],
      [
        zone(1),
        zone(2, { enabled: false }),
        zone(3, { deletedMs: 5 }),
        zone(4, { cameraId: "fake-2" }),
        zone(5, { polygon: "not json" }),
        zone(6, { polygon: "[[0,0],[2,0],[0,1]]" }),
        zone(7, { classes: '["dragon"]' }),
      ],
    );
    expect(config.zones.map((z) => z.zoneId)).toEqual([1]);
    expect(warnings).toEqual([
      "zone 5: invalid JSON, left out",
      "zone 6: invalid polygon, inertia or classes, left out",
      "zone 7: invalid polygon, inertia or classes, left out",
    ]);
  });
});

describe("runtimeConfigKey", () => {
  it("ignores poses and pauses unless asked", () => {
    const a = build([camera("fake-1")]).config;
    const b = build([
      camera("fake-1", { paused: true, pose: { moving: true, presetId: null, poseEpoch: 4 } }),
    ]).config;
    expect(runtimeConfigKey(a, false)).toBe(runtimeConfigKey(b, false));
    expect(runtimeConfigKey(a, true)).not.toBe(runtimeConfigKey(b, true));
    const c = build([camera("fake-1")], [], { threshold: 0.9 }).config;
    expect(runtimeConfigKey(a, false)).not.toBe(runtimeConfigKey(c, false));
    // The main stream gate is part of the config proper.
    const d = build([camera("fake-1", { mainInputUrl: MAIN1 })]).config;
    expect(runtimeConfigKey(a, false)).not.toBe(runtimeConfigKey(d, false));
  });
});

describe("MainStreamGate", () => {
  const recording = { state: "recording", stream: "main" } as const;

  it("opens after 30 s of recording on the main stream", () => {
    expect(MAIN_GATE_HOLD_MS).toBe(30_000);
    const gate = new MainStreamGate();
    expect(gate.update("fake-1", recording, 1000)).toBe(false);
    expect(gate.update("fake-1", recording, 30_999)).toBe(false);
    expect(gate.update("fake-1", recording, 31_000)).toBe(true);
    expect(gate.update("fake-1", recording, 90_000)).toBe(true);
    // Per camera.
    expect(gate.update("fake-2", recording, 90_000)).toBe(false);
  });

  it("closes at once when the recorder degrades or restarts, and holds again after", () => {
    const gate = new MainStreamGate();
    gate.update("fake-1", recording, 0);
    expect(gate.update("fake-1", recording, 40_000)).toBe(true);
    expect(gate.update("fake-1", { state: "degraded", stream: "sub" }, 40_001)).toBe(false);
    expect(gate.update("fake-1", recording, 41_000)).toBe(false);
    expect(gate.update("fake-1", recording, 70_999)).toBe(false);
    expect(gate.update("fake-1", recording, 71_000)).toBe(true);
    for (const state of ["starting", "backoff", "stopped", "error"] as const) {
      expect(gate.update("fake-1", { state, stream: "main" }, 80_000), state).toBe(false);
      expect(gate.update("fake-1", recording, 80_001), state).toBe(false);
    }
  });

  it("never opens while the recorder is on the sub stream", () => {
    const gate = new MainStreamGate(0);
    expect(gate.update("fake-1", { state: "recording", stream: "sub" }, 0)).toBe(false);
    expect(gate.update("fake-1", { state: "degraded", stream: "sub" }, 60_000)).toBe(false);
    expect(gate.update("fake-1", recording, 60_000)).toBe(true);
  });
});

describe("AudioStreamGate", () => {
  const main = { state: "recording", stream: "main" } as const;
  const sub = { state: "degraded", stream: "sub" } as const;

  it("opens on the recorded stream after 30 s without a break", () => {
    expect(AUDIO_GATE_HOLD_MS).toBe(30_000);
    const gate = new AudioStreamGate();
    expect(gate.update("fake-1", main, 1000)).toBeNull();
    expect(gate.update("fake-1", main, 30_999)).toBeNull();
    expect(gate.update("fake-1", main, 31_000)).toBe("main");
    expect(gate.update("fake-2", main, 31_000)).toBeNull();
  });

  it("clears at once on a degrade and holds the sub stream again before listening to it", () => {
    const gate = new AudioStreamGate();
    gate.update("fake-1", main, 0);
    expect(gate.update("fake-1", main, 40_000)).toBe("main");
    // Degraded: the recorder holds sub now; the hold restarts, never sub at once.
    expect(gate.update("fake-1", sub, 40_001)).toBeNull();
    expect(gate.update("fake-1", sub, 70_000)).toBeNull();
    expect(gate.update("fake-1", sub, 70_001)).toBe("sub");
    // Recovery to main restarts the hold too.
    expect(gate.update("fake-1", main, 80_000)).toBeNull();
    expect(gate.update("fake-1", main, 110_000)).toBe("main");
  });

  it("closes on every state that is not recording, and holds again after", () => {
    const gate = new AudioStreamGate(1000);
    for (const state of ["starting", "backoff", "stopped", "error"] as const) {
      gate.update("fake-1", main, 0);
      expect(gate.update("fake-1", main, 5000), state).toBe("main");
      expect(gate.update("fake-1", { state, stream: "main" }, 5001), state).toBeNull();
      expect(gate.update("fake-1", main, 5002), state).toBeNull();
      expect(gate.update("fake-1", { state: "stopped", stream: null }, 5003)).toBeNull();
    }
  });
});

describe("the config file", () => {
  let dir: string;
  let cleanup: () => void;
  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
  });
  afterEach(() => cleanup());

  it("carries the static settings, the runtime config and no secret", () => {
    const { config: server } = testConfigs(dir, "analytics:\n  port: 21986\n");
    const paths = serverDataPaths(server);
    const runtime = build([camera("fake-1")]).config;
    const file = buildDaemonConfigFile(server, paths, runtime);
    expect(file).toEqual({
      version: 1,
      protocolVersion: PROTOCOL_VERSION,
      listen: { host: "127.0.0.1", port: 21986 },
      model: { path: join(dir, "models", "rfdetr-n.onnx"), sha256: server.analytics.model_sha256 },
      ep: "auto",
      hwaccel: "none",
      mainHwaccel: defaultMainHwaccel(),
      mainOnCpu: false,
      ffmpeg: "ffmpeg",
      logLevel: "off",
      intraThreads: 4,
      coremlCacheDir: join(dir, "analytics", "coreml-cache"),
      spoolDir: join(dir, "analytics", "spool"),
      audio: {
        tagger: {
          kind: "yamnet",
          path: join(dir, "models", "yamnet.onnx"),
          sha256: server.analytics.audio_model_sha256,
        },
        head: null,
        ep: "cpu",
      },
      embedder: {
        embedder: {
          kind: "dinov2",
          path: join(dir, "models", "dinov2-s.onnx"),
          sha256: server.analytics.embed_model_sha256,
        },
        postureHead: null,
        pose: {
          kind: "rtmpose",
          path: join(dir, "models", "rtmpose-m-ap10k.onnx"),
          sha256: RTMPOSE_M_AP10K_SHA256,
        },
        behaviourHead: null,
        cropDir: join(dir, "analytics", "crops"),
        ep: "cpu",
        intraThreads: 1,
      },
      cuda: { libDir: join(dir, "lib", "cuda"), deviceId: 0, memLimitMb: 1024 },
      runtime,
    });
    const text = serializeDaemonConfigFile(file);
    expect(JSON.parse(text)).toEqual(file);
    expect(text).not.toContain("devpass-secret");
    expect(text).not.toMatch(/token/i);
  });

  it("carries the main stream decoder and the CPU override", () => {
    const { config: server } = testConfigs(
      dir,
      "analytics:\n  main_hwaccel: none\n  main_on_cpu: true\n",
    );
    const file = buildDaemonConfigFile(
      server,
      serverDataPaths(server),
      build([camera("fake-1")]).config,
    );
    expect(file).toMatchObject({ hwaccel: "none", mainHwaccel: "none", mainOnCpu: true });
  });

  it("carries the tone tagger and a bark head", () => {
    const head = "b".repeat(64);
    const { config: server } = testConfigs(
      dir,
      `analytics:\n  audio_tagger: tone\n  audio_marker_hz: 1200\n  audio_head: ${dir}/head.json\n  audio_head_sha256: "${head}"\n`,
    );
    const file = buildDaemonConfigFile(
      server,
      serverDataPaths(server),
      build([camera("fake-1")]).config,
    );
    expect(file.audio).toEqual({
      tagger: { kind: "tone", markerHz: 1200 },
      head: { path: join(dir, "head.json"), sha256: head },
      ep: "cpu",
    });
  });

  it("carries CUDA to the detector, the audio tagger and the embedder", () => {
    const { config: server } = testConfigs(
      dir,
      `analytics:\n  execution_provider: cuda\n  embed_ep: cuda\n  cuda: { lib_dir: ${dir}/gpu, mem_limit_mb: 2048 }\n`,
    );
    const file = buildDaemonConfigFile(
      server,
      serverDataPaths(server),
      build([camera("fake-1")]).config,
    );
    expect(file.ep).toBe("cuda");
    expect(file.audio.ep).toBe("cuda");
    expect(file.embedder?.ep).toBe("cuda");
    expect(file.cuda).toEqual({ libDir: join(dir, "gpu"), deviceId: 0, memLimitMb: 2048 });
    // CoreML on the detector never moves the audio tagger off the CPU.
    const { config: coreml } = testConfigs(dir, "analytics:\n  execution_provider: coreml\n");
    expect(
      buildDaemonConfigFile(coreml, serverDataPaths(coreml), build([camera("fake-1")]).config).audio
        .ep,
    ).toBe("cpu");
  });

  it("carries the fake embedder with a posture head, and no block when embeddings are off", () => {
    const sha = "d".repeat(64);
    const { config: server } = testConfigs(
      dir,
      `analytics:\n  embedder: fake\n  embed_ep: auto\n  posture_head: ${dir}/posture.json\n  posture_head_sha256: "${sha}"\n`,
    );
    const file = buildDaemonConfigFile(
      server,
      serverDataPaths(server),
      build([camera("fake-1")]).config,
    );
    expect(file.embedder).toEqual({
      embedder: { kind: "fake" },
      postureHead: { path: join(dir, "posture.json"), sha256: sha },
      pose: {
        kind: "rtmpose",
        path: join(dir, "models", "rtmpose-m-ap10k.onnx"),
        sha256: RTMPOSE_M_AP10K_SHA256,
      },
      behaviourHead: null,
      cropDir: join(dir, "analytics", "crops"),
      ep: "auto",
      intraThreads: 1,
    });
    const { config: off } = testConfigs(dir, 'analytics:\n  embedder: "off"\n');
    expect(
      buildDaemonConfigFile(off, serverDataPaths(off), build([camera("fake-1")]).config).embedder,
    ).toBeNull();
  });

  it("carries the fake pose, no pose when off, and a behaviour head", () => {
    const sha = "e".repeat(64);
    const { config: fake } = testConfigs(
      dir,
      `analytics:\n  embedder: fake\n  pose: fake\n  behaviour_head: ${dir}/behaviour.json\n  behaviour_head_sha256: "${sha}"\n`,
    );
    const file = buildDaemonConfigFile(
      fake,
      serverDataPaths(fake),
      build([camera("fake-1")]).config,
    );
    expect(file.embedder?.pose).toEqual({ kind: "fake" });
    expect(file.embedder?.behaviourHead).toEqual({
      path: join(dir, "behaviour.json"),
      sha256: sha,
    });
    const { config: off } = testConfigs(dir, 'analytics:\n  embedder: fake\n  pose: "off"\n');
    const offFile = buildDaemonConfigFile(
      off,
      serverDataPaths(off),
      build([camera("fake-1")]).config,
    );
    expect(offFile.embedder?.pose).toBeNull();
    expect(offFile.embedder?.behaviourHead).toBeNull();
  });

  it("is written 0600 through a temp file", () => {
    const path = join(dir, "run", "dd-daemon.json");
    writeDaemonConfigFile(path, '{"a":1}\n');
    writeDaemonConfigFile(path, '{"a":2}\n');
    expect(readFileSync(path, "utf8")).toBe('{"a":2}\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "run")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, "run"))).toEqual(["dd-daemon.json"]);
  });
});

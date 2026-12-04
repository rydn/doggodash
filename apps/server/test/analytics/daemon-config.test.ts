import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { defaultAnalyticsSettings, serverDataPaths } from "@doggodash/shared";
import { configUpdateSchema, PROTOCOL_VERSION } from "@doggodash/shared/daemon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDaemonConfigFile,
  buildRuntimeConfig,
  type DaemonCameraInput,
  runtimeConfigKey,
  SPOOL_MAX_AGE_DAYS,
  serializeDaemonConfigFile,
  writeDaemonConfigFile,
  type ZoneRowInput,
} from "../../src/analytics/daemon-config.js";
import { tempDir, testConfigs } from "../helpers.js";

const URL1 = "rtsp://127.0.0.1:28554/fake-1_sub?video";
const URL2 = "rtsp://127.0.0.1:28554/fake-2_sub?video";

function camera(cameraId: string, overrides: Partial<DaemonCameraInput> = {}): DaemonCameraInput {
  return {
    cameraId,
    inputUrl: cameraId === "fake-1" ? URL1 : URL2,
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

function build(cameras: DaemonCameraInput[], zones: ZoneRowInput[] = [], settings = {}) {
  return buildRuntimeConfig({
    rev: 7,
    settings: { ...defaultAnalyticsSettings(), ...settings },
    idleFps: 5,
    activeFps: 10,
    cameras,
    zones,
  });
}

describe("buildRuntimeConfig", () => {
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
      spoolMaxMb: 256,
      spoolMaxAgeDays: SPOOL_MAX_AGE_DAYS,
    });
    expect(config.cameras).toEqual([
      {
        cameraId: "fake-1",
        inputUrl: URL1,
        enabled: true,
        paused: false,
        pose: { moving: false, presetId: 3, poseEpoch: 2 },
        detection: null,
      },
      {
        cameraId: "fake-2",
        inputUrl: URL2,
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
      ffmpeg: "ffmpeg",
      logLevel: "off",
      intraThreads: 4,
      coremlCacheDir: join(dir, "analytics", "coreml-cache"),
      spoolDir: join(dir, "analytics", "spool"),
      runtime,
    });
    const text = serializeDaemonConfigFile(file);
    expect(JSON.parse(text)).toEqual(file);
    expect(text).not.toContain("devpass-secret");
    expect(text).not.toMatch(/token/i);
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

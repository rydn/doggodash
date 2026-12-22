import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  analyticsCoverage,
  audioCoverage,
  barkEpisodes,
  behaviourSegments,
  behaviourWindows,
  cameraPoseLog,
  cameraPresets,
  detectionSettings,
  tracks,
  zones,
} from "@doggodash/db";
import {
  analyticsStatusSchema,
  defaultMainHwaccel,
  type RecorderState,
  RTMPOSE_M_AP10K_SHA256,
  type ServerEvent,
} from "@doggodash/shared";
import { configUpdateSchema, PROTOCOL_VERSION } from "@doggodash/shared/daemon";
import { asc, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AnalyticsOptions,
  type AnalyticsService,
  AUDIO_EPISODE_DEFAULTS,
  createAnalytics,
  type DaemonConfigFile,
  PAUSE_FOR_TALK_MAX_MS,
} from "../../src/analytics/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import type { PoseChange } from "../../src/ptz/index.js";
import { STOPPED_RECORDER } from "../../src/recorder/index.js";
import type { Services } from "../../src/services.js";
import { readPidFile } from "../../src/supervisor/pidfiles.js";
import { insertSamples } from "../behaviour/fixture.js";
import { tempDir, testServices } from "../helpers.js";
import {
  audioHealth,
  audioModelInfo,
  audioState,
  barkEnd,
  barkStart,
  behaviourHeadInfo,
  cameraState,
  embedHealth,
  embedModelInfo,
  FakeDaemon,
  type FakeDaemonOptions,
  fakeDaemonSpawn,
  health,
  poseModelInfo,
  trackEnd,
  trackStart,
  waitFor,
} from "./fake-daemon.js";
import { insertTrack } from "./tracks-fixture.js";

const BOTH = [
  { cameraId: "fake-1", state: "analysing" as const },
  { cameraId: "fake-2", state: "analysing" as const },
];

/** PtzService's analytics side; like CameraPtz it logs the pose row before announcing a change. */
function fakePtz(services: Services) {
  const listeners = new Set<(change: PoseChange) => void>();
  const moving = new Set<string>();
  return {
    isMoving: (cameraId: string) => moving.has(cameraId),
    onPoseChange(listener: (change: PoseChange) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(change: Omit<PoseChange, "position">) {
      if (change.moving) moving.add(change.cameraId);
      else moving.delete(change.cameraId);
      services.db.db
        .insert(cameraPoseLog)
        .values({
          cameraId: change.cameraId,
          tsMs: Date.now(),
          event: change.moving ? "move_start" : "move_end",
          presetId: change.presetId,
          source: "user",
        })
        .run();
      for (const listener of listeners) listener({ ...change, position: null });
    },
  };
}

/** RecorderService's analytics side; set() changes a camera's state and emits recorder.state. */
function fakeRecorder(services: Services) {
  const states = new Map<string, RecorderState>();
  return {
    state: (cameraId: string) => states.get(cameraId) ?? { ...STOPPED_RECORDER },
    set(cameraId: string, state: RecorderState["state"], stream: RecorderState["stream"]) {
      const recorder = { ...STOPPED_RECORDER, state, stream };
      states.set(cameraId, recorder);
      services.events.emit({ type: "recorder.state", cameraId, recorder });
    },
  };
}

interface Harness {
  dir: string;
  services: Services;
  analytics: AnalyticsService;
  daemon: FakeDaemon;
  spawn: ReturnType<typeof fakeDaemonSpawn>;
  ptz: ReturnType<typeof fakePtz>;
  recorder: ReturnType<typeof fakeRecorder>;
  events: ServerEvent[];
  binary: string;
  model: string;
  configFile: string;
  readConfig(): DaemonConfigFile;
  cleanup(): Promise<void>;
}

const open: Harness[] = [];

async function harness(
  options: {
    binary?: boolean;
    model?: boolean;
    enabled?: boolean;
    /** More lines of the analytics section of the server yaml. */
    yaml?: string;
    analytics?: AnalyticsOptions;
    daemon?: FakeDaemonOptions;
  } = {},
): Promise<Harness> {
  const { dir, cleanup } = tempDir("dd-analytics-");
  const daemon = await FakeDaemon.start({ cameras: BOTH, ...options.daemon });
  const binary = join(dir, "bin", "dd-daemon");
  const model = join(dir, "models", "rfdetr-n.onnx");
  if (options.binary !== false) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  if (options.model !== false) {
    mkdirSync(join(dir, "models"), { recursive: true });
    writeFileSync(model, "not really a model");
  }
  const services = testServices(dir, {
    extraServerYaml: `analytics:
  enabled: ${options.enabled ?? true}
  binary: ${binary}
  model: ${model}
  port: ${daemon.port}
${options.yaml ?? ""}`,
  });
  reconcileCameras(services.db.db, services.cameras, Date.now());
  const ptz = fakePtz(services);
  const recorder = fakeRecorder(services);
  const spawn = fakeDaemonSpawn(daemon);
  const events: ServerEvent[] = [];
  services.events.subscribe((event) => events.push(event));
  const analytics = createAnalytics(
    { ...services, ptz, recorder },
    {
      spawn: spawn.spawn,
      tickMs: 25,
      watchdogIntervalMs: 50,
      pauseMaxMs: 300,
      daemonDownAfterMs: 100,
      backoff: { initialMs: 20, maxMs: 100 },
      client: { backoff: { initialMs: 20, maxMs: 100 }, ackIntervalMs: 20 },
      ...options.analytics,
    },
  );
  const configFile = join(services.paths.runDir, "dd-daemon.json");
  const h: Harness = {
    dir,
    services,
    analytics,
    daemon,
    spawn,
    ptz,
    recorder,
    events,
    binary,
    model,
    configFile,
    readConfig: () => JSON.parse(readFileSync(configFile, "utf8")) as DaemonConfigFile,
    async cleanup() {
      await analytics.stop();
      await services.scheduler.stop();
      services.db.sqlite.close();
      await daemon.close();
      cleanup();
    },
  };
  open.push(h);
  return h;
}

async function running(h: Harness): Promise<void> {
  await h.analytics.start();
  await waitFor(() => h.analytics.analyticsStatus().state === "running", 3000, "running");
  // The hello turns the state to running before the full config goes out on the socket, so
  // the fake daemon may not have it yet: tests read it (and its rev) right after this.
  await waitFor(() => h.daemon.messages("config").length > 0, 3000, "first config");
}

function coverageRows(h: Harness, cameraId: string) {
  return h.services.db.db
    .select({ state: analyticsCoverage.state, startMs: analyticsCoverage.startMs })
    .from(analyticsCoverage)
    .where(eq(analyticsCoverage.cameraId, cameraId))
    .orderBy(asc(analyticsCoverage.id))
    .all();
}

afterEach(async () => {
  for (const h of open.splice(0)) await h.cleanup();
});

describe("analytics supervision", () => {
  it("is degraded without the binary or the model, and launches once both exist", async () => {
    const h = await harness({ binary: false, model: false });
    const secretsBefore = h.services.secrets.values.length;
    await h.analytics.start();
    expect(h.analytics.status()).toEqual({
      name: "analytics",
      state: "degraded",
      detail: "dd-daemon binary (analytics.binary) and model file (analytics.model) not found",
    });
    const status = analyticsStatusSchema.parse(h.analytics.analyticsStatus());
    expect(status.state).toBe("degraded");
    expect(status.cameras.map((c) => c.cameraId)).toEqual(["fake-1", "fake-2"]);
    expect(h.spawn.calls).toEqual([]);
    expect(existsSync(h.configFile)).toBe(false);
    expect(h.services.secrets.values).toHaveLength(secretsBefore);
    expect(h.analytics.processStatus()).toBeNull();

    mkdirSync(join(h.dir, "bin"), { recursive: true });
    writeFileSync(h.binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await waitFor(() => h.analytics.status().detail?.startsWith("model file"), 3000, "model only");
    mkdirSync(join(h.dir, "models"), { recursive: true });
    writeFileSync(h.model, "x");
    await waitFor(() => h.analytics.analyticsStatus().state === "running", 3000, "launched");
    expect(h.spawn.calls).toHaveLength(1);
    expect(h.events).toContainEqual({ type: "analytics.status", state: "running", detail: null });
  });

  it("stays off when analytics is disabled in the config", async () => {
    const h = await harness({ enabled: false });
    await h.analytics.start();
    expect(h.analytics.status()).toMatchObject({ state: "stopped" });
    expect(h.analytics.analyticsStatus().state).toBe("disabled");
    expect(h.spawn.calls).toEqual([]);
  });

  it("runs the daemon with the token only in its env, a pidfile and a 0600 config file", async () => {
    const h = await harness();
    await running(h);
    const [call] = h.spawn.calls;
    expect(call?.command).toBe(h.binary);
    expect(call?.args).toEqual(["--config", h.configFile]);
    const token = call?.env?.["DD_DAEMON_TOKEN"] ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(call?.args.join(" ")).not.toContain(token);
    // Registered for redaction once it is handed out.
    expect(h.services.secrets.values).toContain(token);
    expect(h.services.secrets.redact(`token=${token}`)).not.toContain(token);
    // The fake daemon only accepted requests with that bearer: health probes and the socket.
    expect(h.daemon.upgrades[0]?.authorization).toBe(`Bearer ${token}`);
    await waitFor(() => h.daemon.healthHits >= 2, 3000, "watchdog probes");
    expect(h.daemon.refused).toEqual([]);

    expect(statSync(h.configFile).mode & 0o777).toBe(0o600);
    const text = readFileSync(h.configFile, "utf8");
    expect(text).not.toContain(token);
    expect(text).not.toContain("devpass-secret");
    const file = h.readConfig();
    expect(file.listen).toEqual({ host: "127.0.0.1", port: h.daemon.port });
    expect(file.model.path).toBe(h.model);
    expect(file.runtime.cameras.map((c) => c.inputUrl)).toEqual([
      "rtsp://127.0.0.1:28554/fake-1_sub?video",
      "rtsp://127.0.0.1:28554/fake-2_sub?video",
    ]);
    expect(configUpdateSchema.safeParse(file.runtime).success).toBe(true);

    const pid = readPidFile(join(h.services.paths.runDir, "dd-daemon.pid"));
    expect(pid).toEqual({ pid: h.spawn.last()?.pid, command: h.binary });
    expect(h.analytics.processStatus()).toMatchObject({ name: "dd-daemon", state: "running" });

    // After the hello: the full config, then the status shows the daemon.
    const [config] = h.daemon.messages("config");
    expect(config).toMatchObject({ type: "config", rev: file.runtime.rev });
    const status = analyticsStatusSchema.parse(h.analytics.analyticsStatus());
    expect(status.daemon).toMatchObject({
      bootId: h.daemon.bootId,
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(status.model).toEqual({ name: "rfdetr-n", sha256: "a".repeat(64), inputSize: 384 });
    expect(status.cameras[0]).toMatchObject({
      cameraId: "fake-1",
      enabled: true,
      state: "analysing",
    });
    expect(h.analytics.status()).toEqual({ name: "analytics", state: "running", detail: null });
  });

  it("restarts a crashed daemon and reconnects to the new boot", async () => {
    const h = await harness();
    await running(h);
    const firstBoot = h.daemon.bootId;
    h.spawn.last()?.crash();
    await waitFor(() => h.spawn.calls.length === 2, 3000, "respawn");
    await waitFor(
      () =>
        h.analytics.analyticsStatus().daemon?.bootId !== firstBoot &&
        h.analytics.analyticsStatus().state === "running",
      3000,
      "the new boot",
    );
    expect(h.events.map((e) => (e.type === "analytics.status" ? e.state : null))).toContain(
      "disconnected",
    );
  });

  it("reports a protocol mismatch as an error and sends the daemon nothing", async () => {
    const h = await harness({ daemon: { protocolVersion: PROTOCOL_VERSION + 1 } });
    await h.analytics.start();
    await waitFor(() => h.analytics.analyticsStatus().state === "error", 3000, "error");
    expect(h.analytics.analyticsStatus().detail).toMatch(/protocol mismatch/);
    expect(h.analytics.status().state).toBe("error");
    expect(h.daemon.received).toEqual([]);
  });

  it("reports a daemon without a usable model as an error", async () => {
    const h = await harness({
      daemon: { ep: { active: "none", coreml: "off", cuda: "off", error: "model hash mismatch" } },
    });
    await h.analytics.start();
    await waitFor(() => h.analytics.analyticsStatus().state === "error", 3000, "error");
    expect(h.analytics.analyticsStatus().detail).toBe("dd-daemon: model hash mismatch");
  });

  it("stops the daemon with SIGTERM and closes the coverage rows", async () => {
    const h = await harness();
    await running(h);
    await h.analytics.stop();
    expect(h.spawn.last()?.signals).toEqual(["SIGTERM"]);
    expect(h.analytics.status()).toEqual({ name: "analytics", state: "stopped", detail: null });
    expect(existsSync(join(h.services.paths.runDir, "dd-daemon.pid"))).toBe(false);
    const rows = coverageRows(h, "fake-1");
    expect(rows.map((r) => r.state)).toEqual(["analysing"]);
  });
});

describe("analytics ingest and coverage", () => {
  it("stores tracks, emits their events and acks them", async () => {
    const h = await harness();
    await running(h);
    const id = randomUUID();
    const start = Date.now();
    const [, end] = [
      ...h.daemon.send(trackStart(id, "fake-1", start)),
      ...h.daemon.send(trackEnd(id, start + 5000)),
    ];
    await waitFor(() => h.daemon.ackedSeq === end?.seq, 3000, "ack");
    const row = h.services.db.db.select().from(tracks).where(eq(tracks.uuid, id)).get();
    expect(row).toMatchObject({ cameraId: "fake-1", endReason: "lost", bootId: h.daemon.bootId });
    expect(h.events).toContainEqual({
      type: "track.started",
      cameraId: "fake-1",
      trackId: row?.id,
      class: "dog",
      startMs: start,
    });
    expect(h.events).toContainEqual({ type: "track.ended", cameraId: "fake-1", trackId: row?.id });
  });

  it("closes the tracks of a previous daemon run once the new one is live", async () => {
    const h = await harness();
    const t0 = Date.now() - 60_000;
    const stale = h.services.db.db
      .insert(tracks)
      .values({
        uuid: randomUUID(),
        cameraId: "fake-2",
        class: "dog",
        bootId: "old-boot",
        startMs: t0,
        lastSeenMs: t0 + 4000,
        maxScore: 0.9,
        bestTsMs: t0,
        bestX: 0.1,
        bestY: 0.1,
        bestW: 0.1,
        bestH: 0.1,
        createdMs: t0,
      })
      .returning({ id: tracks.id })
      .get();
    await running(h);
    // Still open during the replay; closed on the first live message.
    expect(h.services.db.db.select().from(tracks).get()?.endMs).toBeNull();
    h.daemon.send(health(BOTH));
    await waitFor(
      () => h.services.db.db.select().from(tracks).get()?.endReason === "daemon_restart",
      3000,
      "close-out",
    );
    expect(h.services.db.db.select().from(tracks).get()?.endMs).toBe(t0 + 4000);
    expect(h.events).toContainEqual({ type: "track.ended", cameraId: "fake-2", trackId: stale.id });
  });

  it("records coverage from camera states and marks cameras daemon_down while it is gone", async () => {
    const h = await harness({ analytics: { backoff: { initialMs: 10_000, maxMs: 10_000 } } });
    await running(h);
    h.daemon.send(cameraState("fake-1", "stream_error", "Failed reading RTSP data"));
    await waitFor(() => coverageRows(h, "fake-1").length === 2, 3000, "stream_error row");
    const status = analyticsStatusSchema.parse(h.analytics.analyticsStatus());
    expect(status.cameras[0]).toMatchObject({
      state: "stream_error",
      reason: "Failed reading RTSP data",
    });
    h.spawn.last()?.crash();
    await waitFor(
      () => coverageRows(h, "fake-2").at(-1)?.state === "daemon_down",
      3000,
      "daemon_down",
    );
    expect(coverageRows(h, "fake-1").map((r) => r.state)).toEqual([
      "analysing",
      "stream_error",
      "daemon_down",
    ]);
    expect(h.analytics.status()).toMatchObject({ state: "degraded" });
    const down = analyticsStatusSchema.parse(h.analytics.analyticsStatus());
    expect(down).toMatchObject({ state: "disconnected", daemon: null, ep: null });
    expect(down.cameras[0]).toMatchObject({ state: null, health: null });
  });

  it("reports health per camera and today's coverage", async () => {
    const h = await harness();
    await running(h);
    h.daemon.send(health(BOTH));
    await waitFor(() => h.analytics.daemonHealth() !== null, 3000, "health");
    const status = analyticsStatusSchema.parse(h.analytics.analyticsStatus());
    expect(status.rssBytes).toBe(250_000_000);
    expect(status.spool).toEqual({ bytes: 0, oldestMs: null, droppedUpdates: 0 });
    expect(status.cameras[1]?.health).toMatchObject({
      fpsIn: 10,
      fpsInferred: 5,
      framesDropped: 3,
    });
    expect(status.cameras[1]?.coverageToday).toBeGreaterThanOrEqual(0);
    expect(status.lastHealthMs).not.toBeNull();
  });

  it("measures 'analysed today' from the host's local midnight, not UTC", async () => {
    const h = await harness();
    await running(h);
    const realNow = h.services.clock.now;
    vi.stubEnv("TZ", "Pacific/Auckland"); // UTC+12 in June
    try {
      const now = Date.UTC(2026, 5, 15, 6, 0, 0); // 18:00 local; local midnight is 12:00Z the day before
      const localMidnight = Date.UTC(2026, 5, 14, 12, 0, 0);
      h.services.clock.now = () => now;
      h.services.db.db
        .insert(analyticsCoverage)
        .values({
          cameraId: "fake-1",
          startMs: localMidnight,
          endMs: localMidnight + 9 * 3_600_000,
          state: "analysing",
        })
        .run();
      const cam = h.analytics.analyticsStatus().cameras.find((c) => c.cameraId === "fake-1");
      expect(cam?.coverageToday).toBeCloseTo(0.5, 5);
    } finally {
      h.services.clock.now = realNow;
      vi.unstubAllEnvs();
    }
  });
});

describe("analytics config, poses and talk-back", () => {
  it("forwards PTZ poses and keeps them in the config file", async () => {
    const h = await harness();
    await running(h);
    const configs = h.daemon.messages("config").length;
    const door = h.services.db.db
      .insert(cameraPresets)
      .values({ cameraId: "fake-1", onvifToken: "1", name: "door", createdMs: 1, updatedMs: 1 })
      .returning({ id: cameraPresets.id })
      .get();
    h.ptz.emit({ cameraId: "fake-1", moving: true, presetId: null });
    h.ptz.emit({ cameraId: "fake-1", moving: false, presetId: door.id });
    await waitFor(() => h.daemon.messages("pose").length === 2, 3000, "poses");
    expect(h.daemon.messages("pose")).toEqual([
      { type: "pose", cameraId: "fake-1", moving: true, presetId: null, poseEpoch: 1 },
      { type: "pose", cameraId: "fake-1", moving: false, presetId: door.id, poseEpoch: 2 },
    ]);
    expect(h.readConfig().runtime.cameras[0]?.pose).toEqual({
      moving: false,
      presetId: door.id,
      poseEpoch: 2,
    });
    // Poses have their own message: no new config revision for them.
    expect(h.daemon.messages("config")).toHaveLength(configs);

    // PTZ logs its startup pose without a pose change: the tick picks it up.
    const preset = h.services.db.db
      .insert(cameraPresets)
      .values({ cameraId: "fake-2", onvifToken: "2", name: "garden", createdMs: 1, updatedMs: 1 })
      .returning({ id: cameraPresets.id })
      .get();
    h.services.db.db
      .insert(cameraPoseLog)
      .values({
        cameraId: "fake-2",
        tsMs: Date.now(),
        event: "startup",
        presetId: preset.id,
        source: "system",
      })
      .run();
    await waitFor(
      () => h.daemon.messages("pose").find((p) => p.cameraId === "fake-2"),
      3000,
      "reconciled pose",
    );
    expect(h.daemon.messages("pose").at(-1)).toEqual({
      type: "pose",
      cameraId: "fake-2",
      moving: false,
      presetId: preset.id,
      poseEpoch: 1,
    });
  });

  it("sends settings, zone and detection changes as a new config revision", async () => {
    const h = await harness();
    await running(h);
    const rev = () => h.daemon.messages("config").at(-1)?.rev ?? 0;
    const first = rev();
    h.services.settings.patch({ analytics: { threshold: 0.9 } });
    await waitFor(() => rev() === first + 1, 3000, "settings revision");
    expect(h.daemon.messages("config").at(-1)?.settings.threshold).toBe(0.9);

    const now = Date.now();
    h.services.db.db
      .insert(zones)
      .values({
        cameraId: "fake-1",
        name: "bed",
        kind: "include",
        polygon: "[[0.1,0.1],[0.5,0.1],[0.3,0.4]]",
        createdMs: now,
        updatedMs: now,
      })
      .run();
    h.services.db.db
      .insert(detectionSettings)
      .values({ cameraId: "fake-2", enabled: false, overrides: '{"minScore":0.6}', updatedMs: now })
      .run();
    h.analytics.reloadConfig();
    await waitFor(() => rev() === first + 2, 3000, "zone revision");
    const config = h.daemon.messages("config").at(-1);
    expect(config?.zones.map((z) => z.cameraId)).toEqual(["fake-1"]);
    expect(config?.cameras[1]).toMatchObject({ enabled: false, detection: { minScore: 0.6 } });
    expect(h.readConfig().runtime.rev).toBe(first + 2);
    // Nothing changed: no new revision.
    h.analytics.reloadConfig();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rev()).toBe(first + 2);
    expect(analyticsStatusSchema.parse(h.analytics.analyticsStatus()).cameras[1]?.enabled).toBe(
      false,
    );
  });

  it("opens the main stream gate after the recorder held main, and closes it at once", async () => {
    const h = await harness({ analytics: { mainGateHoldMs: 200 } });
    await running(h);
    const main1 = "rtsp://127.0.0.1:28554/fake-1_main?video";
    const last = () => h.daemon.messages("config").at(-1);
    const mainUrls = () => last()?.cameras.map((c) => c.mainInputUrl);
    await waitFor(() => mainUrls() !== undefined, 3000, "first config");
    expect(mainUrls()).toEqual([null, null]);

    // Recording on the sub stream (degraded) never opens it.
    h.recorder.set("fake-2", "degraded", "sub");
    const t0 = Date.now();
    h.recorder.set("fake-1", "recording", "main");
    await waitFor(() => mainUrls()?.[0] === main1, 3000, "gate open");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
    expect(mainUrls()).toEqual([main1, null]);
    expect(h.readConfig().runtime.cameras[0]?.mainInputUrl).toBe(main1);

    // Degraded: closed by the recorder.state event itself, without waiting for a tick.
    h.recorder.set("fake-1", "degraded", "sub");
    expect(h.readConfig().runtime.cameras[0]?.mainInputUrl).toBeNull();
    await waitFor(() => mainUrls()?.[0] === null, 3000, "gate closed");
    // Back on main: the hold starts over.
    const t1 = Date.now();
    h.recorder.set("fake-1", "recording", "main");
    await waitFor(() => mainUrls()?.[0] === main1, 3000, "gate open again");
    expect(Date.now() - t1).toBeGreaterThanOrEqual(190);
  });

  it("restarts the main gate hold on recorder flaps seen before the daemon launches", async () => {
    const h = await harness({
      binary: false,
      model: false,
      analytics: { mainGateHoldMs: 1000, tickMs: 100 },
    });
    const realNow = h.services.clock.now;
    let now = 0;
    h.services.clock.now = () => now;
    try {
      await h.analytics.start();
      h.recorder.set("fake-1", "recording", "main");
      await new Promise((r) => setTimeout(r, 250)); // a tick sees it recording since 0
      now = 500;
      h.recorder.set("fake-1", "backoff", "main");
      now = 800;
      h.recorder.set("fake-1", "recording", "main");
      mkdirSync(join(h.dir, "bin"), { recursive: true });
      writeFileSync(h.binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      mkdirSync(join(h.dir, "models"), { recursive: true });
      writeFileSync(h.model, "x");
      now = 1200; // 1200 ms after the first sighting, but only 400 ms after the last restart
      await waitFor(() => h.analytics.analyticsStatus().state === "running", 3000, "launched");
      expect(h.readConfig().runtime.cameras[0]?.mainInputUrl).toBeNull();
      now = 1900; // the hold has now run out
      await waitFor(
        () => h.readConfig().runtime.cameras[0]?.mainInputUrl !== null,
        3000,
        "gate open",
      );
    } finally {
      h.services.clock.now = realNow;
    }
  });

  it("sends the main stream rates and a camera's tileFps override", async () => {
    const h = await harness({ yaml: "  tile_fps: 2\n  crop_fps: 2.5\n  main_on_cpu: true\n" });
    await running(h);
    const last = () => h.daemon.messages("config").at(-1);
    await waitFor(() => last() !== undefined, 3000, "first config");
    expect(last()?.settings).toMatchObject({ tileFps: 2, cropFps: 2.5 });
    expect(h.readConfig()).toMatchObject({ mainHwaccel: defaultMainHwaccel(), mainOnCpu: true });

    h.services.db.db
      .insert(detectionSettings)
      .values({ cameraId: "fake-2", enabled: true, overrides: '{"tileFps":0}', updatedMs: 1 })
      .run();
    h.analytics.reloadConfig();
    await waitFor(() => last()?.cameras[1]?.detection !== null, 3000, "override revision");
    expect(last()?.cameras[0]?.detection).toBeNull();
    expect(last()?.cameras[1]?.detection).toMatchObject({ tileFps: 0, cropFps: 2.5 });
  });

  it("pauses for talk-back until the daemon confirms, and resumes", async () => {
    const h = await harness({ daemon: { pauseReplyMs: 50 } });
    await running(h);
    const t0 = Date.now();
    await h.analytics.pauseForTalk("fake-1");
    const waited = Date.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(40);
    expect(waited).toBeLessThan(300);
    expect(h.daemon.messages("pause")).toMatchObject([{ cameraId: "fake-1", reason: "talk" }]);
    expect(h.analytics.isPaused("fake-1")).toBe(true);
    // In the file too, so a daemon restarted during the talk leaves the sub stream alone.
    expect(h.readConfig().runtime.cameras[0]?.paused).toBe(true);
    await waitFor(() => coverageRows(h, "fake-1").at(-1)?.state === "paused_talk", 3000, "gap");

    h.analytics.resume("fake-1");
    await waitFor(() => h.daemon.messages("resume").length === 1, 3000, "resume");
    expect(h.analytics.isPaused("fake-1")).toBe(false);
    expect(h.readConfig().runtime.cameras[0]?.paused).toBe(false);
    await waitFor(() => coverageRows(h, "fake-1").at(-1)?.state === "analysing", 3000, "back");
  });

  it("gives up waiting for the pause after the cap", async () => {
    expect(PAUSE_FOR_TALK_MAX_MS).toBe(2000);
    const h = await harness({ daemon: { pauseReplyMs: null } });
    await running(h);
    const t0 = Date.now();
    await h.analytics.pauseForTalk("fake-2");
    const waited = Date.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(290);
    expect(waited).toBeLessThan(1500);
    expect(h.analytics.isPaused("fake-2")).toBe(true);
  });

  it("does not wait when the daemon is not connected", async () => {
    const h = await harness({ model: false });
    await h.analytics.start();
    const t0 = Date.now();
    await h.analytics.pauseForTalk("fake-1");
    expect(Date.now() - t0).toBeLessThan(50);
    expect(h.analytics.isPaused("fake-1")).toBe(true);
    h.analytics.resume("fake-1");
    expect(h.analytics.isPaused("fake-1")).toBe(false);
    // Unknown cameras are ignored.
    await h.analytics.pauseForTalk("nope");
    expect(h.analytics.isPaused("nope")).toBe(false);
  });

  it("releases a waiting pause when the connection drops", async () => {
    const h = await harness({ daemon: { pauseReplyMs: null }, analytics: { pauseMaxMs: 5000 } });
    await running(h);
    const t0 = Date.now();
    const pause = h.analytics.pauseForTalk("fake-1");
    await waitFor(() => h.daemon.messages("pause").length === 1, 3000, "pause sent");
    h.daemon.disconnect();
    await pause;
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("analytics audio", () => {
  function audioRows(h: Harness, cameraId: string) {
    return h.services.db.db
      .select({ state: audioCoverage.state })
      .from(audioCoverage)
      .where(eq(audioCoverage.cameraId, cameraId))
      .orderBy(asc(audioCoverage.id))
      .all()
      .map((r) => r.state);
  }
  const episodeRow = (h: Harness, uuid: string) =>
    h.services.db.db.select().from(barkEpisodes).where(eq(barkEpisodes.uuid, uuid)).get();

  it("listens on the stream the recorder held for the hold time, never at once after a degrade", async () => {
    const h = await harness({ analytics: { audioGateHoldMs: 200 } });
    await running(h);
    const main1 = "rtsp://127.0.0.1:28554/fake-1_main?audio";
    const sub1 = "rtsp://127.0.0.1:28554/fake-1_sub?audio";
    const last = () => h.daemon.messages("config").at(-1);
    const audioUrls = () => last()?.cameras.map((c) => c.audioInputUrl);
    await waitFor(() => audioUrls() !== undefined, 3000, "first config");
    expect(audioUrls()).toEqual([null, null]);
    // The config file names the tagger (default: YAMNet under data_dir).
    expect(h.readConfig().audio).toEqual({
      tagger: {
        kind: "yamnet",
        path: join(h.dir, "models", "yamnet.onnx"),
        sha256: h.services.config.analytics.audio_model_sha256,
      },
      head: null,
      ep: "cpu",
    });

    const t0 = Date.now();
    h.recorder.set("fake-1", "recording", "main");
    await waitFor(() => audioUrls()?.[0] === main1, 3000, "audio on main");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
    // Degraded: cleared by the recorder.state event itself; sub only after its own hold.
    const t1 = Date.now();
    h.recorder.set("fake-1", "degraded", "sub");
    expect(h.readConfig().runtime.cameras[0]?.audioInputUrl).toBeNull();
    await waitFor(() => audioUrls()?.[0] === null, 3000, "audio cleared");
    await waitFor(() => audioUrls()?.[0] === sub1, 3000, "audio on sub");
    expect(Date.now() - t1).toBeGreaterThanOrEqual(190);
    h.recorder.set("fake-1", "stopped", null);
    await waitFor(() => audioUrls()?.[0] === null, 3000, "audio off");
  });

  it("sends partial audio settings changes as a new config revision", async () => {
    const h = await harness({
      analytics: { audioEpisode: { ...AUDIO_EPISODE_DEFAULTS, closeQuietMs: 1500 } },
    });
    await running(h);
    const rev = () => h.daemon.messages("config").at(-1)?.rev ?? 0;
    const first = rev();
    expect(h.daemon.messages("config").at(-1)?.settings.audio.closeQuietMs).toBe(1500);
    h.services.settings.patch({ analytics: { audio: { thresholds: { howl: 0.6 } } } });
    await waitFor(() => rev() === first + 1, 3000, "audio revision");
    expect(h.daemon.messages("config").at(-1)?.settings.audio).toMatchObject({
      enabled: true,
      thresholds: { bark: 0.35, howl: 0.6, whine: 0.3, growl: 0.3 },
      closeQuietMs: 1500,
    });
    h.services.db.db
      .insert(detectionSettings)
      .values({
        cameraId: "fake-2",
        enabled: true,
        overrides: '{"audioEnabled":false}',
        updatedMs: Date.now(),
      })
      .run();
    h.analytics.reloadConfig();
    await waitFor(() => rev() === first + 2, 3000, "override revision");
    expect(h.daemon.messages("config").at(-1)?.cameras[1]?.detection?.audio.enabled).toBe(false);
  });

  it("stores bark episodes, records audio coverage and reports audio health", async () => {
    const h = await harness({
      daemon: { audioModel: audioModelInfo({ name: "yamnet", headVersion: 2 }) },
      analytics: { backoff: { initialMs: 10_000, maxMs: 10_000 } },
    });
    await running(h);
    const status0 = analyticsStatusSchema.parse(h.analytics.analyticsStatus());
    expect(status0.audioModel).toEqual({
      name: "yamnet",
      sha256: "c".repeat(64),
      headVersion: 2,
      ep: { active: "cpu", error: null },
    });

    const now = Date.now();
    const ep = randomUUID();
    h.daemon.send(
      audioState("fake-1", "starting", null, now - 2000),
      audioState("fake-1", "listening", null, now - 1000),
      audioState("fake-2", "off", "disabled", now - 1000),
      barkStart(ep, "fake-1", now - 500),
    );
    await waitFor(() => episodeRow(h, ep), 3000, "open episode");
    const row = episodeRow(h, ep);
    expect(row).toMatchObject({ tagger: "yamnet", attribution: "pending", endMs: null });
    expect(h.events).toContainEqual({
      type: "bark.started",
      cameraId: "fake-1",
      episodeId: row?.id,
      kind: "bark",
      startMs: now - 500,
    });
    expect(audioRows(h, "fake-1")).toEqual(["no_stream", "listening"]);
    expect(audioRows(h, "fake-2")).toEqual(["disabled"]);

    h.daemon.send(
      health([
        { cameraId: "fake-1", state: "analysing", audio: audioHealth({ openEpisode: ep }) },
        { cameraId: "fake-2", state: "analysing", audio: audioHealth({ state: "off" }) },
      ]),
    );
    await waitFor(() => h.analytics.daemonHealth(), 3000, "health");
    const status = analyticsStatusSchema.parse(h.analytics.analyticsStatus());
    expect(status.cameras[0]?.audio).toEqual({
      state: "listening",
      levelDbfs: -55,
      floorDbfs: -62,
      gateOpenRatio: 0.25,
      inferMsP95: 9,
      chunksDropped: 2,
      restarts: 1,
      openEpisodeId: row?.id,
    });
    expect(status.cameras[1]?.audio).toMatchObject({ state: "off", openEpisodeId: null });

    const [end] = h.daemon.send(barkEnd(ep, "fake-1", now - 500, now + 1500));
    await waitFor(() => h.daemon.ackedSeq === end?.seq, 3000, "ack");
    expect(episodeRow(h, ep)).toMatchObject({ endReason: "quiet", attribution: "unattributed" });
    expect(h.events).toContainEqual({ type: "bark.ended", cameraId: "fake-1", episodeId: row?.id });
    h.daemon.send(
      health([
        { cameraId: "fake-1", state: "analysing", audio: audioHealth() },
        { cameraId: "fake-2", state: "analysing", audio: null },
      ]),
    );
    await waitFor(
      () => h.analytics.analyticsStatus().cameras[0]?.audio?.openEpisodeId === null,
      3000,
      "episode closed in health",
    );
    expect(h.analytics.analyticsStatus().cameras[1]?.audio).toBeNull();

    h.spawn.last()?.crash();
    await waitFor(() => audioRows(h, "fake-1").at(-1) === "daemon_down", 3000, "daemon_down");
    // fake-2 has audio switched on in the config, so it is down too.
    await waitFor(() => audioRows(h, "fake-2").at(-1) === "daemon_down", 3000, "fake-2 down");
    expect(analyticsStatusSchema.parse(h.analytics.analyticsStatus()).cameras[0]?.audio).toBeNull();
  });

  it("closes bark episodes of a previous daemon run once the new one is live", async () => {
    const h = await harness();
    const t0 = Date.now() - 60_000;
    h.services.db.db
      .insert(audioCoverage)
      .values({ cameraId: "fake-2", startMs: t0 - 10_000, endMs: t0 + 3000, state: "listening" })
      .run();
    const stale = h.services.db.db
      .insert(barkEpisodes)
      .values({
        uuid: randomUUID(),
        cameraId: "fake-2",
        bootId: "old-boot",
        startMs: t0,
        kind: "bark",
        tagger: "yamnet",
        createdMs: t0,
      })
      .returning({ id: barkEpisodes.id })
      .get();
    await running(h);
    h.daemon.send(health(BOTH));
    const closed = () =>
      h.services.db.db.select().from(barkEpisodes).where(eq(barkEpisodes.id, stale.id)).get();
    await waitFor(() => closed()?.endReason === "daemon_restart", 3000, "close-out");
    expect(closed()).toMatchObject({ endMs: t0 + 3000, attribution: "unattributed" });
    expect(h.events).toContainEqual({
      type: "bark.ended",
      cameraId: "fake-2",
      episodeId: stale.id,
    });
  });
});

describe("analytics embeddings", () => {
  it("writes the embedder block and settings.embed, creates the crops dir 0700 and reports embed", async () => {
    const h = await harness({
      yaml: "  embedder: fake\n",
      daemon: { embedModel: embedModelInfo() },
    });
    await running(h);
    const cropsDir = h.services.paths.cropsDir;
    expect(statSync(cropsDir).mode & 0o777).toBe(0o700);
    expect(h.readConfig().embedder).toEqual({
      embedder: { kind: "fake" },
      postureHead: null,
      pose: {
        kind: "rtmpose",
        path: join(h.services.paths.dataDir, "models", "rtmpose-m-ap10k.onnx"),
        sha256: RTMPOSE_M_AP10K_SHA256,
      },
      behaviourHead: null,
      cropDir: cropsDir,
      ep: "cpu",
      intraThreads: 1,
    });
    expect(h.daemon.messages("config").at(-1)?.settings.embed).toMatchObject({
      enabled: true,
      maxPerTrack: 24,
    });
    // The hello hands the embedder's model to identity (the gallery is keyed by it).
    expect(h.analytics.identity.status().model).toBe("fake");
    // Connected without a health yet: the hello's model, ready.
    expect(h.analytics.analyticsStatus().embed).toMatchObject({
      state: "ready",
      model: "fake",
      postureHead: false,
      inferP50Ms: null,
    });
    h.daemon.send(
      health(
        [
          { cameraId: "fake-1", state: "analysing" },
          { cameraId: "fake-2", state: "analysing" },
        ],
        undefined,
        embedHealth({ queued: 2, dropped: 3, inferMs: [40, 10, 30, 20] }),
      ),
    );
    await waitFor(() => h.analytics.analyticsStatus().embed?.queued === 2, 3000, "embed health");
    expect(analyticsStatusSchema.parse(h.analytics.analyticsStatus()).embed).toEqual({
      state: "ready",
      reason: null,
      model: "fake",
      ep: { active: "cpu", error: null },
      postureHead: false,
      inferP50Ms: 20,
      inferP95Ms: 40,
      queued: 2,
      embedded: 10,
      dropped: 3,
      cropWriteErrors: 0,
      pose: null,
      behaviourQueued: 0,
      behaviourDropped: 0,
    });

    // identity.enabled off turns the daemon's embeddings off.
    const rev = h.daemon.messages("config").at(-1)?.rev ?? 0;
    h.services.settings.patch({ analytics: { identity: { enabled: false } } });
    await waitFor(() => (h.daemon.messages("config").at(-1)?.rev ?? 0) > rev, 3000, "new rev");
    expect(h.daemon.messages("config").at(-1)?.settings.embed.enabled).toBe(false);

    h.spawn.last()?.crash();
    await waitFor(() => h.analytics.analyticsStatus().embed === null, 3000, "embed gone");
  });

  it("reports no embed and writes no embedder block when embeddings are off", async () => {
    const h = await harness({ yaml: '  embedder: "off"\n' });
    await running(h);
    expect(h.readConfig().embedder).toBeNull();
    expect(existsSync(h.services.paths.cropsDir)).toBe(false);
    expect(h.analytics.analyticsStatus().embed).toBeNull();
  });
});

describe("analytics behaviour (phase 6)", () => {
  it("scores behaviour windows through the daemon and reports the pose model", async () => {
    const h = await harness({
      yaml: "  embedder: fake\n",
      daemon: {
        embedModel: embedModelInfo(),
        poseModel: poseModelInfo(),
        behaviourHead: behaviourHeadInfo(),
      },
      analytics: { behaviour: { scoreTickMs: 60_000 } },
    });
    h.daemon.behaviourScorer = (_w, head) =>
      head.classes.map((c) => (c === "digging" ? 0.9 : 0.1 / 3));
    await running(h);
    const db = h.services.db.db;
    const { id } = insertTrack(db, { startMs: 1_000_000, endMs: 1_020_000 });
    insertSamples(db, id, 1_001_000, 16, { pose: true });
    h.analytics.behaviour.scoreNow();
    await waitFor(
      () => db.select().from(behaviourWindows).all().length > 0,
      3000,
      "scored windows",
    );
    expect(h.daemon.messages("behaviour.score")).toHaveLength(1);
    await waitFor(() => db.select().from(behaviourSegments).all().length > 0, 3000, "segments");
    expect(db.select().from(behaviourSegments).all()[0]).toMatchObject({
      trackId: id,
      kind: "digging",
      headSha: "b".repeat(64),
    });
    expect(h.analytics.behaviour.status()).toMatchObject({ state: "ready" });
    expect(analyticsStatusSchema.parse(h.analytics.analyticsStatus()).embed?.pose).toMatchObject({
      state: "ready",
      model: `fake-pose:${"f".repeat(12)}`,
    });
    // Pose model names map to their stored key (with the sha) for new rows.
    expect(h.analytics.identity.modelKey("fake-pose")).toBe(`fake-pose:${"f".repeat(12)}`);
  });
});

import { auditLog, cameraStreams, cameras, settings } from "@doggodash/db";
import {
  type CameraSummary,
  defaultAnalyticsSettings,
  defaultBehaviourSettings,
  defaultStatsSettings,
  defaultVlmSettings,
  type ProcessStatus,
  type RecorderState,
} from "@doggodash/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BackupService } from "../../src/backup/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import type { Go2rtcService } from "../../src/go2rtc/index.js";
import type { HealthService } from "../../src/health/index.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { PtzService } from "../../src/ptz/index.js";
import { type RecorderService, STOPPED_RECORDER } from "../../src/recorder/index.js";
import { createAreas, type Services, stubComponent } from "../../src/services.js";
import { createSystem, parseFfmpegVersion } from "../../src/system/index.js";
import { createTalkback } from "../../src/talkback/index.js";
import { tempDir, testServices } from "../helpers.js";
import { AUTHED, fakeAuth } from "../notify/fakes.js";

const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);

const RECORDING: RecorderState = {
  state: "recording",
  stream: "main",
  runId: "run-1",
  lastSegmentEndMs: T0 - 5000,
  restarts24h: 2,
  lastError: null,
};

const GO2RTC_PROCESS: ProcessStatus = {
  name: "go2rtc",
  state: "running",
  pid: 4242,
  restarts24h: 0,
  uptimeMs: 60_000,
  recentLog: ["INF [rtsp] listen addr=127.0.0.1:8554"],
};

describe("system area", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;
  let calls: string[];

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    calls = [];
    services = testServices(dir, {
      extraServerYaml: "notify:\n  disk_low: false\n",
      areas: (core) => {
        const base = createAreas(core);
        const go2rtc: Go2rtcService = {
          ...stubComponent("go2rtc"),
          async reload() {
            calls.push("go2rtc.reload");
          },
          apiUrl: (path) => `http://127.0.0.1:1/${path}`,
          apiHeaders: () => ({}),
          wsUrl: () => "ws://127.0.0.1:1/api/ws",
          rtspUrl: () => "rtsp://127.0.0.1:1/x",
          version: () => "1.10.0",
          processStatus: () => GO2RTC_PROCESS,
        };
        const recorder: RecorderService = {
          ...stubComponent("recorder"),
          state: (id) => (id === "fake-1" ? RECORDING : STOPPED_RECORDER),
          async startCamera(id) {
            calls.push(`recorder.start:${id}`);
          },
          async stopCamera(id) {
            calls.push(`recorder.stop:${id}`);
          },
          openFiles: () => new Set<string>(),
          processes: () => [
            { name: "recorder-fake-1", state: "running", restarts24h: 2, recentLog: [] },
          ],
        };
        const health: HealthService = {
          ...stubComponent("health"),
          cameraStatus: (id) =>
            id === "fake-1"
              ? { state: "online", sinceMs: T0 - 60_000 }
              : { state: "unknown", sinceMs: T0 },
          streamState: (id, kind) => (id === "fake-1" && kind === "main" ? "online" : "idle"),
        };
        const ptz: PtzService = {
          ...stubComponent("ptz"),
          available: (id) => id === "fake-1",
          isMoving: () => false,
          onPoseChange: () => () => {},
        };
        const backup: BackupService = {
          ...stubComponent("backup"),
          runNow: async () => "",
          lastBackupMs: () => T0 - 3_600_000,
        };
        const talkback = createTalkback({
          ...core,
          go2rtc,
          live: base.live,
          analytics: base.analytics,
        });
        const system = createSystem(
          { ...core, go2rtc, recorder, health, ptz, talkback, notify: base.notify, backup },
          { ffmpegVersion: async () => "8.0.1" },
        );
        return { auth: fakeAuth(core), go2rtc, recorder, health, ptz, talkback, backup, system };
      },
    });
    reconcileCameras(services.db.db, services.cameras, T0);
    services.db.db
      .update(cameraStreams)
      .set({
        width: 2880,
        height: 1620,
        fps: 20,
        videoCodec: "h264",
        audioCodec: "pcm_alaw",
        updatedMs: T0,
      })
      .where(and(eq(cameraStreams.cameraId, "fake-1"), eq(cameraStreams.kind, "main")))
      .run();
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    services.db.sqlite.close();
    cleanup();
  });

  const get = (url: string) => app.inject({ method: "GET", url, ...AUTHED });
  const patch = (url: string, body: unknown) =>
    app.inject({
      method: "PATCH",
      url,
      ...AUTHED,
      headers: { ...AUTHED.headers, "content-type": "application/json" },
      payload: JSON.stringify(body),
    });
  const auditRows = () => services.db.db.select().from(auditLog).all();

  it("lists camera summaries in sort order", async () => {
    const res = await get("/api/cameras");
    expect(res.statusCode).toBe(200);
    const list = res.json() as CameraSummary[];
    expect(list.map((c) => c.id)).toEqual(["fake-1", "fake-2"]);
    expect(list[0]).toEqual({
      id: "fake-1",
      name: "Fake 1",
      enabled: true,
      sortOrder: 0,
      status: { state: "online", sinceMs: T0 - 60_000 },
      recording: RECORDING,
      streams: [
        {
          kind: "main",
          width: 2880,
          height: 1620,
          fps: 20,
          videoCodec: "h264",
          audioCodec: "pcm_alaw",
          state: "online",
        },
        {
          kind: "sub",
          width: null,
          height: null,
          fps: null,
          videoCodec: null,
          audioCodec: null,
          state: "idle",
        },
      ],
      ptz: { available: true, moving: false },
      talkback: { available: false },
    });
    expect(list[1]?.recording.state).toBe("stopped");
    expect(list[1]?.status.state).toBe("unknown");
  });

  it("gets one camera; unknown and archived cameras are 404", async () => {
    expect((await get("/api/cameras/fake-2")).json().name).toBe("Fake 2");
    const missing = await get("/api/cameras/nope");
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({
      error: { code: "camera_not_found", message: "no such camera" },
    });
    services.db.db.update(cameras).set({ archivedMs: T0 }).where(eq(cameras.id, "fake-2")).run();
    expect((await get("/api/cameras/fake-2")).statusCode).toBe(404);
    expect((await get("/api/cameras")).json()).toHaveLength(1);
    expect((await patch("/api/cameras/fake-2", { name: "x" })).statusCode).toBe(404);
  });

  it("renames and reorders without touching go2rtc or the recorder, and audits it", async () => {
    const res = await patch("/api/cameras/fake-2", { name: "  Back gate ", sortOrder: -1 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "fake-2", name: "Back gate", sortOrder: -1 });
    expect(calls).toEqual([]);
    expect(((await get("/api/cameras")).json() as CameraSummary[]).map((c) => c.id)).toEqual([
      "fake-2",
      "fake-1",
    ]);
    const [row] = auditRows();
    expect(row).toMatchObject({
      actor: "user",
      userId: 1,
      action: "camera.update",
      cameraId: "fake-2",
      ip: "127.0.0.1",
    });
    expect(JSON.parse(row?.detail ?? "null")).toEqual({
      changes: { name: { from: "Fake 2", to: "Back gate" }, sortOrder: { from: 1, to: -1 } },
    });
  });

  it("disabling stops the recorder then reloads go2rtc; enabling does the reverse", async () => {
    const off = await patch("/api/cameras/fake-1", { enabled: false });
    expect(off.statusCode).toBe(200);
    expect(off.json().enabled).toBe(false);
    expect(calls).toEqual(["recorder.stop:fake-1", "go2rtc.reload"]);

    const same = await patch("/api/cameras/fake-1", { enabled: false });
    expect(same.statusCode).toBe(200);
    expect(calls).toHaveLength(2); // nothing changed, nothing applied
    expect(auditRows()).toHaveLength(1);

    const on = await patch("/api/cameras/fake-1", { enabled: true });
    expect(on.json().enabled).toBe(true);
    expect(calls).toEqual([
      "recorder.stop:fake-1",
      "go2rtc.reload",
      "go2rtc.reload",
      "recorder.start:fake-1",
    ]);
    expect(auditRows().map((r) => JSON.parse(r.detail ?? "null"))).toEqual([
      { changes: { enabled: { from: true, to: false } } },
      { changes: { enabled: { from: false, to: true } } },
    ]);
  });

  it("applies quick toggles one at a time, in order", async () => {
    const results = await Promise.all([
      services.system.updateCamera("fake-1", { enabled: false }, { userId: 1, ip: null }),
      services.system.updateCamera("fake-1", { enabled: true }, { userId: 1, ip: null }),
    ]);
    // each summary is read after its change was applied: both show the final state
    expect(results.map((r) => r?.enabled)).toEqual([true, true]);
    expect(calls).toEqual([
      "recorder.stop:fake-1",
      "go2rtc.reload",
      "go2rtc.reload",
      "recorder.start:fake-1",
    ]);
  });

  it("validates PATCH bodies", async () => {
    for (const body of [{}, { name: "   " }, { name: "x", extra: 1 }, { enabled: "yes" }]) {
      const res = await patch("/api/cameras/fake-1", body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe("invalid_request");
    }
    expect(calls).toEqual([]);
  });

  it("reports processes, versions and the database", async () => {
    await services.system.start();
    await new Promise((resolve) => setImmediate(resolve));
    const res = await get("/api/system/status");
    expect(res.statusCode).toBe(200);
    const status = res.json();
    expect(status.processes).toEqual([
      GO2RTC_PROCESS,
      { name: "recorder-fake-1", state: "running", restarts24h: 2, recentLog: [] },
    ]);
    expect(status.go2rtcVersion).toBe("1.10.0");
    expect(status.db.lastBackupMs).toBe(T0 - 3_600_000);
    expect(status.db.bytes).toBeGreaterThan(0);
    expect(status.versions).toEqual({
      app: expect.any(String),
      node: process.versions.node,
      ffmpeg: "8.0.1",
      go2rtc: "1.10.0",
    });
    await services.system.stop();
  });

  it("parses ffmpeg -version", () => {
    expect(parseFfmpegVersion("ffmpeg version 8.0.1 Copyright (c) 2000-2025\nbuilt with")).toBe(
      "8.0.1",
    );
    expect(parseFfmpegVersion("nope")).toBeNull();
  });

  it("settings: row > server yaml > default, audited", async () => {
    const initial = await get("/api/settings");
    expect(initial.json()).toEqual({
      retentionDays: 14, // default
      minFreeGib: 100,
      minFreePercent: 10,
      notify: {
        cameraOffline: true,
        diskLow: false, // yaml
        recorderDegraded: true,
        anomalies: true,
        longBark: true,
        unknownAnimal: true,
        dailyDigest: false,
      },
      // Phase 6: behaviour settings, retention null (follow retentionDays), VLM off.
      analytics: { ...defaultAnalyticsSettings(), behaviour: defaultBehaviourSettings() },
      stats: defaultStatsSettings(),
      retention: null,
      vlm: defaultVlmSettings(),
    });

    const res = await patch("/api/settings", {
      retentionDays: 30,
      notify: { cameraOffline: false },
    });
    expect(res.statusCode).toBe(200);
    const expected = {
      retentionDays: 30,
      minFreeGib: 100,
      minFreePercent: 10,
      notify: {
        cameraOffline: false,
        diskLow: false,
        recorderDegraded: true,
        anomalies: true,
        longBark: true,
        unknownAnimal: true,
        dailyDigest: false,
      },
      // Phase 6: behaviour settings, retention null (follow retentionDays), VLM off.
      analytics: { ...defaultAnalyticsSettings(), behaviour: defaultBehaviourSettings() },
      stats: defaultStatsSettings(),
      retention: null,
      vlm: defaultVlmSettings(),
    };
    expect(res.json()).toEqual(expected);
    expect((await get("/api/settings")).json()).toEqual(expected);
    expect(
      services.db.db
        .select()
        .from(settings)
        .all()
        .map((r) => [r.key, r.value]),
    ).toEqual([
      ["retentionDays", "30"],
      ["notify.cameraOffline", "false"],
    ]);
    // a row overrides the yaml too
    await patch("/api/settings", { notify: { diskLow: true } });
    expect(services.settings.get().notify.diskLow).toBe(true);

    const audit = auditRows().map((r) => [r.action, JSON.parse(r.detail ?? "null")]);
    expect(audit).toEqual([
      [
        "settings.update",
        {
          changes: {
            retentionDays: { from: 14, to: 30 },
            "notify.cameraOffline": { from: true, to: false },
          },
        },
      ],
      ["settings.update", { changes: { "notify.diskLow": { from: false, to: true } } }],
    ]);

    await patch("/api/settings", { analytics: { classes: ["dog", "cat"] } });
    expect(services.settings.get().analytics.classes).toEqual(["dog", "cat"]);
    expect(
      auditRows()
        .map((r) => JSON.parse(r.detail ?? "null"))
        .at(-1),
    ).toEqual({
      changes: {
        "analytics.classes": { from: ["dog", "cat", "person", "bird"], to: ["dog", "cat"] },
      },
    });

    // Phase 5: the stats toggles and the stats object are audited too.
    await patch("/api/settings", {
      notify: { longBark: false },
      stats: { alerts: { maxPerHour: 3 } },
    });
    const statsChange = auditRows()
      .map((r) => JSON.parse(r.detail ?? "null"))
      .at(-1);
    expect(statsChange.changes["notify.longBark"]).toEqual({ from: true, to: false });
    expect(statsChange.changes["stats.alerts"].from.maxPerHour).toBe(6);
    expect(statsChange.changes["stats.alerts"].to.maxPerHour).toBe(3);
    expect(Object.keys(statsChange.changes).sort()).toEqual(["notify.longBark", "stats.alerts"]);

    for (const body of [
      {},
      { retentionDays: 0 },
      { minFreePercent: 95 },
      { notify: { x: true } },
      { analytics: {} },
      { analytics: { minScore: 2 } },
      // Merged with the stored defaults (event 90, track 365): track < event is refused.
      { analytics: { trackRetentionDays: 30 } },
      { analytics: { eventRetentionDays: 400 } },
    ]) {
      expect((await patch("/api/settings", body)).statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it("pages the audit log newest first with parsed details", async () => {
    for (let i = 0; i < 4; i++) {
      services.db.db
        .insert(auditLog)
        .values({
          tsMs: T0 + i,
          actor: i % 2 ? "user" : "system",
          userId: i % 2 ? 1 : null,
          action: `test.${i}`,
          cameraId: i === 3 ? "fake-1" : null,
          detail: i === 0 ? null : JSON.stringify({ n: i }),
          ip: null,
        })
        .run();
    }
    const first = await get("/api/audit?limit=3");
    expect(first.statusCode).toBe(200);
    const page = first.json() as { id: number; action: string; detail: unknown }[];
    expect(page.map((e) => [e.action, e.detail])).toEqual([
      ["test.3", { n: 3 }],
      ["test.2", { n: 2 }],
      ["test.1", { n: 1 }],
    ]);
    const rest = await get(`/api/audit?before=${page[2]?.id}`);
    expect(rest.json()).toEqual([
      {
        id: expect.any(Number),
        tsMs: T0,
        actor: "system",
        userId: null,
        action: "test.0",
        cameraId: null,
        detail: null,
        ip: null,
      },
    ]);
  });

  it("needs a session", async () => {
    for (const url of ["/api/cameras", "/api/system/status", "/api/settings", "/api/audit"]) {
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }
  });
});

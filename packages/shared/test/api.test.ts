import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as api from "../src/api/index.js";
import { cameraSchema } from "../src/index.js";

const T0 = 1_764_000_000_000;
const MIN = 60_000;

interface Sample {
  in: unknown;
  /** Expected parse result when it differs from the input (coercion, defaults). */
  out?: unknown;
}
const same = (...values: unknown[]): Sample[] => values.map((v) => ({ in: v }));

const recorder = {
  state: "recording",
  stream: "main",
  runId: "4f0c1d2e-run",
  lastSegmentEndMs: T0,
  restarts24h: 0,
  lastError: null,
};
const idleRecorder = {
  state: "stopped",
  stream: null,
  runId: null,
  lastSegmentEndMs: null,
  restarts24h: 3,
  lastError: "exit 1",
};
const mainStream = {
  kind: "main",
  width: 2880,
  height: 1620,
  fps: 20,
  videoCodec: "h264",
  audioCodec: "aac",
  state: "online",
};
const subStream = {
  kind: "sub",
  width: null,
  height: null,
  fps: null,
  videoCodec: null,
  audioCodec: null,
  state: "unknown",
};
const camera = {
  id: "garden-1",
  name: "Garden 1",
  enabled: true,
  sortOrder: 0,
  status: { state: "online", sinceMs: T0 },
  recording: recorder,
  streams: [mainStream, subStream],
  ptz: { available: true, moving: false },
  talkback: { available: false },
};
const segment = { id: 7, startMs: T0, endMs: T0 + MIN, stream: "main", hasGap: false };
const position = { pan: -0.25, tilt: 0.5, zoom: 0 };
const preset = { id: 3, name: "Lawn", position };
const poseEntry = {
  id: 1,
  tsMs: T0,
  event: "move_end",
  position,
  presetId: 3,
  source: "user",
  userId: 1,
};
const notification = {
  id: 9,
  tsMs: T0,
  kind: "camera_offline",
  cameraId: "garden-1",
  title: "Garden 1 offline",
  body: "No video for 2 min",
  priority: 4,
  sentMs: null,
  attempts: 1,
  error: "connect refused",
};
const audit = {
  id: 5,
  tsMs: T0,
  actor: "user",
  userId: 1,
  action: "auth.login",
  cameraId: null,
  detail: { ok: true, n: [1, "two", null] },
  ip: "127.0.0.1",
};
const settings = {
  retentionDays: 14,
  minFreeGib: 100,
  minFreePercent: 10,
  notify: { cameraOffline: true, diskLow: true, recorderDegraded: false },
};

/** One entry per exported schema; the coverage test fails when a schema has none. */
const FIXTURES: Record<string, Sample[]> = {
  // common
  cameraIdSchema: same("garden-1", "a"),
  msSchema: same(0, T0),
  countSchema: same(0, 123_456_789_012),
  dbIdSchema: same(1, 42),
  streamKindSchema: same("main", "sub"),
  daySchema: same("2026-12-03"),
  queryMsSchema: [{ in: String(T0), out: T0 }, { in: T0 }],
  apiErrorSchema: same({ error: { code: "not_found", message: "no such camera" } }),
  cameraParamsSchema: same({ cameraId: "garden-2" }),
  // auth
  usernameSchema: same("owner", "a.b_c@d-e"),
  newPasswordSchema: same("correct horse battery"),
  authUserSchema: same({ id: 1, username: "owner" }),
  authStateSchema: same(
    { setupRequired: true, authenticated: false },
    { setupRequired: false, authenticated: true, user: { id: 1, username: "owner" } },
  ),
  setupRequestSchema: same({
    setupToken: "abcdefghijklmnopqrstuvwx",
    username: "owner",
    password: "correct horse battery",
  }),
  loginRequestSchema: same({ username: "owner", password: "x" }),
  changePasswordRequestSchema: same({
    currentPassword: "old",
    newPassword: "correct horse battery",
  }),
  // cameras
  cameraStateSchema: same("online", "offline", "unknown"),
  streamHealthStateSchema: same("online", "offline", "idle", "degraded"),
  recorderStateNameSchema: same("recording", "degraded", "starting", "backoff", "stopped", "error"),
  recorderStateSchema: same(recorder, idleRecorder),
  cameraStreamSchema: same(mainStream, subStream),
  cameraSummarySchema: same(camera),
  cameraListSchema: same([], [camera, { ...camera, id: "garden-2", sortOrder: 1 }]),
  cameraPatchSchema: same({ name: "Back lawn" }, { enabled: false, sortOrder: 2 }),
  // live
  liveParamsSchema: same({ cameraId: "garden-1", kind: "sub" }),
  // recordings
  timelineQuerySchema: [
    { in: { from: String(T0), to: String(T0 + 60 * MIN) }, out: { from: T0, to: T0 + 60 * MIN } },
  ],
  recordingDaysQuerySchema: same({ from: T0, to: T0 + 30 * 24 * 60 * MIN }),
  vodQuerySchema: same({ from: T0, to: T0 + 6 * 60 * MIN }),
  timelineSegmentSchema: same(segment, { ...segment, stream: "sub", hasGap: true }),
  gapSchema: same({ startMs: T0, endMs: T0 + MIN }),
  timelineSchema: same(
    { segments: [], gaps: [] },
    { segments: [segment], gaps: [{ startMs: T0 + MIN, endMs: T0 + 2 * MIN }] },
  ),
  recordingDaySchema: same({ day: "2026-12-03", bytes: 1_000_000, recordedMs: 3_600_000 }),
  recordingDaysSchema: same([{ day: "2026-12-03", bytes: 0, recordedMs: 0 }]),
  atQuerySchema: [{ in: { t: String(T0) }, out: { t: T0 } }],
  atResponseSchema: same({ segmentId: 7, offsetMs: 1500 }),
  atNotFoundSchema: same(
    { error: { code: "not_found", message: "nothing recorded" } },
    { error: { code: "not_found", message: "nothing recorded" }, nextStartMs: T0 },
  ),
  segmentParamsSchema: [{ in: { segmentId: "7" }, out: { segmentId: 7 } }],
  clipIdSchema: same("Zk3_9-abcdEF"),
  clipParamsSchema: same({ clipId: "Zk3_9-abcdEF" }),
  createClipRequestSchema: same({ cameraId: "garden-1", fromMs: T0, toMs: T0 + 30 * MIN }),
  createClipResponseSchema: same({ clipId: "Zk3_9-abcdEF" }),
  clipStateSchema: same("queued", "running", "done", "failed"),
  clipStatusSchema: same(
    { clipId: "Zk3_9-abcdEF", state: "queued" },
    { clipId: "Zk3_9-abcdEF", state: "done", bytes: 1234 },
    { clipId: "Zk3_9-abcdEF", state: "failed", error: "no segments" },
  ),
  // ptz
  ptzPositionSchema: same(position),
  presetSchema: same(preset, { id: 4, name: "Gate" }),
  ptzStateSchema: same(
    { position, moving: true, presets: [preset] },
    { position: null, moving: false, presets: [] },
  ),
  ptzMoveRequestSchema: same({ pan: 1, tilt: -1 }, { pan: 0, tilt: 0.3, zoom: -0.5 }),
  presetCreateRequestSchema: same({ name: "Lawn" }),
  presetParamsSchema: [
    { in: { cameraId: "garden-1", presetId: "3" }, out: { cameraId: "garden-1", presetId: 3 } },
  ],
  poseEventSchema: same("startup", "move_start", "move_end", "goto_preset", "external_move"),
  poseSourceSchema: same("user", "system", "detected"),
  poseLogQuerySchema: [
    { in: {}, out: { limit: 200 } },
    { in: { from: String(T0), limit: "10" }, out: { from: T0, limit: 10 } },
  ],
  poseLogEntrySchema: same(poseEntry, {
    ...poseEntry,
    event: "external_move",
    position: null,
    presetId: null,
    source: "detected",
    userId: null,
  }),
  poseLogSchema: same([poseEntry]),
  // storage
  storageSchema: same(
    {
      volume: {
        path: "/Volumes/DoggoDash/recordings",
        mounted: true,
        totalBytes: 4e12,
        freeBytes: 2e12,
      },
      thresholdBytes: 400_000_000_000,
      retentionDays: 14,
      cameras: [{ cameraId: "garden-1", bytes: 5e11, oldestMs: T0, gbPerDay7d: 33.5 }],
      projectedDaysLeft: 58.2,
      lastRetentionRun: { atMs: T0, deletedSegments: 12, freedBytes: 9_000_000 },
    },
    {
      volume: {
        path: "/Volumes/DoggoDash/recordings",
        mounted: false,
        totalBytes: null,
        freeBytes: null,
      },
      thresholdBytes: 0,
      retentionDays: 1,
      cameras: [],
      projectedDaysLeft: null,
      lastRetentionRun: null,
    },
  ),
  storageDailyQuerySchema: [
    { in: {}, out: { days: 30 } },
    { in: { days: "7" }, out: { days: 7 } },
  ],
  storageDailyEntrySchema: same({ day: "2026-12-03", cameraId: "garden-2", bytes: 42 }),
  storageDailySchema: same([]),
  // system
  healthResponseSchema: same({ ok: true }),
  processStateSchema: same("starting", "running", "backoff", "stopping", "stopped", "failed"),
  processStatusSchema: same(
    { name: "go2rtc", state: "running", pid: 123, restarts24h: 0, uptimeMs: 1000, recentLog: [] },
    {
      name: "recorder:garden-1",
      state: "backoff",
      restarts24h: 4,
      lastExitCode: 1,
      recentLog: ["rtsp://user:***@127.0.0.1:8554/garden-1_main: Connection refused"],
    },
    {
      name: "recorder:garden-2",
      state: "stopped",
      restarts24h: 0,
      lastSignal: "SIGKILL",
      recentLog: [],
    },
  ),
  systemStatusSchema: same({
    processes: [],
    go2rtcVersion: "1.10.0",
    db: { bytes: 1_048_576, lastBackupMs: null },
    versions: { app: "0.0.0", node: "26.13.1" },
  }),
  streamHealthQuerySchema: [
    {
      in: { cameraId: "garden-1", from: String(T0), to: String(T0 + 24 * 60 * MIN) },
      out: { cameraId: "garden-1", from: T0, to: T0 + 24 * 60 * MIN },
    },
  ],
  streamHealthEntrySchema: same(
    { minuteMs: T0, kind: "main", state: "online", kbps: 2100.5, fps: 20 },
    { minuteMs: T0, kind: "sub", state: "idle", kbps: null, fps: null },
  ),
  streamHealthSchema: same([]),
  notifyTogglesSchema: same(settings.notify),
  settingsSchema: same(settings, { ...settings, minFreeGib: 0.5, minFreePercent: 0 }),
  settingsPatchSchema: same({ retentionDays: 30 }, { notify: { diskLow: false } }),
  notificationKindSchema: same("camera_offline", "go2rtc_crashloop", "test"),
  notificationSchema: same(notification, {
    ...notification,
    kind: "disk_low",
    cameraId: null,
    sentMs: T0,
    error: null,
  }),
  notificationsQuerySchema: [
    { in: {}, out: { limit: 50 } },
    { in: { before: "100", limit: "20" }, out: { before: 100, limit: 20 } },
  ],
  notificationListSchema: same([notification]),
  auditEntrySchema: same(audit, {
    ...audit,
    actor: "system",
    userId: null,
    detail: null,
    ip: null,
  }),
  auditQuerySchema: [{ in: { limit: "500" }, out: { limit: 500 } }],
  auditListSchema: same([audit]),
  // events
  serverEventSchema: same(
    { type: "camera.status", cameraId: "garden-1", state: "offline", sinceMs: T0 },
    { type: "recorder.state", cameraId: "garden-1", recorder },
    { type: "segment.indexed", cameraId: "garden-1", segment },
    { type: "ptz.moving", cameraId: "garden-2" },
    { type: "ptz.stopped", cameraId: "garden-2", position, presetId: null },
    { type: "storage.updated" },
    { type: "notification.created", notification },
  ),
};

const exportedSchemas = Object.entries(api as Record<string, unknown>).filter(
  (entry): entry is [string, z.ZodType] => entry[1] instanceof z.ZodType,
);

describe("API schemas round-trip", () => {
  it("has a fixture for every exported schema and no stale fixtures", () => {
    const names = exportedSchemas.map(([name]) => name).sort();
    expect(Object.keys(FIXTURES).sort()).toEqual(names);
  });

  for (const [name, schema] of exportedSchemas) {
    it(name, () => {
      const samples = FIXTURES[name] ?? [];
      expect(samples.length).toBeGreaterThan(0);
      for (const sample of samples) {
        const parsed = schema.parse(sample.in);
        expect(parsed).toEqual(sample.out ?? sample.in);
        // What the server serialises, the client parses back to the same value.
        expect(schema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
      }
    });
  }
});

describe("API schemas reject bad input", () => {
  const rejects = (schema: z.ZodType, value: unknown) =>
    expect(schema.safeParse(value).success).toBe(false);

  it("request bodies reject unknown keys", () => {
    rejects(api.loginRequestSchema, { username: "a", password: "b", admin: true });
    rejects(api.setupRequestSchema, {
      setupToken: "t",
      username: "owner",
      password: "correct horse battery",
      role: "x",
    });
    rejects(api.ptzMoveRequestSchema, { pan: 0, tilt: 0, speed: 1 });
    rejects(api.createClipRequestSchema, { cameraId: "a", fromMs: 0, toMs: 1, path: "/etc" });
    rejects(api.settingsPatchSchema, { notify: { everything: true } });
    rejects(api.cameraPatchSchema, { id: "other" });
  });

  it("enforces password and username rules", () => {
    const base = { setupToken: "t", username: "owner", password: "correct horse battery" };
    rejects(api.setupRequestSchema, { ...base, password: "short" });
    rejects(api.setupRequestSchema, { ...base, username: "has space" });
    rejects(api.changePasswordRequestSchema, { currentPassword: "x", newPassword: "elevenchars" });
    expect(api.newPasswordSchema.safeParse("x".repeat(api.PASSWORD_MIN_LENGTH)).success).toBe(true);
  });

  it("rejects empty patches", () => {
    rejects(api.cameraPatchSchema, {});
    rejects(api.settingsPatchSchema, {});
    rejects(api.cameraPatchSchema, { name: "   " });
  });

  it("bounds settings and PTZ values", () => {
    rejects(api.settingsPatchSchema, { retentionDays: 0 });
    rejects(api.settingsPatchSchema, { retentionDays: 366 });
    rejects(api.settingsPatchSchema, { minFreePercent: 91 });
    rejects(api.ptzMoveRequestSchema, { pan: 1.01, tilt: 0 });
    rejects(api.ptzMoveRequestSchema, { pan: 0, tilt: Number.NaN });
  });

  it("enforces time ranges and spans", () => {
    rejects(api.timelineQuerySchema, { from: T0, to: T0 });
    rejects(api.timelineQuerySchema, { from: T0, to: T0 + api.TIMELINE_MAX_SPAN_MS + 1 });
    expect(
      api.timelineQuerySchema.safeParse({ from: T0, to: T0 + api.TIMELINE_MAX_SPAN_MS }).success,
    ).toBe(true);
    rejects(api.vodQuerySchema, { from: T0, to: T0 + api.VOD_MAX_SPAN_MS + 1 });
    rejects(api.createClipRequestSchema, { cameraId: "a", fromMs: T0, toMs: T0 - 1 });
    rejects(api.createClipRequestSchema, {
      cameraId: "a",
      fromMs: T0,
      toMs: T0 + api.CLIP_MAX_SPAN_MS + 1,
    });
    rejects(api.streamHealthQuerySchema, { cameraId: "a", from: 0, to: 8 * 24 * 60 * MIN });
  });

  it("accepts only integer text in queries and params", () => {
    for (const bad of ["", "12abc", "1.5", "-1", " 12", "1e3"]) {
      rejects(api.atQuerySchema, { t: bad });
    }
    rejects(api.segmentParamsSchema, { segmentId: "0" });
    rejects(api.poseLogQuerySchema, { limit: "1001" });
    rejects(api.atQuerySchema, {});
  });

  it("camera ids follow the camera config slug rule", () => {
    for (const id of [
      "garden-1",
      "a",
      "x".repeat(32),
      "Garden",
      "1cam",
      "a_b",
      "x".repeat(33),
      "",
    ]) {
      expect(api.cameraIdSchema.safeParse(id).success).toBe(
        cameraSchema.shape.id.safeParse(id).success,
      );
    }
  });

  it("rejects unknown server events", () => {
    rejects(api.serverEventSchema, { type: "camera.deleted", cameraId: "a" });
    rejects(api.serverEventSchema, { type: "ptz.moving" });
  });
});

describe("server events", () => {
  it("encode as one SSE message and parse back", () => {
    const event: api.ServerEvent = { type: "ptz.moving", cameraId: "garden-1" };
    const frame = api.encodeServerEvent(event);
    expect(frame).toBe(`data: ${JSON.stringify(event)}\n\n`);
    expect(api.parseServerEvent(frame.slice("data: ".length).trim())).toEqual(event);
  });

  it("parse returns null for garbage", () => {
    expect(api.parseServerEvent("not json")).toBeNull();
    expect(api.parseServerEvent('{"type":"nope"}')).toBeNull();
  });
});

describe("route table", () => {
  const routes = Object.entries(api.apiRoutes).flatMap(([area, table]) =>
    Object.entries(table).map(([name, route]) => ({ id: `${area}.${name}`, ...route })),
  );
  const exported = new Set<unknown>(exportedSchemas.map(([, schema]) => schema));

  it("has unique method + path pairs under /api/", () => {
    const keys = routes.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of routes) expect(r.path).toMatch(/^\/api\/[a-z0-9/:._-]*[a-z0-9]$/i);
  });

  it("declares a params schema with exactly the path's params", () => {
    for (const r of routes) {
      const names = [...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]).sort();
      const params = "params" in r ? r.params : undefined;
      if (names.length === 0) {
        expect(params, r.id).toBeUndefined();
        continue;
      }
      expect(params, r.id).toBeInstanceOf(z.ZodObject);
      expect(Object.keys((params as z.ZodObject).shape).sort(), r.id).toEqual(names);
    }
  });

  it("uses only exported schemas", () => {
    for (const r of routes) {
      for (const key of ["params", "query", "body", "response"] as const) {
        const schema = key in r ? (r as Record<string, unknown>)[key] : undefined;
        if (schema !== undefined) expect(exported.has(schema), `${r.id}.${key}`).toBe(true);
      }
    }
  });

  it("has no JSON response on non-JSON or bodyless routes", () => {
    for (const r of routes) {
      const hasResponse = "response" in r;
      if ("contentType" in r || ("status" in r && r.status === 204) || r.method === "WS") {
        expect(hasResponse, r.id).toBe(false);
      }
    }
  });

  it("leaves exactly the design's routes public", () => {
    const open = routes
      .filter((r) => "public" in r && r.public)
      .map((r) => `${r.method} ${r.path}`);
    expect(open.sort()).toEqual([
      "GET /api/auth/state",
      "GET /api/health",
      "POST /api/auth/login",
      "POST /api/auth/setup",
    ]);
  });
});

describe("apiPath", () => {
  it("fills and encodes params and appends the query", () => {
    expect(api.apiPath(api.ptzRoutes.gotoPreset.path, { cameraId: "garden-1", presetId: 3 })).toBe(
      "/api/cameras/garden-1/ptz/presets/3/goto",
    );
    expect(
      api.apiPath(
        api.recordingRoutes.vod.path,
        { cameraId: "a b" },
        { from: 1, to: 2, x: undefined },
      ),
    ).toBe("/api/recordings/a%20b/vod.m3u8?from=1&to=2");
  });

  it("throws on a missing param", () => {
    expect(() => api.apiPath(api.cameraRoutes.get.path)).toThrow(/cameraId/);
  });
});

describe("browser safety", () => {
  it("src/api imports nothing from node:", () => {
    const dir = new URL("../src/api/", import.meta.url);
    for (const file of readdirSync(dir)) {
      const text = readFileSync(new URL(file, dir), "utf8");
      expect(text, file).not.toMatch(/from\s+["']node:|require\(/);
    }
  });
});

// Stats routes (T9): the ten contracts over synthetic rollups through Fastify inject, with a
// fake StatsService (T8 implements the real one). Responses go through the shared response
// schemas (the serializer validates), so a 200 here means the body validated; the tests parse
// them again to read typed values. Also the heatmap still cutter with a fake ffmpeg.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog, cameraPresets, type DbHandle } from "@doggodash/db";
import {
  type StatsStatus,
  statsBarkCalendarSchema,
  statsBaselinesSchema,
  statsDayListSchema,
  statsHeatSchema,
  statsOverviewSchema,
  statsSeriesSchema,
  statsStatusSchema,
  statsZonesSchema,
} from "@doggodash/shared";
import { desc, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { Core, Services } from "../../src/services.js";
import { rebuildDay } from "../../src/stats/day.js";
import { rebuildHeat } from "../../src/stats/heat.js";
import { rebuildMinutes } from "../../src/stats/minute.js";
import type { StatsRoutesOptions } from "../../src/stats/routes.js";
import { HeatSnapshots, SNAPSHOT_HEIGHT } from "../../src/stats/snapshot.js";
import { addDays, dayBounds, HOUR_MS, MINUTE_MS } from "../../src/stats/time.js";
import type { StatsService } from "../../src/stats/types.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { AUTH, WRITE } from "../audio/fixtures.js";
import { silentLogger, tempDir, testServices } from "../helpers.js";
import { insertSegment } from "../playback/helpers.js";
import { CAM1, CAM2, CAMERAS, type StatsFixture, seedStatsFixture } from "./fixture.js";

const PLAIN = { correctionDay: -1, heldOutDay: -1, outageDay: -1 } as const;

const STATUS: StatsStatus = {
  lastMinutePassMs: 1,
  lastNightlyMs: null,
  lastNightlyDurationMs: null,
  dirtyDays: 2,
  oldestDirtyDay: "2026-03-26",
  queueMinutes: 0,
  lagMs: null,
  lastError: null,
  timezone: "Europe/London",
  alertsSent24h: 0,
};

interface StatsApp {
  fx: StatsFixture;
  app: FastifyInstance;
  services: Services;
  rebuilds: [string, string][];
  dir: string;
  get(url: string, headers?: Record<string, string>): Promise<LightMyRequestResponse>;
  post(url: string, body: unknown): Promise<LightMyRequestResponse>;
}

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (open.length) await open.pop()?.();
});

function build(fx: StatsFixture): void {
  const ctx = fx.ctx();
  for (const day of fx.days) {
    const { startMs, endMs } = dayBounds(day, fx.tz);
    for (const cam of CAMERAS) rebuildMinutes(fx.db, cam, startMs, endMs, ctx);
    rebuildDay(fx.db, day, ctx);
    rebuildHeat(fx.db, day, ctx);
  }
}

async function statsApp(options: StatsRoutesOptions = {}): Promise<StatsApp> {
  const fx = seedStatsFixture({ ...PLAIN, days: 2, sampleStepMs: MINUTE_MS });
  build(fx);
  const { dir, cleanup } = tempDir("dd-stats-routes-");
  const base = testServices(dir, {
    areas: (core: Core) => ({
      auth: {
        ...createAuth(core),
        async authenticate(request: { headers: { cookie?: string | undefined } }) {
          return request.headers.cookie?.includes("dd_session=good")
            ? { id: 1, username: "admin" }
            : null;
        },
      },
    }),
  });
  const baseDb: DbHandle = base.db;
  const now = fx.range.endMs + HOUR_MS;
  const services: Services = { ...base, db: fx.handle, clock: { now: () => now } };
  const rebuilds: [string, string][] = [];
  const stats: StatsService = {
    name: "stats",
    async start() {},
    async stop() {},
    status: () => ({ name: "stats", state: "running", detail: null }),
    mark() {},
    async rebuild(from, to) {
      rebuilds.push([from, to]);
      return { days: 3 };
    },
    statsStatus: () => STATUS,
    timezone: () => fx.tz,
  };
  const app = await buildHttpServer({ ...services, stats }, { webRoot: null, stats: options });
  open.push(async () => {
    await app.close();
    await base.scheduler.stop();
    fx.handle.sqlite.close();
    baseDb.sqlite.close();
    cleanup();
  });
  return {
    fx,
    app,
    services,
    rebuilds,
    dir,
    get: (url, headers = AUTH) => app.inject({ method: "GET", url, headers }),
    post: (url, body) =>
      app.inject({ method: "POST", url, headers: WRITE, payload: JSON.stringify(body) }),
  };
}

describe("stats routes", () => {
  it("answer every GET contract with a body that validates", async () => {
    const t = await statsApp({ snapshots: { get: async () => null } });
    const [day, next] = t.fx.days as [string, string];
    const { startMs, endMs } = dayBounds(day, t.fx.tz);
    const A = t.fx.dogA;
    const door = t.fx.presets.door;

    const ov = await t.get(`/api/stats/overview?day=${day}`);
    expect(ov.statusCode).toBe(200);
    const o = statsOverviewSchema.parse(ov.json());
    expect(o.dogs.find((d) => d.dogKey === A)?.day.visibleMs).toBe(50 * MINUTE_MS);

    // Without a day: today in the stats timezone (after the fixture: nothing built).
    const now = statsOverviewSchema.parse((await t.get("/api/stats/overview")).json());
    expect(now.day).toBe(addDays(next, 1));
    expect(now.builtMs).toBeNull();
    expect(now.timezone).toBe(t.fx.tz);

    const days = await t.get(`/api/stats/days?from=${day}&to=${next}&dogKey=${A}`);
    expect(days.statusCode).toBe(200);
    expect(statsDayListSchema.parse(days.json()).map((d) => d.day)).toEqual([day, next]);
    const cam = await t.get(`/api/stats/days?from=${day}&to=${next}&camera=${CAM2}`);
    expect(statsDayListSchema.parse(cam.json())).toHaveLength(2);

    const cal = await t.get(`/api/stats/barks/calendar?from=${day}&to=${next}`);
    expect(cal.statusCode).toBe(200);
    expect(statsBarkCalendarSchema.parse(cal.json()).longest).toHaveLength(2);

    const ser = await t.get(`/api/stats/series?from=${startMs}&to=${endMs}&dogKey=${A}`);
    expect(ser.statusCode).toBe(200);
    const s = statsSeriesSchema.parse(ser.json());
    expect(s.step).toBe(60);
    expect(s.t).toHaveLength(24 * 60);

    const heat = await t.get(
      `/api/stats/heat?camera=${CAM1}&preset=${door}&from=${day}&to=${next}&dogKey=${A}`,
    );
    expect(heat.statusCode).toBe(200);
    const h = statsHeatSchema.parse(heat.json());
    expect([h.samples, h.maxCell, h.days]).toEqual([60, 60, 2]);

    const zones = await t.get(`/api/stats/zones?from=${day}&to=${next}&dogKey=${A}`);
    expect(statsZonesSchema.parse(zones.json()).transitions).toHaveLength(1);

    const base = await t.get(`/api/stats/baselines?day=${next}&dogKey=${A}`);
    expect(base.statusCode).toBe(200);
    expect(statsBaselinesSchema.parse(base.json()).metrics[0]?.w7.validDays).toBe(1);
    const hh = await t.get("/api/stats/baselines");
    expect(statsBaselinesSchema.parse(hh.json()).metrics.map((m) => m.metric)).toEqual([
      "barkMs",
      "barkEpisodes",
      "togetherMs",
    ]);

    const status = await t.get("/api/stats/status");
    expect(statsStatusSchema.parse(status.json())).toEqual(STATUS);
  });

  it("need a session", async () => {
    const t = await statsApp();
    for (const url of [
      "/api/stats/overview",
      "/api/stats/status",
      "/api/stats/days?from=2026-03-26&to=2026-03-27",
      `/api/stats/heat/snapshot?camera=${CAM1}&preset=0`,
    ]) {
      expect((await t.get(url, {})).statusCode).toBe(401);
    }
    const r = await t.app.inject({
      method: "POST",
      url: "/api/stats/rebuild",
      headers: { "content-type": "application/json", "x-doggodash": "1" },
      payload: JSON.stringify({ from: "2026-03-26", to: "2026-03-27" }),
    });
    expect(r.statusCode).toBe(401);
    expect(t.rebuilds).toEqual([]);
  });

  it("refuse bad ranges, keys and unknown cameras", async () => {
    const t = await statsApp();
    const bad = [
      "/api/stats/days?from=2026-03-27&to=2026-03-26",
      "/api/stats/days?from=2025-01-01&to=2026-03-26",
      "/api/stats/days?from=2026-02-30&to=2026-03-26",
      "/api/stats/days?from=2026-03-26&to=2026-03-27&dogKey=-5",
      "/api/stats/overview?day=2026-13-01",
      "/api/stats/series?from=10&to=5",
      `/api/stats/series?from=0&to=${32 * 24 * HOUR_MS}`,
      "/api/stats/series?from=0&to=1000&step=120",
      `/api/stats/heat?camera=${CAM1}&preset=-1&from=2026-03-26&to=2026-03-26`,
      `/api/stats/heat?camera=*&preset=0&from=2026-03-26&to=2026-03-26`,
      `/api/stats/zones?from=2026-01-01&to=2026-06-01`,
      "/api/stats/days?from=2026-03-26&to=2026-03-27&camera=x;drop",
    ];
    for (const url of bad) expect([url, (await t.get(url)).statusCode]).toEqual([url, 400]);
    const missing = [
      "/api/stats/heat?camera=nope&preset=0&from=2026-03-26&to=2026-03-26",
      "/api/stats/heat/snapshot?camera=nope&preset=0",
      "/api/stats/days?from=2026-03-26&to=2026-03-27&camera=nope",
      "/api/stats/series?from=0&to=1000&camera=nope",
    ];
    for (const url of missing) expect([url, (await t.get(url)).statusCode]).toEqual([url, 404]);
    const r = await t.post("/api/stats/rebuild", { from: "2025-01-01", to: "2026-03-01" });
    expect(r.statusCode).toBe(400);
    const extra = await t.post("/api/stats/rebuild", {
      from: "2026-03-01",
      to: "2026-03-02",
      x: 1,
    });
    expect(extra.statusCode).toBe(400);
  });

  it("rebuild hands the days to the service, answers 202 and audits days only", async () => {
    const t = await statsApp();
    const r = await t.post("/api/stats/rebuild", { from: "2026-03-01", to: "2026-03-26" });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual({ days: 3 });
    expect(t.rebuilds).toEqual([["2026-03-01", "2026-03-26"]]);
    const row = t.fx.db.select().from(auditLog).orderBy(desc(auditLog.id)).limit(1).get();
    expect(row?.action).toBe("stats.rebuild");
    expect(JSON.parse(row?.detail ?? "{}")).toEqual({
      from: "2026-03-01",
      to: "2026-03-26",
      days: 3,
    });
  });

  it("heat snapshot: 404 no_snapshot without a still, the JPEG with one", async () => {
    const t0 = await statsApp({ snapshots: { get: async () => null } });
    const none = await t0.get(`/api/stats/heat/snapshot?camera=${CAM1}&preset=0`);
    expect(none.statusCode).toBe(404);
    expect(none.json()).toMatchObject({ error: { code: "no_snapshot" } });

    const file = join(t0.dir, "still.jpg");
    writeFileSync(file, "JPEGDATA");
    const calls: [string, number][] = [];
    const t = await statsApp({
      snapshots: {
        get: async (camera, preset) => {
          calls.push([camera, preset]);
          return file;
        },
      },
    });
    const r = await t.get(`/api/stats/heat/snapshot?camera=${CAM1}&preset=${t.fx.presets.door}`);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("image/jpeg");
    expect(r.body).toBe("JPEGDATA");
    expect(calls).toEqual([[CAM1, t.fx.presets.door]]);
  });
});

describe("HeatSnapshots", () => {
  function setup() {
    const fx = seedStatsFixture({ ...PLAIN, days: 1 });
    const { dir, cleanup } = tempDir("dd-stats-snap-");
    open.push(async () => {
      fx.handle.sqlite.close();
      cleanup();
    });
    const runs: string[][] = [];
    let now = fx.range.endMs;
    const snaps = new HeatSnapshots({
      db: fx.db,
      log: silentLogger(),
      now: () => now,
      cacheDir: join(dir, "snapshots"),
      recordingsDir: join(dir, "rec"),
      ffmpeg: "/usr/bin/false",
      run: async (_ffmpeg, args) => {
        runs.push([...args]);
        writeFileSync(args[args.length - 1] as string, "JPEG");
      },
    });
    return { fx, snaps, runs, advance: (ms: number) => (now += ms) };
  }

  it("cuts one full frame at the newest track of the preset and caches it (0600)", async () => {
    const { fx, snaps, runs, advance } = setup();
    const t1 = fx.track("T1", fx.days[0] as string);
    insertSegment(fx.db, {
      cameraId: CAM1,
      path: `${CAM1}/seg.mp4`,
      startMs: t1.startMs - 10_000,
      durationMs: 60_000,
    });
    const [a, b] = await Promise.all([
      snaps.get(CAM1, fx.presets.door),
      snaps.get(CAM1, fx.presets.door),
    ]);
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(runs).toHaveLength(1);
    const args = runs[0] as string[];
    expect(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 2)).toEqual(["-ss", "10.000"]);
    expect(args).toContain(`scale=-2:${SNAPSHOT_HEIGHT}`);
    expect(args.join(" ")).not.toContain("crop");
    expect(statSync(a as string).mode & 0o777).toBe(0o600);
    expect(readFileSync(a as string, "utf8")).toBe("JPEG");
    expect(await snaps.get(CAM1, fx.presets.door)).toBe(a);
    expect(runs).toHaveLength(1);
    advance(25 * HOUR_MS);
    // Older than a day: cut again into the same file.
    expect(await snaps.get(CAM1, fx.presets.door)).toBe(a);
    expect(runs).toHaveLength(2);
    // Once the footage is pruned the old still keeps answering.
    fx.handle.sqlite.prepare("DELETE FROM recording_segments").run();
    advance(25 * HOUR_MS);
    expect(await snaps.get(CAM1, fx.presets.door)).toBe(a);
    expect(runs).toHaveLength(2);
  });

  it("has no still for another camera's preset, preset 0 on a PTZ camera, or without footage", async () => {
    const { fx, snaps, runs } = setup();
    expect(await snaps.get(CAM2, fx.presets.door)).toBeNull();
    expect(await snaps.get(CAM1, 0)).toBeNull();
    expect(await snaps.get(CAM1, fx.presets.door)).toBeNull();
    expect(runs).toEqual([]);
    // fake-2 never had presets: preset 0 is its one pose.
    expect(
      fx.db.select().from(cameraPresets).where(eq(cameraPresets.cameraId, CAM2)).all(),
    ).toEqual([]);
    const t3 = fx.track("T3", fx.days[0] as string);
    insertSegment(fx.db, {
      cameraId: CAM2,
      path: `${CAM2}/a.mp4`,
      startMs: t3.startMs,
      durationMs: 60_000,
    });
    expect(await snaps.get(CAM2, 0)).not.toBeNull();
    expect(runs).toHaveLength(1);
  });

  it("refuses keys that would leave the cache directory", async () => {
    const { snaps } = setup();
    expect(snaps.file("../x", 1)).toBeNull();
    expect(snaps.file(CAM1, -1)).toBeNull();
    expect(await snaps.get("../../etc", 0)).toBeNull();
  });

  it("a failed cut is remembered for a while and never throws", async () => {
    const { fx } = setup();
    const { dir, cleanup } = tempDir("dd-stats-snap-fail-");
    open.push(async () => cleanup());
    let n = 0;
    const snaps = new HeatSnapshots({
      db: fx.db,
      log: silentLogger(),
      now: () => fx.range.endMs,
      cacheDir: join(dir, "s"),
      recordingsDir: join(dir, "rec"),
      ffmpeg: "/usr/bin/false",
      run: async () => {
        n += 1;
        throw new Error("ffmpeg exited 1");
      },
    });
    const t1 = fx.track("T1", fx.days[0] as string);
    insertSegment(fx.db, {
      cameraId: CAM1,
      path: `${CAM1}/s.mp4`,
      startMs: t1.startMs,
      durationMs: 60_000,
    });
    insertTrack(fx.db, { cameraId: CAM1, startMs: t1.startMs + 1000, presetId: fx.presets.door });
    expect(await snaps.get(CAM1, fx.presets.door)).toBeNull();
    const tries = n;
    expect(tries).toBeGreaterThan(0);
    expect(await snaps.get(CAM1, fx.presets.door)).toBeNull();
    expect(n).toBe(tries);
  });
});

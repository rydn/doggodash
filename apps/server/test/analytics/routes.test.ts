import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { analyticsCoverage, auditLog, zones } from "@doggodash/db";
import {
  analyticsRoutes,
  analyticsStatusSchema,
  cameraDetectionSchema,
  markersSchema,
  type RouteContract,
  trackDetailSchema,
  trackListSchema,
  zoneSchema,
} from "@doggodash/shared";
import { asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { PtzService } from "../../src/ptz/index.js";
import type { Core, Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { correctTrack, insertDog } from "../identity/routes-fixture.js";
import { insertSegment, recorderPath } from "../playback/helpers.js";
import {
  insertPreset,
  insertSample,
  insertTrack,
  insertVisit,
  insertZone,
} from "./tracks-fixture.js";

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const AUTH = { cookie: "dd_session=good" };
const WRITE = { ...AUTH, "x-doggodash": "1", "content-type": "application/json" };
const TRIANGLE = [
  [0.1, 0.1],
  [0.9, 0.1],
  [0.5, 0.9],
];

/** PTZ per camera: fake-1 is a PTZ camera, fake-2 a fixed one (no PTZ profile). */
function fakePtz(kinds: Record<string, "ptz" | "fixed" | "unknown">): PtzService {
  return {
    name: "ptz",
    start: async () => {},
    stop: async () => {},
    status: () => ({ name: "ptz", state: "running", detail: null }),
    available: (id: string) => kinds[id] === "ptz",
    isMoving: () => false,
    onPoseChange: () => () => {},
    camera: (id: string) =>
      kinds[id] === undefined
        ? undefined
        : ({ unsupported: kinds[id] === "fixed" } as ReturnType<NonNullable<PtzService["camera"]>>),
  };
}

describe("analytics routes", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;
  let kinds: Record<string, "ptz" | "fixed" | "unknown">;
  let reload: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir("dd-analytics-routes-"));
    kinds = { "fake-1": "ptz", "fake-2": "fixed" };
    services = testServices(dir, {
      areas: (core: Core) => ({
        auth: {
          ...createAuth(core),
          async authenticate(request: { headers: { cookie?: string | undefined } }) {
            return request.headers.cookie?.includes("dd_session=good")
              ? { id: 1, username: "admin" }
              : null;
          },
        },
        ptz: fakePtz(kinds),
      }),
    });
    reconcileCameras(services.db.db, services.cameras, T0);
    reload = vi.spyOn(services.analytics, "reloadConfig");
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  const get = (url: string) => app.inject({ method: "GET", url, headers: AUTH });
  const send = (method: "POST" | "PATCH" | "DELETE", url: string, body?: unknown) =>
    app.inject({
      method,
      url,
      // No body, no content-type (Fastify refuses an empty JSON body).
      headers: body === undefined ? { ...AUTH, "x-doggodash": "1" } : WRITE,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  it("registers all 11 analytics routes, each behind auth", async () => {
    const contracts = Object.values(analyticsRoutes) as RouteContract[];
    expect(contracts).toHaveLength(11);
    for (const contract of contracts) {
      expect(app.hasRoute({ method: contract.method, url: contract.path }), contract.path).toBe(
        true,
      );
      const url = contract.path.replace(":cameraId", "fake-1").replace(/:\w+/g, "1");
      const res = await app.inject({
        method: contract.method as "GET",
        url,
        headers: { "x-doggodash": "1", "content-type": "application/json" },
        ...(contract.method === "GET" ? {} : { payload: "{}" }),
      });
      expect(res.statusCode, `${contract.method} ${contract.path}`).toBe(401);
    }
  });

  it("status is the service's analyticsStatus", async () => {
    const res = await get("/api/analytics/status");
    expect(res.statusCode).toBe(200);
    expect(analyticsStatusSchema.parse(res.json())).toEqual(services.analytics.analyticsStatus());
  });

  it("lists tracks newest first with filters and keyset paging", async () => {
    const db = services.db.db;
    const a = insertTrack(db, { startMs: T0, endMs: T0 + 5000 });
    const b = insertTrack(db, { startMs: T0 + 60_000, class: "cat", endMs: T0 + 61_000 });
    const c = insertTrack(db, { startMs: T0 + 60_000, endMs: null, lastSeenMs: T0 + 90_000 });
    const d = insertTrack(db, { cameraId: "fake-2", startMs: T0 + 120_000 });
    const zoneId = insertZone(db, "fake-1", "lawn", null);
    insertVisit(db, a.id, zoneId, T0 + 1000);

    const all = trackListSchema.parse((await get("/api/analytics/tracks")).json());
    expect(all.tracks.map((t) => t.id)).toEqual([d.id, c.id, b.id, a.id]);
    expect(all.nextCursor).toBeNull();

    const page1 = trackListSchema.parse((await get("/api/analytics/tracks?limit=2")).json());
    expect(page1.tracks.map((t) => t.id)).toEqual([d.id, c.id]);
    expect(page1.nextCursor).toBe(`${T0 + 60_000}-${c.id}`);
    const page2 = trackListSchema.parse(
      (await get(`/api/analytics/tracks?limit=2&cursor=${page1.nextCursor}`)).json(),
    );
    expect(page2.tracks.map((t) => t.id)).toEqual([b.id, a.id]);
    expect(page2.nextCursor).toBeNull();

    const ids = async (query: string) =>
      trackListSchema
        .parse((await get(`/api/analytics/tracks?${query}`)).json())
        .tracks.map((t) => t.id);
    expect(await ids("cameraId=fake-2")).toEqual([d.id]);
    expect(await ids("class=cat")).toEqual([b.id]);
    expect(await ids(`from=${T0 + 1}&to=${T0 + 120_000}`)).toEqual([c.id, b.id]);
    expect(await ids(`zoneId=${zoneId}`)).toEqual([a.id]);
    // Open tracks count up to their last sighting (30 s).
    expect(await ids("minDurationMs=6000&cameraId=fake-1")).toEqual([c.id]);

    expect((await get("/api/analytics/tracks?cursor=12-0")).statusCode).toBe(400);
    expect((await get("/api/analytics/tracks?cursor=nope")).statusCode).toBe(400);
    expect((await get("/api/analytics/tracks?limit=101")).statusCode).toBe(400);
  });

  it("carries the effective identity of dog-group tracks and filters by dog and status", async () => {
    const db = services.db.db;
    const dog = insertDog(db, "Alpha");
    const a = insertTrack(db, { startMs: T0 });
    const b = insertTrack(db, { startMs: T0 + 1000, class: "cat" });
    const c = insertTrack(db, { startMs: T0 + 2000 });
    const p = insertTrack(db, { startMs: T0 + 3000, class: "person" });
    correctTrack(db, a.id, "dog", dog);
    correctTrack(db, b.id, "not_ours");
    // A person row (never written by ingest) still shows no identity.
    correctTrack(db, p.id, "not_a_dog");
    const list = trackListSchema.parse((await get("/api/analytics/tracks")).json());
    expect(list.tracks.map((t) => [t.id, t.identity])).toEqual([
      [p.id, null],
      [c.id, null],
      [b.id, { status: "not_ours", dogId: null, corrected: true }],
      [a.id, { status: "dog", dogId: dog, corrected: true }],
    ]);
    const ids = async (query: string) =>
      trackListSchema
        .parse((await get(`/api/analytics/tracks?${query}`)).json())
        .tracks.map((t) => t.id);
    expect(await ids(`dogId=${dog}`)).toEqual([a.id]);
    expect(await ids("identity=not_ours")).toEqual([b.id]);
    const detail = trackDetailSchema.parse((await get(`/api/analytics/tracks/${a.id}`)).json());
    expect(detail.identity).toEqual({ status: "dog", dogId: dog, corrected: true });
  });

  it("returns a track with samples, zone visits and the padded recording segments", async () => {
    const db = services.db.db;
    const zoneId = insertZone(db, "fake-1", "lawn", null);
    const t = insertTrack(db, {
      startMs: T0 + 30_000,
      endMs: T0 + 50_000,
      thumbState: "done",
      thumbPath: "fake-1/2026-12-01/x.jpg",
    });
    insertSample(db, t.id, T0 + 31_000);
    insertSample(db, t.id, T0 + 30_000);
    insertVisit(db, t.id, zoneId, T0 + 35_000);
    const before = insertSegment(db, {
      path: recorderPath("fake-1", T0 - 60_000),
      startMs: T0 - 60_000,
      durationMs: 60_000,
    });
    const during = insertSegment(db, {
      path: recorderPath("fake-1", T0),
      startMs: T0,
      durationMs: 55_000,
    });
    // Starts 9 s after the end: inside the 10 s padding.
    const after = insertSegment(db, {
      path: recorderPath("fake-1", T0 + 59_000),
      startMs: T0 + 59_000,
      durationMs: 60_000,
    });
    insertSegment(db, {
      path: recorderPath("fake-2", T0),
      cameraId: "fake-2",
      startMs: T0,
      durationMs: 60_000,
    });
    void before;

    const res = await get(`/api/analytics/tracks/${t.id}`);
    expect(res.statusCode).toBe(200);
    const detail = trackDetailSchema.parse(res.json());
    expect(detail.uuid).toBe(t.uuid);
    expect(detail.thumbnailUrl).toBe(`/api/analytics/tracks/${t.id}/thumbnail`);
    expect(detail.samples.map((s) => s.tsMs)).toEqual([T0 + 30_000, T0 + 31_000]);
    expect(detail.samples[0]?.box).toEqual({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
    expect(detail.zones).toEqual([
      { zoneId, name: "lawn", enterMs: T0 + 35_000, exitMs: T0 + 36_000 },
    ]);
    expect(detail.segments.map((s) => s.id)).toEqual([during, after]);
    expect(detail.best).toEqual({ tsMs: T0 + 30_000, box: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 } });
    expect((await get("/api/analytics/tracks/999")).statusCode).toBe(404);
  });

  it("serves a thumbnail only from the row's path under the thumbnails dir", async () => {
    const db = services.db.db;
    const rel = "fake-1/2026-12-01/a.jpg";
    const abs = join(services.paths.thumbnailsDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "jpeg-bytes");
    writeFileSync(join(dir, "secret.txt"), "nope");
    const ok = insertTrack(db, { startMs: T0, thumbState: "done", thumbPath: rel });
    const pending = insertTrack(db, { startMs: T0 });
    const outside = insertTrack(db, {
      startMs: T0,
      thumbState: "done",
      thumbPath: "../secret.txt",
    });
    const gone = insertTrack(db, { startMs: T0, thumbState: "done", thumbPath: "fake-1/x.jpg" });

    const res = await get(`/api/analytics/tracks/${ok.id}/thumbnail`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["cache-control"]).toBe("private, no-cache");
    expect(res.body).toBe("jpeg-bytes");
    for (const id of [pending.id, outside.id, gone.id, 999]) {
      const miss = await get(`/api/analytics/tracks/${id}/thumbnail`);
      expect(miss.statusCode, String(id)).toBe(404);
      expect(miss.body).not.toContain("nope");
    }
    const traversal = await get("/api/analytics/tracks/..%2F..%2Fsecret.txt/thumbnail");
    expect(traversal.statusCode).toBe(404);
    expect(traversal.body).not.toContain("nope");
  });

  it("markers: tracks and coverage overlapping the span, 48 h at most", async () => {
    const db = services.db.db;
    const early = insertTrack(db, { startMs: T0 - 20_000, endMs: T0 + 5000 });
    insertTrack(db, { startMs: T0 - 60_000, endMs: T0 - 30_000 }); // before the span
    const open = insertTrack(db, { startMs: T0 + 10_000, endMs: null, class: "person" });
    insertTrack(db, { startMs: T0 + 10_000, cameraId: "fake-2" });
    insertTrack(db, { startMs: T0 + 3_600_000 }); // after the span
    db.insert(analyticsCoverage)
      .values([
        { cameraId: "fake-1", startMs: T0 - 3_600_000, endMs: T0 - 60_000, state: "analysing" },
        { cameraId: "fake-1", startMs: T0 - 60_000, endMs: T0 + 60_000, state: "paused_talk" },
        { cameraId: "fake-2", startMs: T0, endMs: T0 + 60_000, state: "analysing" },
      ])
      .run();
    const url = `/api/analytics/cameras/fake-1/markers?from=${T0}&to=${T0 + 600_000}`;
    const body = markersSchema.parse((await get(url)).json());
    expect(body.tracks).toEqual([
      { id: early.id, class: "dog", startMs: T0 - 20_000, endMs: T0 + 5000 },
      { id: open.id, class: "person", startMs: T0 + 10_000, endMs: null },
    ]);
    expect(body.coverage).toEqual([
      { startMs: T0 - 60_000, endMs: T0 + 60_000, state: "paused_talk" },
    ]);
    expect((await get(`/api/analytics/cameras/nope/markers?from=1&to=2`)).statusCode).toBe(404);
    const tooLong = `/api/analytics/cameras/fake-1/markers?from=${T0}&to=${T0 + 49 * 3_600_000}`;
    expect((await get(tooLong)).statusCode).toBe(400);
  });

  it("zones: create per preset, refuse a null preset on a PTZ camera, patch, soft delete", async () => {
    const db = services.db.db;
    const door = insertPreset(db, "fake-1", "door");

    const created = await send("POST", "/api/cameras/fake-1/zones", {
      presetId: door,
      name: "Bed",
      kind: "include",
      polygon: TRIANGLE,
    });
    expect(created.statusCode).toBe(201);
    const zone = zoneSchema.parse(created.json());
    expect(zone).toMatchObject({ presetId: door, inertia: 3, classes: null, enabled: true });
    expect(reload).toHaveBeenCalledTimes(1);

    const refused = await send("POST", "/api/cameras/fake-1/zones", {
      presetId: null,
      name: "Anywhere",
      kind: "include",
      polygon: TRIANGLE,
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe("preset_required");

    // fake-2 has no PTZ profile: a zone without a preset applies at any pose.
    const fixed = await send("POST", "/api/cameras/fake-2/zones", {
      presetId: null,
      name: "Yard",
      kind: "exclude",
      polygon: TRIANGLE,
      classes: ["person"],
    });
    expect(fixed.statusCode).toBe(201);
    // ...and while it cannot be told (PTZ unreachable, no presets yet) nothing is guessed.
    kinds["fake-2"] = "unknown";
    const unknown = await send("POST", "/api/cameras/fake-2/zones", {
      presetId: null,
      name: "Yard 2",
      kind: "exclude",
      polygon: TRIANGLE,
    });
    expect(unknown.statusCode).toBe(503);
    // A preset of another camera is not one of this camera's.
    const otherCam = insertPreset(db, "fake-2", "elsewhere");
    const wrongPreset = await send("POST", "/api/cameras/fake-1/zones", {
      presetId: otherCam,
      name: "X",
      kind: "exclude",
      polygon: TRIANGLE,
    });
    expect(wrongPreset.statusCode).toBe(404);
    expect(wrongPreset.json().error.code).toBe("preset_not_found");
    expect((await send("POST", "/api/cameras/nope/zones", { presetId: null })).statusCode).toBe(
      400,
    );
    const degenerate = await send("POST", "/api/cameras/fake-1/zones", {
      presetId: door,
      name: "Line",
      kind: "include",
      polygon: [
        [0, 0],
        [0.5, 0.5],
        [1, 1],
      ],
    });
    expect(degenerate.statusCode).toBe(400);

    const patched = await send("PATCH", `/api/cameras/fake-1/zones/${zone.id}`, {
      name: "Dog bed",
      enabled: false,
      classes: ["dog"],
    });
    expect(patched.statusCode).toBe(200);
    expect(zoneSchema.parse(patched.json())).toMatchObject({
      name: "Dog bed",
      enabled: false,
      classes: ["dog"],
      presetId: door,
    });
    expect(
      (await send("PATCH", `/api/cameras/fake-2/zones/${zone.id}`, { name: "x" })).statusCode,
    ).toBe(404);
    expect(
      (await send("PATCH", `/api/cameras/fake-1/zones/${zone.id}`, { presetId: 9 })).statusCode,
    ).toBe(400);

    const list = await get("/api/cameras/fake-1/zones");
    expect(list.json().map((z: { id: number }) => z.id)).toEqual([zone.id]);

    expect((await send("DELETE", `/api/cameras/fake-1/zones/${zone.id}`)).statusCode).toBe(204);
    expect((await send("DELETE", `/api/cameras/fake-1/zones/${zone.id}`)).statusCode).toBe(404);
    expect((await get("/api/cameras/fake-1/zones")).json()).toEqual([]);
    // Soft delete: the row stays for track history.
    const row = db.select().from(zones).where(eq(zones.id, zone.id)).get();
    expect(row?.deletedMs).not.toBeNull();
    expect(reload).toHaveBeenCalledTimes(4);

    const actions = db
      .select({ action: auditLog.action })
      .from(auditLog)
      .orderBy(asc(auditLog.id))
      .all()
      .map((r) => r.action);
    expect(actions).toEqual(["zone.create", "zone.create", "zone.update", "zone.delete"]);
    expect((await get("/api/cameras/nope/zones")).statusCode).toBe(404);
  });

  it("detection: defaults without a row, upsert, overrides replaced, min/max area tolerated", async () => {
    const initial = cameraDetectionSchema.parse(
      (await get("/api/cameras/fake-1/detection")).json(),
    );
    expect(initial).toEqual({ cameraId: "fake-1", enabled: true, overrides: {}, updatedMs: null });

    const off = await send("PATCH", "/api/cameras/fake-1/detection", {
      enabled: false,
      overrides: { minScore: 0.6, classes: ["dog"] },
    });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({
      enabled: false,
      overrides: { minScore: 0.6, classes: ["dog"] },
    });
    expect(reload).toHaveBeenCalledTimes(1);

    // minArea >= maxArea is stored as given (the daemon config falls back to the defaults).
    const odd = await send("PATCH", "/api/cameras/fake-1/detection", {
      overrides: { minArea: 0.5, maxArea: 0.1 },
    });
    expect(odd.statusCode).toBe(200);
    expect(odd.json()).toMatchObject({ enabled: false, overrides: { minArea: 0.5, maxArea: 0.1 } });
    const cleared = await send("PATCH", "/api/cameras/fake-1/detection", { overrides: {} });
    expect(cleared.json()).toMatchObject({ enabled: false, overrides: {} });
    expect(cleared.json().updatedMs).toEqual(expect.any(Number));

    expect((await send("PATCH", "/api/cameras/fake-1/detection", {})).statusCode).toBe(400);
    expect(
      (await send("PATCH", "/api/cameras/fake-1/detection", { overrides: { bogus: 1 } }))
        .statusCode,
    ).toBe(400);
    expect((await get("/api/cameras/nope/detection")).statusCode).toBe(404);
    expect((await send("PATCH", "/api/cameras/nope/detection", { enabled: true })).statusCode).toBe(
      404,
    );
  });
});

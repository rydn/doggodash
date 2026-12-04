import { activitySegments, interactions, zoneVisits } from "@doggodash/db";
import {
  activityLanesSchema,
  activityRoutes,
  activitySegmentListSchema,
  interactionListSchema,
  type RouteContract,
  zoneVisitListSchema,
} from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertTrack, insertZone } from "../analytics/tracks-fixture.js";
import type { AudioApp } from "../audio/fixtures.js";
import { identityApp, insertDog, T0 } from "../identity/routes-fixture.js";

const H = 3_600_000;
const DAY = 24 * H;

describe("activity routes", () => {
  let t: AudioApp;
  beforeEach(async () => {
    t = await identityApp();
  });
  afterEach(async () => {
    await t.close();
  });
  const db = () => t.services.db.db;

  function seed() {
    const dog = insertDog(db(), "Alpha");
    const a = insertTrack(db(), { startMs: T0, endMs: T0 + 60_000 });
    const b = insertTrack(db(), { startMs: T0 + 1000, endMs: T0 + 60_000 });
    const c = insertTrack(db(), { cameraId: "fake-2", startMs: T0 + 2 * H });
    const seg = (
      trackId: number,
      cameraId: string,
      startMs: number,
      endMs: number,
      d: number | null,
    ) =>
      db()
        .insert(activitySegments)
        .values({
          trackId,
          cameraId,
          dogId: d,
          startMs,
          endMs,
          state: "walking",
          posture: null,
          meanSpeed: 0.8,
          samples: 5,
        })
        .returning({ id: activitySegments.id })
        .get().id;
    const s1 = seg(a.id, "fake-1", T0, T0 + 30_000, dog);
    const s2 = seg(b.id, "fake-1", T0 + 1000, T0 + 50_000, null);
    const s3 = seg(c.id, "fake-2", T0 + 2 * H, T0 + 2 * H + 5000, dog);
    const zone = insertZone(db(), "fake-1", "lawn", null);
    const zone2 = insertZone(db(), "fake-1", "porch", null);
    const visit = (
      zoneId: number,
      enterMs: number,
      exitMs: number | null,
      fromZoneId: number | null,
    ) =>
      db()
        .insert(zoneVisits)
        .values({
          zoneId,
          cameraId: "fake-1",
          dogId: dog,
          firstTrackId: a.id,
          enterMs,
          exitMs,
          dwellMs: exitMs === null ? 0 : exitMs - enterMs,
          fromZoneId,
          tracks: 1,
        })
        .returning({ id: zoneVisits.id })
        .get().id;
    const v1 = visit(zone, T0, T0 + 10_000, null);
    const v2 = visit(zone2, T0 + 20_000, null, zone);
    const play = db()
      .insert(interactions)
      .values({
        kind: "playing",
        cameraId: "fake-1",
        trackAId: a.id,
        trackBId: b.id,
        dogAId: dog,
        dogBId: null,
        startMs: T0 + 10_000,
        endMs: T0 + 22_000,
        score: 0.8,
      })
      .returning({ id: interactions.id })
      .get().id;
    return { dog, a, b, s1, s2, s3, zone, zone2, v1, v2, play };
  }

  it("registers all 4 activity routes, each behind auth", async () => {
    const contracts = Object.values(activityRoutes) as RouteContract[];
    expect(contracts).toHaveLength(4);
    for (const c of contracts) {
      expect(t.app.hasRoute({ method: c.method, url: c.path }), c.path).toBe(true);
      const res = await t.app.inject({
        method: "GET",
        url: c.path.replace(":cameraId", "fake-1"),
      });
      expect(res.statusCode, c.path).toBe(401);
    }
  });

  it("segments of a dog or a camera overlapping the range, oldest first", async () => {
    const s = seed();
    const range = `from=${T0 - H}&to=${T0 + 3 * H}`;
    const byDog = activitySegmentListSchema.parse(
      (await t.get(`/api/activity/segments?dogId=${s.dog}&${range}`)).json(),
    );
    expect(byDog.map((x) => x.id)).toEqual([s.s1, s.s3]);
    const byCamera = activitySegmentListSchema.parse(
      (await t.get(`/api/activity/segments?cameraId=fake-1&${range}`)).json(),
    );
    expect(byCamera.map((x) => x.id)).toEqual([s.s1, s.s2]);
    expect(byCamera[0]).toMatchObject({ trackId: s.a.id, state: "walking", meanSpeed: 0.8 });
    // Overlap, not containment: a range inside a segment finds it.
    const inside = await t.get(
      `/api/activity/segments?cameraId=fake-1&from=${T0 + 40_000}&to=${T0 + 41_000}`,
    );
    expect(inside.json().map((x: { id: number }) => x.id)).toEqual([s.s2]);
    expect((await t.get(`/api/activity/segments?${range}`)).statusCode).toBe(400);
    expect(
      (await t.get(`/api/activity/segments?dogId=${s.dog}&from=${T0}&to=${T0 + 8 * DAY}`))
        .statusCode,
    ).toBe(400);
  });

  it("zone visits with zone names and transitions, open visits included", async () => {
    const s = seed();
    const visits = zoneVisitListSchema.parse(
      (
        await t.get(`/api/activity/zone-visits?dogId=${s.dog}&from=${T0 + 15_000}&to=${T0 + H}`)
      ).json(),
    );
    expect(visits.map((v) => [v.id, v.zoneName, v.fromZoneId, v.exitMs])).toEqual([
      [s.v2, "porch", s.zone, null],
    ]);
    const byZone = zoneVisitListSchema.parse(
      (
        await t.get(`/api/activity/zone-visits?zoneId=${s.zone}&from=${T0 - H}&to=${T0 + H}`)
      ).json(),
    );
    expect(byZone.map((v) => v.id)).toEqual([s.v1]);
    expect((await t.get(`/api/activity/zone-visits?from=${T0}&to=${T0 + 1}`)).statusCode).toBe(400);
  });

  it("interactions and the compact lanes of a camera", async () => {
    const s = seed();
    const list = interactionListSchema.parse(
      (await t.get(`/api/activity/interactions?from=${T0}&to=${T0 + H}`)).json(),
    );
    expect(list).toEqual([
      {
        id: s.play,
        kind: "playing",
        cameraId: "fake-1",
        trackA: s.a.id,
        trackB: s.b.id,
        dogA: s.dog,
        dogB: null,
        startMs: T0 + 10_000,
        endMs: T0 + 22_000,
        score: 0.8,
      },
    ]);
    const none = await t.get(`/api/activity/interactions?cameraId=fake-2&from=${T0}&to=${T0 + H}`);
    expect(none.json()).toEqual([]);
    const lanes = activityLanesSchema.parse(
      (await t.get(`/api/activity/cameras/fake-1/lanes?from=${T0}&to=${T0 + H}`)).json(),
    );
    expect(lanes.segments.map((x) => x.trackId)).toEqual([s.a.id, s.b.id]);
    expect(lanes.interactions.map((x) => x.id)).toEqual([s.play]);
    expect(
      (await t.get(`/api/activity/cameras/nope/lanes?from=${T0}&to=${T0 + H}`)).statusCode,
    ).toBe(404);
  });
});

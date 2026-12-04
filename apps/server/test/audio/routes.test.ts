import { auditLog, barkEpisodes } from "@doggodash/db";
import {
  audioEvaluationSchema,
  audioLabelSchema,
  audioLabelSpanSchema,
  audioRoutes,
  barkEpisodeDetailSchema,
  episodeListSchema,
  type RouteContract,
} from "@doggodash/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { type AudioApp, audioApp, insertEpisode, T0 } from "./fixtures.js";

describe("audio routes", () => {
  let t: AudioApp;
  beforeEach(async () => {
    t = await audioApp();
  });
  afterEach(async () => {
    await t.close();
  });
  const db = () => t.services.db.db;
  const review = (id: number) =>
    db().select({ r: barkEpisodes.review }).from(barkEpisodes).where(eq(barkEpisodes.id, id)).get()
      ?.r;

  it("registers all 15 routes, each behind auth", async () => {
    const contracts = Object.values(audioRoutes) as RouteContract[];
    expect(contracts).toHaveLength(15);
    for (const c of contracts) {
      expect(t.app.hasRoute({ method: c.method, url: c.path }), c.path).toBe(true);
      const res = await t.app.inject({
        method: c.method as "GET",
        url: c.path.replace(":cameraId", "fake-1").replace(/:\w+/g, "1"),
        headers: { "x-doggodash": "1", "content-type": "application/json" },
        ...(c.method === "GET" ? {} : { payload: "{}" }),
      });
      expect(res.statusCode, `${c.method} ${c.path}`).toBe(401);
    }
  });

  it("refuses a mutation without the CSRF header", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: "/api/audio/labels",
      headers: { cookie: "dd_session=good", "content-type": "application/json" },
      payload: JSON.stringify({ cameraId: "fake-1", startMs: T0, endMs: T0 + 1000, label: "bark" }),
    });
    expect(res.statusCode).toBe(403);
  });

  it("lists episodes newest first with keyset paging and filters", async () => {
    const a = insertEpisode(db(), { startMs: T0 });
    const b = insertEpisode(db(), { startMs: T0 + 60_000, kind: "howl" });
    const c = insertEpisode(db(), { startMs: T0 + 60_000, endMs: null });
    const d = insertEpisode(db(), { cameraId: "fake-2", startMs: T0 + 120_000 });
    const all = episodeListSchema.parse((await t.get("/api/audio/episodes")).json());
    expect(all.items.map((e) => e.id)).toEqual([d, c, b, a]);
    const p1 = episodeListSchema.parse((await t.get("/api/audio/episodes?limit=2")).json());
    expect(p1.items.map((e) => e.id)).toEqual([d, c]);
    const p2 = episodeListSchema.parse(
      (await t.get(`/api/audio/episodes?limit=2&cursor=${p1.nextCursor}`)).json(),
    );
    expect(p2.items.map((e) => e.id)).toEqual([b, a]);
    expect(p2.nextCursor).toBeNull();
    const howl = episodeListSchema.parse((await t.get("/api/audio/episodes?kind=howl")).json());
    expect(howl.items.map((e) => e.id)).toEqual([b]);
    expect((await t.get("/api/audio/episodes?cursor=nope")).statusCode).toBe(400);
  });

  it("returns an episode with scores, label and track candidates", async () => {
    const scores = {
      hopMs: 480,
      firstMs: T0,
      bark: [1, 2],
      howl: [0, 0],
      whine: [0, 0],
      growl: [0, 0],
    };
    const id = insertEpisode(db(), { startMs: T0, endMs: T0 + 4000, scores });
    const dog = insertTrack(db(), { startMs: T0 - 1000, endMs: T0 + 10_000 });
    insertTrack(db(), { class: "cat", startMs: T0, endMs: T0 + 5000 });
    const detail = barkEpisodeDetailSchema.parse((await t.get(`/api/audio/episodes/${id}`)).json());
    expect(detail.scores?.bark).toEqual([1, 2]);
    expect(detail.candidates.map((c) => c.trackId)).toEqual([dog.id]);
    expect(detail.candidates[0]?.overlap).toBe(1);
    expect(detail.label).toBeNull();
    expect((await t.get("/api/audio/episodes/999")).statusCode).toBe(404);
  });

  it("serves markers for a camera and rejects an unknown one", async () => {
    insertEpisode(db(), { startMs: T0 });
    insertEpisode(db(), { startMs: T0 + 3_600_000 });
    const res = await t.get(
      `/api/audio/cameras/fake-1/markers?from=${T0 - 1000}&to=${T0 + 60_000}`,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().episodes).toHaveLength(1);
    expect(
      (await t.get(`/api/audio/cameras/nope/markers?from=${T0}&to=${T0 + 1}`)).statusCode,
    ).toBe(404);
  });

  it("maps labels to the episode review and resets it on delete", async () => {
    const id = insertEpisode(db(), { startMs: T0, kind: "bark" });
    const body = { cameraId: "fake-1", episodeId: id, startMs: T0, endMs: T0 + 3000 };
    const create = async (label: string) => t.send("POST", "/api/audio/labels", { ...body, label });
    const first = await create("bark");
    expect(first.statusCode).toBe(201);
    const label = audioLabelSchema.parse(first.json());
    expect(label.source).toBe("episode");
    expect(review(id)).toBe("confirmed");
    // Upserts the one label of the episode.
    const second = audioLabelSchema.parse((await create("whine")).json());
    expect(second.id).toBe(label.id);
    expect(review(id)).toBe("corrected");
    await create("not_dog");
    expect(review(id)).toBe("rejected");
    await create("unsure");
    expect(review(id)).toBe("unreviewed");
    const patched = await t.send("PATCH", `/api/audio/labels/${label.id}`, { label: "other_dog" });
    expect(patched.statusCode).toBe(200);
    expect(review(id)).toBe("corrected");
    expect((await t.send("DELETE", `/api/audio/labels/${label.id}`)).statusCode).toBe(204);
    expect(review(id)).toBe("unreviewed");
    expect((await t.send("DELETE", `/api/audio/labels/${label.id}`)).statusCode).toBe(404);
  });

  it("validates labels: unknown camera or episode, wrong camera, long labels", async () => {
    const id = insertEpisode(db(), { startMs: T0 });
    const post = (b: object) => t.send("POST", "/api/audio/labels", b);
    const base = { startMs: T0, endMs: T0 + 1000, label: "bark" };
    expect((await post({ ...base, cameraId: "nope" })).statusCode).toBe(404);
    expect((await post({ ...base, cameraId: "fake-1", episodeId: 999 })).statusCode).toBe(404);
    expect((await post({ ...base, cameraId: "fake-2", episodeId: id })).statusCode).toBe(400);
    expect((await post({ ...base, cameraId: "fake-1", endMs: T0 + 11 * 60_000 })).statusCode).toBe(
      400,
    );
    const manual = audioLabelSchema.parse((await post({ ...base, cameraId: "fake-1" })).json());
    expect(manual.source).toBe("manual");
    const tooLong = await t.send("PATCH", `/api/audio/labels/${manual.id}`, {
      endMs: T0 + 11 * 60_000,
    });
    expect(tooLong.statusCode).toBe(400);
    const list = await t.get(`/api/audio/labels?cameraId=fake-1&from=${T0 - 1}&to=${T0 + 5000}`);
    expect(list.json()).toHaveLength(1);
  });

  it("merges overlapping spans, gates complete, audits delete", async () => {
    const H = 3_600_000;
    const make = async (startMs: number, endMs: number, extra = {}) =>
      audioLabelSpanSchema.parse(
        (
          await t.send("POST", "/api/audio/label-spans", {
            cameraId: "fake-1",
            startMs,
            endMs,
            ...extra,
          })
        ).json(),
      );
    const a = await make(T0, T0 + H);
    const touching = await make(T0 + H, T0 + 2 * H);
    expect(touching.id).not.toBe(a.id);
    const merged = await make(T0 + H / 2, T0 + H + 1000, { heldOut: true });
    expect(merged.id).toBe(a.id);
    expect([merged.startMs, merged.endMs, merged.heldOut]).toEqual([T0, T0 + 2 * H, true]);
    expect((await t.get("/api/audio/label-spans?cameraId=fake-1")).json()).toHaveLength(1);

    const ep = insertEpisode(db(), { startMs: T0 + 1000 });
    const blocked = await t.send("PATCH", `/api/audio/label-spans/${a.id}`, { complete: true });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("unreviewed_episodes");
    const spanNow = audioLabelSpanSchema.parse((await t.get("/api/audio/label-spans")).json()[0]);
    expect(spanNow.counts).toEqual({ episodes: 1, unreviewed: 1, labels: 0 });
    await t.send("POST", "/api/audio/labels", {
      cameraId: "fake-1",
      episodeId: ep,
      startMs: T0 + 1000,
      endMs: T0 + 4000,
      label: "bark",
    });
    const done = await t.send("PATCH", `/api/audio/label-spans/${a.id}`, { complete: true });
    expect(done.statusCode).toBe(200);
    expect(done.json().complete).toBe(true);
    // Moving an edge clears complete.
    const moved = await t.send("PATCH", `/api/audio/label-spans/${a.id}`, { endMs: T0 + H });
    expect(moved.json().complete).toBe(false);

    expect((await t.send("DELETE", `/api/audio/label-spans/${a.id}`)).statusCode).toBe(204);
    const rows = db().select().from(auditLog).where(eq(auditLog.action, "audio.span.delete")).all();
    expect(rows).toHaveLength(1);
    expect(
      (await t.send("PATCH", "/api/audio/label-spans/999", { complete: true })).statusCode,
    ).toBe(404);
  });

  it("evaluates complete spans only", async () => {
    const H = 3_600_000;
    const hour = Math.floor(T0 / H) * H;
    const span = audioLabelSpanSchema.parse(
      (
        await t.send("POST", "/api/audio/label-spans", {
          cameraId: "fake-1",
          startMs: hour,
          endMs: hour + H,
          heldOut: true,
        })
      ).json(),
    );
    insertEpisode(db(), { startMs: hour + 1000, review: "confirmed" });
    await t.send("POST", "/api/audio/labels", {
      cameraId: "fake-1",
      startMs: hour + 1000,
      endMs: hour + 2000,
      label: "bark",
    });
    const before = audioEvaluationSchema.parse(
      (await t.get(`/api/audio/evaluation?spanIds=${span.id}`)).json(),
    );
    expect(before).toMatchObject({ incompleteSpans: 1, hours: [] });
    await t.send("PATCH", `/api/audio/label-spans/${span.id}`, { complete: true });
    const after = audioEvaluationSchema.parse(
      (await t.get("/api/audio/evaluation?heldOut=true")).json(),
    );
    expect(after.totals).toMatchObject({
      hours: 1,
      manualEpisodes: 1,
      detectedEpisodes: 1,
      matched: 1,
    });
    expect((await t.get("/api/audio/evaluation")).statusCode).toBe(400);
    expect((await t.get("/api/audio/evaluation?spanIds=999")).statusCode).toBe(404);
  });

  it("answers 404 for an unknown export job and export span", async () => {
    expect((await t.get("/api/audio/export/nope")).statusCode).toBe(404);
    expect((await t.send("POST", "/api/audio/export", { spanIds: [999] })).statusCode).toBe(404);
  });
});

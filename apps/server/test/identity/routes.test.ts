import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog, cropLabels, trackIdentities } from "@doggodash/db";
import {
  cropListSchema,
  cropSchema,
  dogSchema,
  gallerySchema,
  identityRoutes,
  identitySpanSchema,
  type RouteContract,
  reviewListSchema,
  trackIdentitySchema,
} from "@doggodash/shared";
import { asc, like } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IdentityError } from "../../src/identity/index.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import type { AudioApp } from "../audio/fixtures.js";
import {
  correctTrack,
  identityApp,
  insertDog,
  insertEmbedding,
  insertSpan,
  labelCrop,
  near,
  T0,
} from "./routes-fixture.js";

const H = 3_600_000;

describe("identity routes", () => {
  let t: AudioApp;
  beforeEach(async () => {
    t = await identityApp();
  });
  afterEach(async () => {
    await t.close();
  });
  const db = () => t.services.db.db;
  const cropsDir = () => t.services.paths.cropsDir;
  const put = (url: string, body: unknown) =>
    t.app.inject({
      method: "PUT",
      url,
      headers: {
        cookie: "dd_session=good",
        "x-doggodash": "1",
        "content-type": "application/json",
      },
      payload: JSON.stringify(body),
    });

  /** Dogs A (axis 0) and B (axis 1), each with 3 labelled day crops on its own tracks. */
  function dayGallery() {
    const a = insertDog(db(), "Alpha");
    const b = insertDog(db(), "Beta");
    for (const [dog, axis] of [
      [a, 0],
      [b, 1],
    ] as const) {
      for (let i = 0; i < 3; i++) {
        const tr = insertTrack(db(), { startMs: T0 - 10 * H + axis * H + i * 60_000 });
        const emb = insertEmbedding(db(), {
          trackId: tr.id,
          tsMs: T0 - 10 * H + tr.id,
          vector: near(axis, 0.01),
        });
        labelCrop(db(), emb.id, "dog", dog);
      }
    }
    return { a, b };
  }

  it("registers all 20 identity routes, each behind auth", async () => {
    const contracts = Object.values(identityRoutes) as RouteContract[];
    expect(contracts).toHaveLength(20);
    for (const c of contracts) {
      expect(t.app.hasRoute({ method: c.method, url: c.path }), c.path).toBe(true);
      const res = await t.app.inject({
        method: c.method as "GET",
        url: c.path.replace(/:\w+/g, "1"),
        headers: { "x-doggodash": "1", "content-type": "application/json" },
        ...(c.method === "GET" ? {} : { payload: "{}" }),
      });
      expect(res.statusCode, `${c.method} ${c.path}`).toBe(401);
    }
  });

  it("refuses a mutation without the CSRF header", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: "/api/dogs",
      headers: { cookie: "dd_session=good", "content-type": "application/json" },
      payload: JSON.stringify({ name: "Rex" }),
    });
    expect(res.statusCode).toBe(403);
  });

  it("dogs: create with a preset colour, refuse duplicates, archive, audit ids only", async () => {
    const created = await t.send("POST", "/api/dogs", { name: "Rex" });
    expect(created.statusCode).toBe(201);
    const rex = dogSchema.parse(created.json());
    expect(rex.color).toBe("#e4572e");
    expect((await t.send("POST", "/api/dogs", { name: "rex" })).statusCode).toBe(409);
    const second = dogSchema.parse((await t.send("POST", "/api/dogs", { name: "Bo" })).json());
    expect(second.color).toBe("#2e86ab");
    const archived = await t.send("PATCH", `/api/dogs/${rex.id}`, { archived: true });
    expect(archived.json().archived).toBe(true);
    // The name is free again once archived; un-archiving the old one then conflicts.
    expect((await t.send("POST", "/api/dogs", { name: "Rex" })).statusCode).toBe(201);
    expect((await t.send("PATCH", `/api/dogs/${rex.id}`, { archived: false })).statusCode).toBe(
      409,
    );
    expect((await t.send("PATCH", "/api/dogs/999", { name: "X" })).statusCode).toBe(404);
    const list = (await t.get("/api/dogs")).json().dogs as { id: number; archived: boolean }[];
    expect(list.map((d) => d.archived)).toEqual([false, false, true]);
    const rows = db().select().from(auditLog).where(like(auditLog.action, "dog.%")).all();
    expect(rows.length).toBe(4);
    for (const r of rows) expect(r.detail).not.toMatch(/Rex|Bo/);
  });

  it("crops: spread pages cover many tracks, cursors are stable while labelling", async () => {
    const tracks = [0, 1, 2].map((i) => insertTrack(db(), { startMs: T0 + i * 60_000 }));
    for (const tr of tracks) {
      for (let k = 0; k < 3; k++)
        insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + tr.id * 1000 + k });
    }
    const p1 = cropListSchema.parse((await t.get("/api/identity/crops?limit=3")).json());
    // First round: one crop per track, newest track first.
    expect(p1.items.map((c) => c.trackId)).toEqual([tracks[2]?.id, tracks[1]?.id, tracks[0]?.id]);
    expect(p1.nextCursor).toMatch(/^s~/);
    // Labelling page 1 does not shift page 2.
    for (const c of p1.items) {
      expect(
        (await put(`/api/identity/crops/${c.embeddingId}/label`, { identity: "not_ours" }))
          .statusCode,
      ).toBe(200);
    }
    const p2 = cropListSchema.parse(
      (await t.get(`/api/identity/crops?limit=3&cursor=${p1.nextCursor}`)).json(),
    );
    expect(p2.items).toHaveLength(3);
    expect(new Set(p2.items.map((c) => c.trackId)).size).toBe(3);
    expect(p2.items.every((c) => c.label === null)).toBe(true);
    const labelled = cropListSchema.parse(
      (await t.get("/api/identity/crops?status=labelled")).json(),
    );
    expect(labelled.items).toHaveLength(3);
    const time = cropListSchema.parse(
      (await t.get("/api/identity/crops?order=time&limit=4&status=all")).json(),
    );
    expect(time.items.map((c) => c.tsMs)).toEqual(
      [...time.items.map((c) => c.tsMs)].sort((a, b) => b - a),
    );
    const next = cropListSchema.parse(
      (
        await t.get(`/api/identity/crops?order=time&limit=10&status=all&cursor=${time.nextCursor}`)
      ).json(),
    );
    expect(next.items).toHaveLength(5);
    expect((await t.get("/api/identity/crops?cursor=bogus")).statusCode).toBe(400);
    expect((await t.get("/api/identity/crops?order=time&cursor=s~1~2~3")).statusCode).toBe(400);
  });

  it("crops: predictions once the lighting is decisive, uncertain first", async () => {
    const { a } = dayGallery();
    const tr = insertTrack(db(), { startMs: T0 });
    const sure = insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 1, vector: near(0, 0.01) });
    const mid = new Float32Array(8);
    mid[0] = Math.SQRT1_2;
    mid[1] = Math.SQRT1_2;
    const torn = insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 2, vector: mid });
    const ir = insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 3, lighting: "ir" });
    const list = cropListSchema.parse(
      (await t.get(`/api/identity/crops?trackId=${tr.id}&order=uncertain`)).json(),
    );
    expect(list.items.map((c) => c.embeddingId)).toEqual([torn.id, sure.id, ir.id]);
    const [first, second, third] = list.items;
    expect(first?.prediction?.vote).toBe("unknown");
    expect(second?.prediction).toMatchObject({ vote: "dog", dogId: a });
    // No IR gallery: no prediction.
    expect(third?.prediction).toBeNull();
  });

  it("crop labels: refusals, posture kept, empty label deleted, batch", async () => {
    const dog = insertDog(db(), "Alpha");
    const old = insertDog(db(), "Old", true);
    const tr = insertTrack(db(), { startMs: T0 });
    const held = insertTrack(db(), { startMs: T0 + 2 * H });
    const e1 = insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 1 });
    const e2 = insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 2 });
    const eh = insertEmbedding(db(), { trackId: held.id, tsMs: T0 + 2 * H + 1 });
    insertSpan(db(), { startMs: T0 + 2 * H, endMs: T0 + 3 * H, heldOut: true });
    const url = (id: number) => `/api/identity/crops/${id}/label`;

    const ok = await put(url(e1.id), { identity: "dog", dogId: dog, posture: "lying" });
    expect(ok.statusCode).toBe(200);
    expect(cropSchema.parse(ok.json()).label).toEqual({
      identity: "dog",
      dogId: dog,
      posture: "lying",
    });
    // posture omitted: kept; identity null: posture only.
    const kept = cropSchema.parse((await put(url(e1.id), { identity: null })).json());
    expect(kept.label).toEqual({ identity: null, dogId: null, posture: "lying" });
    const cleared = cropSchema.parse(
      (await put(url(e1.id), { identity: null, posture: null })).json(),
    );
    expect(cleared.label).toBeNull();
    expect(db().select().from(cropLabels).all()).toHaveLength(0);

    const code = async (id: number, body: object) => {
      const res = await put(url(id), body);
      return [res.statusCode, res.json().error?.code];
    };
    expect(await code(eh.id, { identity: "not_ours" })).toEqual([400, "held_out_span"]);
    expect(await code(e1.id, { identity: "dog", dogId: 999 })).toEqual([400, "unknown_dog"]);
    expect(await code(e1.id, { identity: "dog", dogId: old })).toEqual([400, "archived_dog"]);
    expect(await code(999, { identity: "not_ours" })).toEqual([404, "not_found"]);
    expect((await put(url(e1.id), { identity: "dog" })).statusCode).toBe(400);

    const batch = await t.send("POST", "/api/identity/crops/labels", {
      items: [
        { embeddingId: e1.id, identity: "dog", dogId: dog },
        { embeddingId: e2.id, identity: "bad_crop" },
        { embeddingId: eh.id, identity: "dog", dogId: dog },
        { embeddingId: 999, identity: "unsure" },
      ],
    });
    expect(batch.json()).toEqual({
      updated: 2,
      refused: [
        { embeddingId: eh.id, code: "held_out_span" },
        { embeddingId: 999, code: "not_found" },
      ],
    });
    const del = await t.send("DELETE", url(e2.id));
    expect(del.statusCode).toBe(200);
    expect(del.json().label).toBeNull();
    expect((await t.send("DELETE", url(999))).statusCode).toBe(404);

    // Held-out crops are listed only with status=all, flagged and without the model's guess.
    const unl = cropListSchema.parse((await t.get("/api/identity/crops?status=unlabelled")).json());
    expect(unl.items.map((c) => c.embeddingId)).toEqual([e2.id]);
    const all = cropListSchema.parse(
      (await t.get("/api/identity/crops?status=all&order=time")).json(),
    );
    const heldCrop = all.items.find((c) => c.embeddingId === eh.id);
    expect(heldCrop).toMatchObject({ heldOut: true, prediction: null });
  });

  it("crop image: served from the row's path under the crops dir only", async () => {
    const tr = insertTrack(db(), { startMs: T0 });
    const good = insertEmbedding(db(), { trackId: tr.id, tsMs: T0, crop: true }, cropsDir());
    const res = await t.get(`/api/identity/crops/${good.id}/image`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["cache-control"]).toBe("private, max-age=86400");
    expect(res.rawPayload).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    // Traversal in the stored path, a pattern-valid symlink that escapes, a missing file.
    writeFileSync(join(t.dir, "secret.jpg"), "secret");
    const evil = insertEmbedding(db(), { trackId: tr.id, tsMs: T0, crop: "../../secret.jpg" });
    const linkRel = "fake-1/2026-12-01/00000000-0000-0000-0000-000000000000.jpg";
    const linked = insertEmbedding(db(), { trackId: tr.id, tsMs: T0, crop: linkRel });
    symlinkSync(join(t.dir, "secret.jpg"), join(cropsDir(), linkRel));
    const missing = insertEmbedding(db(), {
      trackId: tr.id,
      tsMs: T0,
      crop: "fake-1/2026-12-01/11111111-1111-1111-1111-111111111111.jpg",
    });
    for (const id of [evil.id, linked.id, missing.id, 999]) {
      const r = await t.get(`/api/identity/crops/${id}/image`);
      expect(r.statusCode, String(id)).toBe(404);
      expect(r.body).not.toContain("secret");
    }
    expect([400, 404]).toContain(
      (await t.get("/api/identity/crops/..%2F..%2Fsecret.jpg/image")).statusCode,
    );
    const crop = cropListSchema.parse(
      (await t.get(`/api/identity/crops?status=all&trackId=${tr.id}&order=time`)).json(),
    );
    expect(crop.items.find((c) => c.embeddingId === evil.id)?.hasImage).toBe(false);
  });

  it("track identity and corrections: effective follows the correction, audited", async () => {
    const dog = insertDog(db(), "Alpha");
    const old = insertDog(db(), "Old", true);
    const tr = insertTrack(db(), { startMs: T0 });
    insertEmbedding(db(), { trackId: tr.id, tsMs: T0 + 1 });
    const before = trackIdentitySchema.parse((await t.get(`/api/identity/tracks/${tr.id}`)).json());
    expect(before).toMatchObject({ auto: { status: "pending" }, correction: null, heldOut: false });
    expect(before.embeddings).toHaveLength(1);

    const url = `/api/identity/tracks/${tr.id}/correction`;
    const res = await put(url, { kind: "dog", dogId: dog });
    expect(res.statusCode).toBe(200);
    const after = trackIdentitySchema.parse(res.json());
    expect(after.effective).toEqual({ status: "dog", dogId: dog });
    expect(after.correction).toMatchObject({ kind: "dog", dogId: dog });
    expect(after.auto.status).toBe("pending");

    expect((await put(url, { kind: "dog", dogId: old })).json().error.code).toBe("archived_dog");
    expect((await put(url, { kind: "mixed", dogId: dog })).statusCode).toBe(400);
    expect((await put("/api/identity/tracks/999/correction", { kind: "mixed" })).statusCode).toBe(
      404,
    );

    const cleared = trackIdentitySchema.parse((await t.send("DELETE", url)).json());
    expect(cleared.correction).toBeNull();
    expect(cleared.effective.status).toBe("pending");
    const actions = db()
      .select({ a: auditLog.action })
      .from(auditLog)
      .where(like(auditLog.action, "identity.correct%"))
      .orderBy(asc(auditLog.id))
      .all()
      .map((r) => r.a);
    expect(actions).toEqual(["identity.correct", "identity.correct.clear"]);
    expect((await t.get("/api/identity/tracks/999")).statusCode).toBe(404);
  });

  it("track identity: an uncorrected held-out track hides the model's guess", async () => {
    const { a, b } = dayGallery();
    insertSpan(db(), { startMs: T0, endMs: T0 + H, heldOut: true });
    const guessed = (trackId: number) =>
      db()
        .insert(trackIdentities)
        .values({
          trackId,
          autoStatus: "dog",
          autoDogId: a,
          autoConfidence: 1,
          autoVotes: JSON.stringify({ dogs: { [a]: 1 }, notOurs: 0, unknown: 0, total: 1 }),
          galleryRev: 1,
          computedMs: T0,
          effectiveStatus: "dog",
          effectiveDogId: a,
        })
        .run();
    const held = insertTrack(db(), { startMs: T0 + 1000 });
    insertEmbedding(db(), { trackId: held.id, tsMs: T0 + 2000, vector: near(0, 0.01) });
    guessed(held.id);
    const open = insertTrack(db(), { startMs: T0 + 2 * H });
    insertEmbedding(db(), { trackId: open.id, tsMs: T0 + 2 * H + 1, vector: near(0, 0.01) });
    guessed(open.id);
    const detail = async (id: number) =>
      trackIdentitySchema.parse((await t.get(`/api/identity/tracks/${id}`)).json());

    const blind = await detail(held.id);
    expect(blind).toMatchObject({
      heldOut: true,
      correction: null,
      auto: { status: "pending", dogId: null, confidence: null, votes: null },
      effective: { status: "pending", dogId: null },
    });
    expect(blind.embeddings).toHaveLength(1);
    expect(blind.embeddings[0]?.prediction).toBeNull();
    expect(JSON.stringify(blind)).not.toContain(`"dogId":${a}`);

    // Outside a held-out span the guess shows; once corrected the review is answered.
    const shown = await detail(open.id);
    expect(shown.auto).toMatchObject({ status: "dog", dogId: a });
    expect(shown.embeddings[0]?.prediction).toMatchObject({ vote: "dog", dogId: a });
    correctTrack(db(), held.id, "dog", b);
    const answered = await detail(held.id);
    expect(answered.correction).toMatchObject({ kind: "dog", dogId: b });
    expect(answered.auto).toMatchObject({ status: "dog", dogId: a });
  });

  it("gallery: counts, cohesion, decisive lightings and warnings", async () => {
    const empty = gallerySchema.parse((await t.get("/api/identity/gallery")).json());
    expect(empty.warnings).toContain("no_dogs");
    const { a, b } = dayGallery();
    const c = insertDog(db(), "Gamma");
    const g = gallerySchema.parse((await t.get("/api/identity/gallery")).json());
    expect(g.model).toBe("fake");
    expect(g.perDog.map((p) => [p.dogId, p.day, p.ir])).toEqual([
      [a, 3, 0],
      [b, 3, 0],
      [c, 0, 0],
      ["not_ours", 0, 0],
    ]);
    expect(g.perDog[0]?.cohesion).toBeGreaterThan(0.95);
    expect(g.perDog[2]?.cohesion).toBeNull();
    // Gamma has no crops: no lighting is decisive.
    expect(g.decisive).toEqual({ day: false, ir: false });
    expect(g.warnings).toEqual(["no_day_gallery", "no_ir_gallery", "dog_without_crops"]);
    await t.send("PATCH", `/api/dogs/${c}`, { archived: true });
    const g2 = gallerySchema.parse((await t.get("/api/identity/gallery")).json());
    expect(g2.decisive).toEqual({ day: true, ir: false });
    expect(g2.warnings).toEqual(["no_ir_gallery"]);
  });

  it("spans: create, patch (moving clears complete), delete guarded when held out", async () => {
    const spanEvents: Array<[number, number]> = [];
    t.services.events.on("identity.spans", (e) => spanEvents.push([e.from, e.to]));
    const make = await t.send("POST", "/api/identity/spans", {
      startMs: T0,
      endMs: T0 + 24 * H,
      heldOut: true,
      complete: true,
    });
    expect(make.statusCode).toBe(201);
    const span = identitySpanSchema.parse(make.json());
    expect(span.cameraId).toBeNull();
    expect(
      (
        await t.send("POST", "/api/identity/spans", {
          cameraId: "nope",
          startMs: T0,
          endMs: T0 + 1,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await t.send("POST", "/api/identity/spans", { startMs: T0, endMs: T0 + 9 * 24 * H }))
        .statusCode,
    ).toBe(400);

    const tr = insertTrack(db(), { startMs: T0 + H });
    insertTrack(db(), { startMs: T0 + H, class: "person" });
    correctTrack(db(), tr.id, "not_ours");
    const listed = identitySpanSchema.parse((await t.get("/api/identity/spans")).json()[0]);
    expect(listed.counts).toEqual({ tracks: 1, labelled: 1, cropLabels: 0 });

    const moved = await t.send("PATCH", `/api/identity/spans/${span.id}`, { endMs: T0 + 2 * H });
    expect(moved.json()).toMatchObject({ complete: false, endMs: T0 + 2 * H });
    expect(
      (await t.send("PATCH", `/api/identity/spans/${span.id}`, { startMs: T0 + 3 * H })).statusCode,
    ).toBe(400);
    await t.send("PATCH", `/api/identity/spans/${span.id}`, { complete: true });
    const refused = await t.send("DELETE", `/api/identity/spans/${span.id}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("held_out_complete");
    expect((await t.send("DELETE", `/api/identity/spans/${span.id}?force=true`)).statusCode).toBe(
      204,
    );
    expect((await t.send("DELETE", `/api/identity/spans/${span.id}`)).statusCode).toBe(404);
    // Held-out changes rebuild the statistics over the old and new range (refusals do not).
    expect(spanEvents).toEqual([
      [T0, T0 + 24 * H],
      [T0, T0 + 24 * H],
      [T0, T0 + 2 * H],
      [T0, T0 + 2 * H],
    ]);
    const actions = db()
      .select({ a: auditLog.action })
      .from(auditLog)
      .where(like(auditLog.action, "identity.span.%"))
      .orderBy(asc(auditLog.id))
      .all()
      .map((r) => r.a);
    expect(actions).toEqual([
      "identity.span.create",
      "identity.span.update",
      "identity.span.update",
      "identity.span.delete",
    ]);
  });

  it("review: oldest first, crops spread over the track, blind when held out", async () => {
    const blindId = insertSpan(db(), { startMs: T0, endMs: T0 + H, heldOut: true });
    const openId = insertSpan(db(), { startMs: T0, endMs: T0 + H });
    const t1 = insertTrack(db(), { startMs: T0 + 1000 });
    const t2 = insertTrack(db(), { startMs: T0 + 2000, thumbState: "done", thumbPath: "x/y.jpg" });
    insertTrack(db(), { startMs: T0 + 3000, class: "person" });
    const ids = Array.from(
      { length: 10 },
      (_, i) =>
        insertEmbedding(db(), { trackId: t1.id, tsMs: T0 + 1000 + i, crop: true }, cropsDir()).id,
    );
    correctTrack(db(), t2.id, "not_ours");

    const blind = reviewListSchema.parse(
      (await t.get(`/api/identity/review?spanId=${blindId}`)).json(),
    );
    expect(blind.heldOut).toBe(true);
    expect(blind.items.map((i) => i.trackId)).toEqual([t1.id, t2.id]);
    for (const item of blind.items) expect("prediction" in item).toBe(false);
    expect(blind.items[0]?.crops).toEqual([ids[0], ids[2], ids[4], ids[5], ids[7], ids[9]]);
    expect(blind.items[1]).toMatchObject({
      crops: [],
      thumbnailUrl: `/api/analytics/tracks/${t2.id}/thumbnail`,
      truth: { kind: "not_ours", dogId: null },
    });
    expect(blind.counts).toEqual({ tracks: 2, labelled: 1 });

    const open = reviewListSchema.parse(
      (await t.get(`/api/identity/review?spanId=${openId}&limit=1`)).json(),
    );
    expect(open.items[0]?.prediction).toEqual({ status: "pending", dogId: null, confidence: null });
    const page2 = reviewListSchema.parse(
      (
        await t.get(`/api/identity/review?spanId=${openId}&limit=1&cursor=${open.nextCursor}`)
      ).json(),
    );
    expect(page2.items.map((i) => i.trackId)).toEqual([t2.id]);
    expect(page2.nextCursor).toBeNull();
    expect((await t.get("/api/identity/review?spanId=999")).statusCode).toBe(404);
  });

  it("uses the identity service's gallery, rebuilds and corrections when one is attached", async () => {
    const { a } = dayGallery();
    const calls: string[] = [];
    const settings = { minGallery: 3, minScore: 0.5, minMargin: 0.05, minVotes: 2, minShare: 0.6 };
    const view = {
      rev: 7,
      model: "fake",
      perDog: [{ dogId: a, day: 0, ir: 0, cohesion: null }],
      decisive: { day: false, ir: false },
      warnings: [],
    };
    Object.defineProperty(t.services.analytics, "identity", {
      value: {
        gallery: () => view,
        snapshot: () => ({
          rev: 7,
          model: "fake",
          gallery: { dim: null, byLighting: new Map() },
          prepared: { settings },
          activeDogIds: [a],
          members: new Map(),
          view,
        }),
        rebuild: (reason: string) => calls.push(`rebuild:${reason}`),
        setCorrection: (id: number, c: { kind: string }) => {
          if (c.kind === "dog") throw new IdentityError("not_dog_group", "not a dog-group track");
          calls.push(`set:${id}`);
          return { status: c.kind, dogId: null };
        },
        clearCorrection: (id: number) => {
          calls.push(`clear:${id}`);
          return { status: "pending", dogId: null };
        },
      },
      configurable: true,
    });
    expect(gallerySchema.parse((await t.get("/api/identity/gallery")).json())).toEqual(view);
    const tr = insertTrack(db(), { startMs: T0 });
    const emb = insertEmbedding(db(), { trackId: tr.id, tsMs: T0, vector: near(0, 0.01) });
    // The service's (empty) gallery is used, not the labelled crops in the database.
    const crop = await put(`/api/identity/crops/${emb.id}/label`, { identity: "unsure" });
    expect(crop.json().prediction).toBeNull();
    await put(`/api/identity/tracks/${tr.id}/correction`, { kind: "not_a_dog" });
    const refused = await put(`/api/identity/tracks/${tr.id}/correction`, {
      kind: "dog",
      dogId: a,
    });
    expect([refused.statusCode, refused.json().error.code]).toEqual([400, "not_dog_group"]);
    await t.send("DELETE", `/api/identity/tracks/${tr.id}/correction`);
    expect(calls).toEqual(["rebuild:label", `set:${tr.id}`, `clear:${tr.id}`]);
    const actions = db()
      .select({ a: auditLog.action })
      .from(auditLog)
      .where(like(auditLog.action, "identity.%"))
      .orderBy(asc(auditLog.id))
      .all()
      .map((r) => r.a);
    expect(actions).toEqual(["identity.label", "identity.correct", "identity.correct.clear"]);
  });
});

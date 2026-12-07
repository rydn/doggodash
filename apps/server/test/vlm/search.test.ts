import { createHash } from "node:crypto";
import { audioLabelSpans, captions } from "@doggodash/db";
import {
  captionSearchSchema,
  captionSearchTokens,
  VLM_BEHAVIOURS,
  type VlmBehaviour,
} from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { Core, Services } from "../../src/services.js";
import { captionMatchExpression, searchCaptions } from "../../src/vlm/search.js";
import { tempDir, testServices } from "../helpers.js";
import { insertSpan } from "../identity/fixture.js";

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const MIN = 60_000;
const AUTH = { cookie: "dd_session=good" };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("caption search MATCH expression", () => {
  it("quotes each token as an AND-joined prefix term; operators and quotes are inert", () => {
    expect(captionMatchExpression(undefined)).toBeNull();
    expect(captionMatchExpression("")).toBeNull();
    expect(captionMatchExpression("  a ! * ")).toBeNull();
    expect(captionMatchExpression("Dog digs")).toBe('"dog"* AND "digs"*');
    // FTS5 syntax in the input only ever becomes quoted letter/digit tokens.
    expect(captionMatchExpression('dig" OR text:*')).toBe('"dig"* AND "or"* AND "text"*');
    expect(captionMatchExpression("NEAR(dog ball, 2)")).toBe('"near"* AND "dog"* AND "ball"*');
    expect(captionMatchExpression("dog -ball ^lawn {text}: (a OR b)")).toBe(
      '"dog"* AND "ball"* AND "lawn"* AND "text"* AND "or"*',
    );
    // At most 8 tokens, deduplicated, NFKC + lower case.
    expect(captionMatchExpression("Ｄｏｇ dog DOG")).toBe('"dog"*');
    const many = "aa bb cc dd ee ff gg hh ii jj";
    expect(captionMatchExpression(many)?.split(" AND ")).toHaveLength(8);
    for (const q of ['"', '""', "'", "*", "-", "(", ")", ":", "^", "NEAR(", "AND OR NOT"]) {
      const expr = captionMatchExpression(q);
      if (expr !== null) expect(expr).toMatch(/^("[\p{L}\p{N}]+"\*)( AND "[\p{L}\p{N}]+"\*)*$/u);
    }
  });
});

describe("caption search", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir("dd-vlm-search-"));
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
      }),
    });
    reconcileCameras(services.db.db, services.cameras, T0);
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  let subject = 0;
  function caption(
    text: string,
    startMs: number,
    opts: {
      kind?: "track" | "bark";
      cameraId?: string;
      behaviours?: Partial<Record<VlmBehaviour, number>>;
      provider?: "local" | "gemini";
    } = {},
  ): number {
    subject += 1;
    const scores = Object.fromEntries(VLM_BEHAVIOURS.map((b) => [b, opts.behaviours?.[b] ?? 0]));
    const gemini = opts.provider === "gemini";
    return services.db.db
      .insert(captions)
      .values({
        subjectKind: opts.kind ?? "track",
        subjectId: subject,
        cameraId: opts.cameraId ?? "fake-1",
        startMs,
        endMs: startMs + 20_000,
        text,
        behaviours: JSON.stringify(scores),
        dogsVisible: 1,
        provider: gemini ? "gemini" : "local",
        model: gemini ? "gemini-flash" : "m",
        modelSha256: gemini ? null : sha("x"),
        promptVersion: 3,
        latencyMs: 900,
        createdMs: startMs + 30_000,
      })
      .returning({ id: captions.id })
      .get().id;
  }

  const search = async (query: Record<string, string | number> = {}) => {
    const qs = new URLSearchParams(
      Object.entries(query).map(([k, v]) => [k, String(v)]),
    ).toString();
    const res = await app.inject({ url: `/api/captions/search?${qs}`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    return captionSearchSchema.parse(res.json());
  };
  const ids = (r: { items: { id: number }[] }) => r.items.map((i) => i.id);

  it("finds captions by prefix tokens, newest first, with provider and top behaviour", async () => {
    const a = caption("The dog digs in the flower bed.", T0, { behaviours: { digging: 0.9 } });
    const b = caption("Two dogs play with a ball.", T0 + MIN, {
      behaviours: { playing: 0.7, eating: 0.2 },
      provider: "gemini",
    });
    const c = caption("A cat sits on the fence.", T0 + 2 * MIN, { behaviours: { sleeping: 0.3 } });
    expect(ids(await search())).toEqual([c, b, a]);
    const dog = await search({ q: "dog" });
    expect(ids(dog)).toEqual([b, a]); // "dog"* matches dog and dogs
    expect(dog.items[0]).toMatchObject({
      id: b,
      provider: "gemini",
      model: "gemini-flash",
      subjectKind: "track",
      cameraId: "fake-1",
      promptVersion: 3,
      topBehaviour: "playing",
    });
    expect(dog.items[1]).toMatchObject({ provider: "local", topBehaviour: "digging" });
    expect(ids(await search({ q: "dog ball" }))).toEqual([b]); // AND
    expect(ids(await search({ q: "fen" }))).toEqual([c]); // prefix
    expect((await search({ q: "cat" })).items[0]?.topBehaviour).toBeNull(); // 0.3 < 0.5
    expect(ids(await search({ q: "zebra" }))).toEqual([]);
    // Only punctuation: no text condition, everything listed.
    expect(ids(await search({ q: '"*()' }))).toEqual([c, b, a]);
  });

  it("treats FTS5 syntax and injection attempts as plain words", async () => {
    const a = caption("The dog digs near the ball.", T0);
    caption("A cat sleeps.", T0 + MIN);
    const attempts = [
      '"',
      '" OR "',
      'dog" OR cat OR "',
      "dog OR cat",
      "NOT dog",
      "NEAR(dog ball)",
      "text:cat",
      "captions_fts:*",
      "*",
      "dog*",
      "^dog",
      "dog'); DROP TABLE captions; --",
      "') OR 1=1 --",
      "\u0000dog",
      "{text}: dog",
    ];
    for (const q of attempts) {
      const res = await app.inject({
        url: `/api/captions/search?q=${encodeURIComponent(q)}`,
        headers: AUTH,
      });
      expect(res.statusCode, q).toBe(200);
      const tokens = captionSearchTokens(q);
      const found = ids(captionSearchSchema.parse(res.json()));
      // Never more than a plain AND of the words: "dog OR cat" must not return the cat caption.
      if (tokens.length > 0 && tokens.every((t) => "the dog digs near the ball".includes(t))) {
        expect(found, q).toEqual([a]);
      } else if (tokens.length > 0) {
        expect(found, q).not.toContain(a + 1);
      }
    }
    expect(services.db.db.select().from(captions).all()).toHaveLength(2);
    expect(ids(await search({ q: "dog OR cat" }))).toEqual([]);
    // NEAR( is the word "near" here: it matches only because the caption says "near".
    expect(ids(await search({ q: "NEAR(dog ball)" }))).toEqual([a]);
    expect(ids(await search({ q: "NEAR(dog cat)" }))).toEqual([]);
  });

  it("never matches held-out captions, whatever the query or kind", async () => {
    const seenTrack = caption("The dog digs.", T0);
    const heldTrack = caption("The dog digs secretly.", T0 + 10 * MIN);
    const seenBark = caption("The dog barks at the gate.", T0 + 20 * MIN, { kind: "bark" });
    const heldBark = caption("The dog barks secretly.", T0 + 30 * MIN, { kind: "bark" });
    const otherCamBark = caption("The dog barks secretly too.", T0 + 30 * MIN, {
      kind: "bark",
      cameraId: "fake-2",
    });
    insertSpan(services.db.db, T0 + 9 * MIN, T0 + 11 * MIN, { heldOut: true });
    services.db.db
      .insert(audioLabelSpans)
      .values({
        cameraId: "fake-1",
        startMs: T0 + 29 * MIN,
        endMs: T0 + 31 * MIN,
        complete: true,
        heldOut: true,
        createdMs: T0,
        updatedMs: T0,
      })
      .run();
    // Identity spans hide tracks only, audio spans barks of their camera only.
    expect(ids(await search())).toEqual([otherCamBark, seenBark, seenTrack]);
    expect(ids(await search({ q: "secretly" }))).toEqual([otherCamBark]);
    expect(ids(await search({ q: "secretly", kind: "track" }))).toEqual([]);
    expect(ids(await search({ q: "secretly", cameraId: "fake-1" }))).toEqual([]);
    expect(ids(await search({ kind: "bark" }))).toEqual([otherCamBark, seenBark]);
    expect(ids(await search({ from: T0 + 10 * MIN, to: T0 + 11 * MIN }))).toEqual([]);
    expect(heldTrack).not.toBe(heldBark);
  });

  it("filters by kind, camera, time and behaviour, and works with the VLM off", async () => {
    expect(services.vlm.vlmSettings().enabled).toBe(false);
    const a = caption("The dog eats.", T0, { behaviours: { eating: 0.5 } });
    const b = caption("The dog eats a bit.", T0 + MIN, { behaviours: { eating: 0.49 } });
    const c = caption("The dog barks.", T0 + 2 * MIN, { kind: "bark", cameraId: "fake-2" });
    expect(ids(await search({ kind: "track" }))).toEqual([b, a]);
    expect(ids(await search({ kind: "bark" }))).toEqual([c]);
    expect(ids(await search({ cameraId: "fake-2" }))).toEqual([c]);
    expect(ids(await search({ behaviour: "eating" }))).toEqual([a]); // >= 0.5
    expect(ids(await search({ from: T0 + MIN }))).toEqual([c, b]);
    expect(ids(await search({ to: T0 + MIN }))).toEqual([a]); // [from, to)
    expect(ids(await search({ from: T0, to: T0 + 2 * MIN, q: "dog" }))).toEqual([b, a]);
  });

  it("pages by a stable (startMs, id) cursor and validates the query", async () => {
    const all: { id: number; startMs: number }[] = [];
    // Three share a start: the id breaks the tie.
    for (let i = 0; i < 7; i += 1) {
      const startMs = T0 + (i < 3 ? 0 : i) * MIN;
      all.push({ id: caption(`Dog number ${i}.`, startMs), startMs });
    }
    const newestFirst = all
      .sort((x, y) => y.startMs - x.startMs || y.id - x.id)
      .map((row) => row.id);
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<typeof search>> = await search({
        q: "dog",
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...ids(page));
      cursor = page.nextCursor;
      pages += 1;
      // A caption written meanwhile (newer) does not shift the later pages.
      if (pages === 1) caption("Dog newest.", T0 + 60 * MIN);
    } while (cursor !== null);
    expect(seen).toEqual(newestFirst);
    expect(pages).toBe(4);
    expect((await search({ limit: 100 })).nextCursor).toBeNull();

    const bad = async (qs: string) =>
      (await app.inject({ url: `/api/captions/search?${qs}`, headers: AUTH })).statusCode;
    expect(await bad("cursor=abc")).toBe(400);
    expect(await bad("cursor=5~0")).toBe(400);
    expect(await bad("limit=0")).toBe(400);
    expect(await bad(`limit=101`)).toBe(400);
    expect(await bad(`q=${"a".repeat(101)}`)).toBe(400);
    expect(await bad("kind=zone")).toBe(400);
    expect(await bad("behaviour=flying")).toBe(400);
    expect(await bad(`from=${T0}&to=${T0}`)).toBe(400);
    const anon = await app.inject({ url: "/api/captions/search" });
    expect(anon.statusCode).toBe(401);
    // The same function without the route.
    expect(searchCaptions(services.db.db, { limit: 1, q: "newest" }).items).toHaveLength(1);
  });
});

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  audioLabelSpans,
  auditLog,
  barkEpisodes,
  captions,
  identitySpans,
  notifications,
  tracks,
  vlmJobs,
} from "@doggodash/db";
import {
  CAPTION_MAX_WORDS,
  captionResultSchema,
  QWEN3_VL_2B_Q4_K_M_SHA256,
  vlmStatusSchema,
} from "@doggodash/shared";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listTracks } from "../../src/analytics/queries.js";
import { listEpisodes } from "../../src/audio/queries.js";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { buildHttpServer } from "../../src/http/server.js";
import { createNotify } from "../../src/notify/index.js";
import type { ClipRunner } from "../../src/playback/clips.js";
import type { Core, Services } from "../../src/services.js";
import { LlamaClient, loopbackBaseUrl } from "../../src/vlm/client.js";
import { frameArgs, frameTimes, unionCrop } from "../../src/vlm/frames.js";
import {
  createVlm,
  FOOTAGE_WAIT_MS,
  QUEUE_CAP,
  RETRY_DELAY_MS,
  type VlmOptions,
  type VlmService,
} from "../../src/vlm/index.js";
import { ANSWER_SCHEMA, chatRequest, cleanCaption, parseAnswer } from "../../src/vlm/prompt.js";
import { captionHeldOutSql } from "../../src/vlm/queries.js";
import { llamaServerArgs, llamaServerEnv } from "../../src/vlm/server.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { insertEpisode } from "../audio/fixtures.js";
import { tempDir, testServices } from "../helpers.js";
import { insertSpan } from "../identity/fixture.js";
import { insertSegment, recorderPath } from "../playback/helpers.js";
import { DEFAULT_ANSWER, FakeLlamaServer } from "./fake-llama-server.js";

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const MODEL_BYTES = "synthetic model bytes";
const MMPROJ_BYTES = "synthetic projector bytes";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const completion = (content: unknown) => ({
  choices: [
    { message: { content: typeof content === "string" ? content : JSON.stringify(content) } },
  ],
});

describe("VLM prompt and answer", () => {
  it("asks for JSON at temperature 0 with the frames as data URIs and never a name", () => {
    const body = chatRequest("track", [Buffer.from([1, 2]), Buffer.from([3])]);
    expect(body.temperature).toBe(0);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.schema).toBe(ANSWER_SCHEMA);
    const parts = body.messages[0]?.content ?? [];
    const images = parts.filter((p) => p.type === "image_url");
    expect(images).toHaveLength(2);
    for (const image of images) {
      expect((image as { image_url: { url: string } }).image_url.url).toMatch(
        /^data:image\/jpeg;base64,/,
      );
    }
    const text = (parts.at(-1) as { text: string }).text;
    expect(text).toContain("the dog");
    expect(text).toContain("never guess a name");
  });

  it("accepts a well formed answer, clamps scores and trims the caption", () => {
    const answer = parseAnswer(
      completion({
        caption: `  ${"word ".repeat(40)}  `,
        behaviours: { ...DEFAULT_ANSWER.behaviours, eating: 1.5, digging: -1 },
        dogsVisible: 7,
      }),
    );
    expect(answer?.text.split(" ")).toHaveLength(CAPTION_MAX_WORDS);
    expect(answer?.behaviours.eating).toBe(1);
    expect(answer?.behaviours.digging).toBe(0);
    expect(answer?.dogsVisible).toBe(3);
    expect(cleanCaption("a\u0000b\n  c")).toBe("a b c");
  });

  it("rejects answers that are not the JSON we asked for", () => {
    expect(parseAnswer(completion("the dog digs"))).toBeNull();
    expect(parseAnswer(completion({ caption: "x", dogsVisible: 1 }))).toBeNull();
    expect(parseAnswer(completion({ ...DEFAULT_ANSWER, caption: "   " }))).toBeNull();
    expect(parseAnswer({})).toBeNull();
    expect(parseAnswer(null)).toBeNull();
  });
});

describe("llama-server arguments and client", () => {
  const cfg = {
    server_binary: "/x/bin/llama-server",
    model: "/x/models/vlm/m.gguf",
    mmproj: "/x/models/vlm/p.gguf",
    model_sha256: null,
    mmproj_sha256: null,
    model_name: "m",
    threads: 4,
    gpu_layers: 99,
    ctx_size: 4096,
    gemini: { allow: true, api_key_file: "/x/secrets/gemini-api-key", timeout_s: 30 },
  };

  it("binds 127.0.0.1 only, runs offline with one slot and no web UI, never -hf", () => {
    const args = llamaServerArgs(cfg, 41234);
    expect(args.slice(0, 4)).toEqual(["--host", "127.0.0.1", "--port", "41234"]);
    for (const flag of ["--offline", "--no-webui", "--no-slots"]) expect(args).toContain(flag);
    expect(args[args.indexOf("--parallel") + 1]).toBe("1");
    expect(args[args.indexOf("--ctx-size") + 1]).toBe("4096");
    expect(args.some((a) => /^-hf|hf-repo|-mmu|--mmproj-url|--connect/.test(a))).toBe(false);
    // The key is never on the command line.
    expect(llamaServerEnv("k3y")).toEqual({ LLAMA_API_KEY: "k3y" });
    expect(args.join(" ")).not.toContain("k3y");
  });

  it("refuses any base URL that is not http://127.0.0.1:<port>", () => {
    expect(loopbackBaseUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    for (const bad of [
      "http://localhost:8080",
      "http://192.0.2.1:8080",
      "https://127.0.0.1:8080",
      "http://user:pw@127.0.0.1:8080",
      "http://127.0.0.1:8080/v1",
      "http://127.0.0.1",
      "not a url",
    ]) {
      expect(() => loopbackBaseUrl(bad), bad).toThrow();
      expect(() => new LlamaClient(bad, "k")).toThrow();
    }
  });
});

describe("VLM frames", () => {
  it("spreads 4 to 6 frames over the event", () => {
    expect(frameTimes(0, 8000)).toEqual([1000, 3000, 5000, 7000]);
    expect(frameTimes(0, 60_000)).toHaveLength(6);
    expect(frameTimes(0, 25_000)).toHaveLength(5);
  });

  it("crops to the union of the boxes grown by 30 %, inside the frame", () => {
    const crop = unionCrop([
      { x: 0.2, y: 0.2, w: 0.1, h: 0.1 },
      { x: 0.4, y: 0.3, w: 0.1, h: 0.1 },
    ]);
    const close = (v: number) => Number(v.toFixed(4));
    expect(crop && Object.values(crop).map(close)).toEqual([0.155, 0.17, 0.39, 0.26]);
    expect(unionCrop([{ x: 0.9, y: 0.9, w: 0.1, h: 0.1 }])).toMatchObject({ x: 0.85, w: 0.15 });
    expect(unionCrop([])).toBeNull();
  });

  it("scales to 448 px on the long side, cropping only when there is a box", () => {
    const whole = frameArgs("/r/a.mp4", 1500, null, "/t/o.jpg");
    expect(whole[whole.indexOf("-vf") + 1]).toBe(
      "scale=w='if(gte(iw,ih),448,-2)':h='if(gte(iw,ih),-2,448)'",
    );
    expect(whole[whole.indexOf("-ss") + 1]).toBe("1.500");
    const cropped = frameArgs("/r/a.mp4", 0, { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, "/t/o.jpg");
    expect(cropped[cropped.indexOf("-vf") + 1]).toMatch(/^crop=w=trunc\(iw\*0\.3000/);
  });
});

describe("VLM service", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let vlm: VlmService;
  let fake: FakeLlamaServer;
  let now: number;
  let load: number;
  let ffmpegCalls: string[][];

  const run: ClipRunner = async (_ffmpeg, args) => {
    ffmpegCalls.push([...args]);
    writeFileSync(args.at(-1) as string, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  };

  function setup(
    options: {
      yaml?: string | ((dir: string) => string);
      vlm?: Partial<VlmOptions>;
      enable?: boolean;
    } = {},
  ): void {
    ({ dir, cleanup } = tempDir("dd-vlm-"));
    mkdirSync(join(dir, "bin"), { recursive: true });
    mkdirSync(join(dir, "models", "vlm"), { recursive: true });
    writeFileSync(join(dir, "bin", "llama-server"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(dir, "bin", "llama-server"), 0o755);
    writeFileSync(join(dir, "models", "vlm", "m.gguf"), MODEL_BYTES);
    writeFileSync(join(dir, "models", "vlm", "p.gguf"), MMPROJ_BYTES);
    const yaml =
      (typeof options.yaml === "function" ? options.yaml(dir) : options.yaml) ??
      `vlm:
  model: ${dir}/models/vlm/m.gguf
  mmproj: ${dir}/models/vlm/p.gguf
  model_sha256: "${sha(MODEL_BYTES)}"
  mmproj_sha256: "${sha(MMPROJ_BYTES)}"
`;
    fake = new FakeLlamaServer();
    now = T0 + 60_000;
    load = 0;
    ffmpegCalls = [];
    services = testServices(dir, {
      extraServerYaml: yaml,
      areas: (core: Core) => {
        const clocked = { ...core, clock: { now: () => now } };
        const notify = createNotify(core);
        return {
          notify,
          vlm: createVlm(
            { ...clocked, notify },
            {
              spawn: fake.spawn,
              run,
              loadAvg: () => load,
              cores: 4,
              healthPollMs: 5,
              startupTimeoutMs: 2000,
              backoff: { initialMs: 5, maxMs: 20, jitter: 0 },
              rssOf: async () => 123 * 1024 * 1024,
              ...options.vlm,
            },
          ),
        };
      },
    });
    reconcileCameras(services.db.db, services.cameras, T0);
    vlm = services.vlm;
    // captionsOn(): enabled and a provider chosen (the default is off on a fresh database).
    if (options.enable !== false) vlm.patchSettings({ enabled: true, provider: "local" });
  }

  afterEach(async () => {
    await vlm.stop();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  /** A dog track T0..T0+20 s covered by a closed main segment. */
  function dogTrack(
    startMs = T0,
    seconds = 20,
    klass: "dog" | "cat" = "dog",
    withSegment = true,
  ): number {
    if (withSegment) {
      insertSegment(services.db.db, {
        path: recorderPath("fake-1", startMs - 10_000),
        startMs: startMs - 10_000,
        durationMs: 60_000,
      });
    }
    return insertTrack(services.db.db, {
      startMs,
      endMs: startMs + seconds * 1000,
      class: klass,
    }).id;
  }

  const job = (id: number) =>
    services.db.db.select().from(vlmJobs).where(eq(vlmJobs.subjectId, id)).get();

  describe("with files that check out", () => {
    beforeEach(async () => {
      setup();
      await vlm.start();
    });

    it("captions a closed dog track: loopback, per-start key, 4 frames, JSON", async () => {
      const id = dogTrack();
      const before = services.db.db.select().from(tracks).where(eq(tracks.id, id)).get();
      vi.stubEnv("LLAMA_ARG_HF_REPO", "someone/some-model");
      services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
      await vlm.kick();
      vi.unstubAllEnvs();
      expect(job(id)).toMatchObject({ state: "done", attempts: 1, reason: null });
      const caption = services.db.db.select().from(captions).get();
      expect(caption).toMatchObject({
        subjectKind: "track",
        subjectId: id,
        text: DEFAULT_ANSWER.caption,
        dogsVisible: 1,
        modelSha256: sha(MODEL_BYTES),
        promptVersion: 1,
      });
      expect(JSON.parse(caption?.behaviours ?? "{}")).toEqual(DEFAULT_ANSWER.behaviours);
      // The server: loopback, offline, a fresh key in its env (not its args).
      expect(fake.calls).toHaveLength(1);
      const call = fake.calls[0];
      expect(call?.command).toBe(join(dir, "bin", "llama-server"));
      expect(call?.args).toContain("--offline");
      expect(call?.args[call.args.indexOf("--host") + 1]).toBe("127.0.0.1");
      const key = call?.env["LLAMA_API_KEY"] ?? "";
      expect(key.length).toBeGreaterThanOrEqual(32);
      expect(call?.args.join(" ")).not.toContain(key);
      // Nothing of the server's own environment (e.g. a LLAMA_ARG_HF_REPO) reaches the child.
      expect(Object.keys(call?.env ?? {}).filter((k) => k.startsWith("LLAMA_ARG"))).toEqual([]);
      // The request: 4 JPEG data URIs, temperature 0, JSON schema.
      const chat = fake.chats[0];
      expect(chat?.authorization).toBe(`Bearer ${key}`);
      expect(chat?.body.temperature).toBe(0);
      expect(chat?.body.response_format?.type).toBe("json_schema");
      const images = chat?.body.messages?.[0]?.content?.filter((p) => p.type === "image_url");
      expect(images).toHaveLength(4);
      expect(ffmpegCalls).toHaveLength(4);
      // Cropped around the dog (its best box: no samples).
      expect(ffmpegCalls[0]?.[ffmpegCalls[0].indexOf("-vf") + 1]).toMatch(/^crop=/);
      // The track itself is untouched: captions are annotations.
      expect(services.db.db.select().from(tracks).where(eq(tracks.id, id)).get()).toEqual(before);
      const status = vlmStatusSchema.parse(vlm.vlmStatus());
      expect(status).toMatchObject({ state: "ready", queued: 0, done24h: 1, failed24h: 0 });
      expect(status.model).toEqual({
        name: "qwen3-vl-2b-instruct-q4_k_m",
        sha256: sha(MODEL_BYTES),
      });
      await vi.waitFor(() => expect(vlm.vlmStatus().rssBytes).toBe(123 * 1024 * 1024));
    });

    it("only queues dog tracks of minEventSeconds, and nothing while off", async () => {
      expect(vlm.enqueue("track", dogTrack(T0, 3))).toBeNull();
      expect(vlm.enqueue("track", dogTrack(T0 + 100_000, 20, "cat"))).toBeNull();
      const open = insertTrack(services.db.db, { startMs: T0, endMs: null }).id;
      expect(vlm.enqueue("track", open)).toBeNull();
      vlm.patchSettings({ captionTracks: false });
      expect(vlm.enqueue("track", dogTrack(T0 + 200_000))).toBeNull();
      vlm.patchSettings({ captionTracks: true, enabled: false });
      expect(vlm.enqueue("track", dogTrack(T0 + 300_000))).toBeNull();
      expect(vlm.vlmStatus().state).toBe("off");
      // Enabled without a provider is still off (captionsOn).
      vlm.patchSettings({ enabled: true, provider: "off" });
      expect(vlm.enqueue("track", dogTrack(T0 + 400_000))).toBeNull();
      expect(vlm.vlmStatus().state).toBe("off");
      expect(fake.calls).toHaveLength(0);
    });

    it("captions a bark episode (whole frame without a track) and leaves the episode alone", async () => {
      insertSegment(services.db.db, {
        path: recorderPath("fake-1", T0 - 10_000),
        startMs: T0 - 10_000,
        durationMs: 60_000,
      });
      const episode = insertEpisode(services.db.db, { startMs: T0, endMs: T0 + 4000 });
      const before = services.db.db.select().from(barkEpisodes).all();
      services.events.emit({ type: "bark.ended", cameraId: "fake-1", episodeId: episode });
      await vlm.kick();
      expect(job(episode)).toMatchObject({ subjectKind: "bark", state: "done" });
      expect(ffmpegCalls[0]?.[ffmpegCalls[0].indexOf("-vf") + 1]).toMatch(/^scale=/);
      expect(services.db.db.select().from(barkEpisodes).all()).toEqual(before);
      const result = captionResultSchema.parse(vlm.captionResult("bark", episode));
      expect(result.caption?.subjectKind).toBe("bark");
    });

    it("waits for closed footage, then gives up after FOOTAGE_WAIT_MS", async () => {
      const id = dogTrack(T0, 20, "dog", false);
      vlm.enqueue("track", id);
      await vlm.kick();
      expect(job(id)?.state).toBe("queued");
      expect(fake.calls).toHaveLength(0);
      now = T0 + 20_000 + FOOTAGE_WAIT_MS;
      await vlm.kick();
      expect(job(id)).toMatchObject({ state: "skipped", reason: "footage_gone" });
    });

    it("stops the server after idleStopMinutes without a job", async () => {
      vlm.enqueue("track", dogTrack());
      await vlm.kick();
      expect(vlm.serverPhase()).toBe("ready");
      now += 9 * 60_000;
      await vlm.tick();
      expect(vlm.serverPhase()).toBe("ready");
      now += 60_000;
      await vlm.tick();
      expect(vlm.serverPhase()).toBe("stopped");
      expect(fake.running).toBe(false);
      expect(vlm.vlmStatus()).toMatchObject({ state: "idle", rssBytes: null });
      // The next job starts it again, with a new port and key.
      vlm.enqueue("track", dogTrack(T0 + 600_000));
      now += 10 * 60_000;
      await vlm.kick();
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1]?.env["LLAMA_API_KEY"]).not.toBe(fake.calls[0]?.env["LLAMA_API_KEY"]);
    });

    it("keeps to maxJobsPerHour and defers while the host is busy", async () => {
      vlm.patchSettings({ maxJobsPerHour: 1 });
      const a = dogTrack(T0);
      const b = dogTrack(T0 + 100_000);
      vlm.enqueue("track", a);
      vlm.enqueue("track", b);
      await vlm.kick();
      expect([job(a)?.state, job(b)?.state]).toEqual(["done", "queued"]);
      expect(vlm.vlmStatus().reason).toBe("deferred: hourly limit reached");
      now += 60 * 60_000 + 1;
      load = 3.5; // > 70 % of 4 cores
      await vlm.kick();
      expect(job(b)?.state).toBe("queued");
      expect(vlm.vlmStatus().reason).toBe("deferred: host busy");
      load = 0.5;
      await vlm.kick();
      expect(job(b)?.state).toBe("done");
    });

    it("backfills closed past events in range, newest first, under the limit and hourly cap", async () => {
      const H = 60 * 60_000;
      const db = services.db.db;
      const jobOfKind = (kind: "track" | "bark", id: number) =>
        db
          .select()
          .from(vlmJobs)
          .all()
          .find((j) => j.subjectKind === kind && j.subjectId === id);
      vlm.patchSettings({ maxJobsPerHour: 2 });
      const outside = dogTrack(T0 - 5 * H);
      const old = dogTrack(T0 - 3 * H);
      const mid = dogTrack(T0 - 2 * H);
      const had = dogTrack(T0 - 2 * H + 600_000);
      db.insert(vlmJobs)
        .values({
          subjectKind: "track",
          subjectId: had,
          cameraId: "fake-1",
          startMs: T0 - 2 * H + 600_000,
          endMs: T0 - 2 * H + 620_000,
          state: "done",
          enqueuedMs: T0 - H,
          finishedMs: T0 - H,
        })
        .run();
      insertSegment(db, {
        path: recorderPath("fake-1", T0 - 1.5 * H - 10_000),
        startMs: T0 - 1.5 * H - 10_000,
        durationMs: 60_000,
      });
      const bark = insertEpisode(db, { startMs: T0 - 1.5 * H, endMs: T0 - 1.5 * H + 4000 });
      const recent = dogTrack(T0 - H);
      const short = dogTrack(T0 - H + 120_000, 2);
      const cat = dogTrack(T0 - H + 240_000, 20, "cat");
      const gone = dogTrack(T0 - H + 360_000, 20, "dog", false);
      const open = insertTrack(db, { startMs: T0 - H + 480_000, endMs: null }).id;
      const live = dogTrack(now - 5000); // ends after now: not a past event

      const result = vlm.backfill({ from: T0 - 4 * H, to: T0 + H, limit: 3 });
      expect(result).toEqual({ queued: 3, noFootage: 1, remaining: 1, queuedTotal: 3 });
      for (const id of [recent, mid]) expect(jobOfKind("track", id)?.state).toBe("queued");
      expect(jobOfKind("bark", bark)?.state).toBe("queued");
      for (const id of [outside, old, short, cat, gone, open, live]) {
        expect(jobOfKind("track", id)).toBeUndefined();
      }
      expect(jobOfKind("track", had)?.state).toBe("done");

      await vlm.kick();
      const states = db.select().from(vlmJobs).all();
      expect(states.filter((j) => j.state === "done")).toHaveLength(3); // had + 2 this hour
      expect(states.filter((j) => j.state === "queued")).toHaveLength(1);
      expect(vlm.vlmStatus().reason).toBe("deferred: hourly limit reached");

      // Again: only what is left (the oldest one); events with jobs are not queued twice.
      expect(vlm.backfill({ from: T0 - 4 * H, to: T0, limit: 50 })).toEqual({
        queued: 1,
        noFootage: 1,
        remaining: 0,
        queuedTotal: 2,
      });
      expect(jobOfKind("track", old)?.state).toBe("queued");
    });

    it("backfills nothing past the queue cap and nothing while off", async () => {
      const db = services.db.db;
      vlm.patchSettings({ maxJobsPerHour: 1 });
      db.insert(vlmJobs)
        .values(
          Array.from({ length: QUEUE_CAP - 1 }, (_, i) => ({
            subjectKind: "bark" as const,
            subjectId: 100_000 + i,
            cameraId: "fake-1",
            startMs: now - 1000,
            endMs: now - 500,
            state: "queued" as const,
            enqueuedMs: now,
          })),
        )
        .run();
      dogTrack(T0 - 3 * 60 * 60_000);
      dogTrack(T0 - 2 * 60 * 60_000);
      expect(vlm.backfill({ from: 0, to: T0, limit: 10 })).toEqual({
        queued: 1,
        noFootage: 0,
        remaining: 1,
        queuedTotal: QUEUE_CAP,
      });
      expect(
        db
          .select()
          .from(vlmJobs)
          .all()
          .filter((j) => j.reason === "backlog"),
      ).toHaveLength(0);
      await vlm.kick();
      vlm.patchSettings({ enabled: false });
      expect(() => vlm.backfill({ from: 0, to: T0, limit: 10 })).toThrow(/off/);
    });

    it("leaves a job queued with its attempts while the server is busy", async () => {
      fake.mode = "busy";
      const id = dogTrack();
      vlm.enqueue("track", id);
      await vlm.kick();
      expect(job(id)).toMatchObject({ state: "queued", attempts: 0 });
      expect(vlm.vlmStatus().reason).toBe("deferred: the VLM server is busy");
      fake.mode = "ok";
      await vlm.kick();
      expect(job(id)?.state).toBe("done");
    });

    it("retries a bad answer once, then fails the job", async () => {
      fake.mode = "bad_json";
      const id = dogTrack();
      vlm.enqueue("track", id);
      await vlm.kick();
      expect(job(id)).toMatchObject({ state: "queued", attempts: 1, reason: "bad_answer" });
      await vlm.kick();
      expect(job(id)?.attempts).toBe(1); // not before RETRY_DELAY_MS
      now += RETRY_DELAY_MS;
      await vlm.kick();
      expect(job(id)).toMatchObject({ state: "failed", attempts: 2, reason: "bad_answer" });
      expect(services.db.db.select().from(captions).all()).toHaveLength(0);
      expect(vlm.vlmStatus().failed24h).toBe(1);
    });

    it("regenerate replaces the caption; delete removes it; old ones are pruned", async () => {
      const updates: unknown[] = [];
      services.events.on("caption.updated", (e) => updates.push(e));
      const id = dogTrack();
      vlm.enqueue("track", id);
      await vlm.kick();
      const updated = {
        type: "caption.updated",
        subjectKind: "track",
        subjectId: id,
        cameraId: "fake-1",
      };
      expect(updates).toEqual([updated]);
      fake.answer = { ...DEFAULT_ANSWER, caption: "The dog lies down in the shade." };
      expect(vlm.regenerate("track", id)).toMatchObject({ state: "queued", attempts: 0 });
      await vlm.kick();
      const rows = services.db.db.select().from(captions).all();
      expect(rows.map((r) => r.text)).toEqual(["The dog lies down in the shade."]);
      expect(updates).toEqual([updated, updated]);
      expect(() => vlm.regenerate("track", 999)).toThrow(/unknown track/);
      const open = insertTrack(services.db.db, { startMs: T0, endMs: null }).id;
      expect(() => vlm.regenerate("track", open)).toThrow(/still open/);
      expect(vlm.deleteCaption(rows[0]?.id ?? 0)).toBe(true);
      expect(vlm.deleteCaption(rows[0]?.id ?? 0)).toBe(false);
      // Written twice and deleted once; never the caption text.
      expect(updates).toEqual([updated, updated, updated]);
      vlm.enqueue("track", dogTrack(T0 + 100_000));
      await vlm.kick();
      now += 400 * 24 * 60 * 60_000;
      vlm.prune();
      expect(services.db.db.select().from(captions).all()).toHaveLength(0);
      expect(services.db.db.select().from(vlmJobs).all()).toHaveLength(0);
    });

    it("puts jobs a crash left running back in the queue", async () => {
      await vlm.stop();
      const id = dogTrack();
      services.db.db
        .insert(vlmJobs)
        .values({
          subjectKind: "track",
          subjectId: id,
          cameraId: "fake-1",
          startMs: T0,
          endMs: T0 + 20_000,
          state: "running",
          attempts: 1,
          enqueuedMs: T0,
          startedMs: T0,
        })
        .run();
      await vlm.start();
      await vi.waitFor(() => expect(job(id)?.state).toBe("done"));
    });
  });

  it("goes failed after 3 starts that never got ready, notifies once, keeps jobs queued", async () => {
    setup();
    fake.mode = "crash";
    await vlm.start();
    const id = dogTrack();
    vlm.enqueue("track", id);
    await vlm.kick();
    await vi.waitFor(() => expect(vlm.serverPhase()).toBe("failed"));
    expect(fake.calls).toHaveLength(3);
    expect(vlm.vlmStatus().state).toBe("failed");
    expect(job(id)?.state).toBe("queued");
    await vlm.kick();
    expect(fake.calls).toHaveLength(3);
    const sent = services.db.db
      .select()
      .from(notifications)
      .where(eq(notifications.kind, "vlm_failed"))
      .all();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).not.toMatch(/\//); // no paths
    // A settings change gives it another chance.
    fake.mode = "ok";
    vlm.patchSettings({ maxJobsPerHour: 10 });
    await vlm.kick();
    expect(job(id)?.state).toBe("done");
  });

  it("times out a server that never finishes loading", async () => {
    setup({ vlm: { startupTimeoutMs: 50 } });
    fake.mode = "never_ready";
    await vlm.start();
    vlm.enqueue("track", dogTrack());
    await vlm.kick();
    expect(vlm.vlmStatus().state).not.toBe("ready");
    expect(services.db.db.select().from(vlmJobs).get()?.state).toBe("queued");
  });

  it("is no_model while the files or their hashes are missing, and never starts the server", async () => {
    setup({ yaml: "" });
    await vlm.start();
    vlm.enqueue("track", dogTrack());
    await vlm.tick();
    expect(vlm.vlmStatus()).toMatchObject({
      state: "no_model",
      reason: "VLM model file missing (vlm.model)",
      // The hashes default to the pinned Qwen3-VL-2B files.
      model: { name: "qwen3-vl-2b-instruct-q4_k_m", sha256: QWEN3_VL_2B_Q4_K_M_SHA256 },
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("is no_model while a hash is set to null", async () => {
    setup({
      yaml: (d) => `vlm:
  model: ${d}/models/vlm/m.gguf
  mmproj: ${d}/models/vlm/p.gguf
  model_sha256: null
`,
    });
    await vlm.start();
    await vlm.tick();
    expect(vlm.vlmStatus()).toMatchObject({
      state: "no_model",
      reason: "vlm.model_sha256 and vlm.mmproj_sha256 are not set",
      model: null,
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses model files whose sha256 does not match", async () => {
    setup();
    writeFileSync(join(dir, "models", "vlm", "m.gguf"), "other bytes");
    await vlm.start();
    vlm.enqueue("track", dogTrack());
    await vlm.tick();
    expect(vlm.vlmStatus()).toMatchObject({
      state: "no_model",
      reason: "VLM model sha256 mismatch (vlm.model)",
    });
    expect(fake.calls).toHaveLength(0);
  });
});

describe("captions and VLM routes", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;
  const AUTH = { cookie: "dd_session=good" };
  const WRITE = { ...AUTH, "x-doggodash": "1", "content-type": "application/json" };

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir("dd-vlm-routes-"));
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

  const audits = (action: string) =>
    services.db.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, action))
      .all()
      .map((r) => JSON.parse(r.detail ?? "{}"));

  it("serves a subject's caption and job, validates the subject", async () => {
    const id = insertTrack(services.db.db, { startMs: T0, endMs: T0 + 20_000 }).id;
    services.db.db
      .insert(captions)
      .values({
        subjectKind: "track",
        subjectId: id,
        cameraId: "fake-1",
        startMs: T0,
        endMs: T0 + 20_000,
        text: "The dog digs.",
        behaviours: JSON.stringify(DEFAULT_ANSWER.behaviours),
        dogsVisible: 1,
        model: "m",
        modelSha256: sha("x"),
        promptVersion: 1,
        latencyMs: 900,
        createdMs: T0 + 30_000,
      })
      .run();
    const res = await app.inject({ url: `/api/captions?subject=track:${id}`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      caption: { text: "The dog digs.", subjectId: id },
      job: null,
    });
    const none = await app.inject({ url: "/api/captions?subject=bark:5", headers: AUTH });
    expect(none.json()).toEqual({ caption: null, job: null });
    const bad = await app.inject({ url: "/api/captions?subject=zone:1", headers: AUTH });
    expect(bad.statusCode).toBe(400);
    const anon = await app.inject({ url: `/api/captions?subject=track:${id}` });
    expect(anon.statusCode).toBe(401);
  });

  it("serves no caption for a track or bark episode in held-out time", async () => {
    const db = services.db.db;
    const caption = (subjectKind: "track" | "bark", subjectId: number, startMs: number) =>
      db
        .insert(captions)
        .values({
          subjectKind,
          subjectId,
          cameraId: "fake-1",
          startMs,
          endMs: startMs + 20_000,
          text: "The dog digs.",
          behaviours: JSON.stringify(DEFAULT_ANSWER.behaviours),
          dogsVisible: 1,
          model: "m",
          modelSha256: sha("x"),
          promptVersion: 1,
          latencyMs: 900,
          createdMs: startMs + 30_000,
        })
        .run();
    const held = insertTrack(db, { startMs: T0, endMs: T0 + 20_000 }).id;
    const seen = insertTrack(db, { startMs: T0 + 60_000, endMs: T0 + 80_000 }).id;
    caption("track", held, T0);
    caption("track", seen, T0 + 60_000);
    // Every camera's held-out identity span over the first track only.
    insertSpan(db, T0 + 10_000, T0 + 30_000, { heldOut: true });
    const heldBark = insertEpisode(db, { startMs: T0 + 3_600_000, endMs: T0 + 3_620_000 });
    const seenBark = insertEpisode(db, { startMs: T0 + 7_200_000, endMs: T0 + 7_220_000 });
    caption("bark", heldBark, T0 + 3_600_000);
    caption("bark", seenBark, T0 + 7_200_000);
    db.insert(audioLabelSpans)
      .values({
        cameraId: "fake-1",
        startMs: T0 + 3_590_000,
        endMs: T0 + 3_605_000,
        complete: true,
        heldOut: true,
        createdMs: T0,
        updatedMs: T0,
      })
      .run();
    const get = async (subject: string) => {
      const res = await app.inject({ url: `/api/captions?subject=${subject}`, headers: AUTH });
      expect(res.statusCode).toBe(200);
      return captionResultSchema.parse(res.json());
    };
    expect((await get(`track:${held}`)).caption).toBeNull();
    expect((await get(`track:${seen}`)).caption?.text).toBe("The dog digs.");
    expect((await get(`bark:${heldBark}`)).caption).toBeNull();
    expect((await get(`bark:${seenBark}`)).caption?.text).toBe("The dog digs.");

    // The lists embed the same captions (held-out ones null) in one query, so the home feed
    // never asks per row; with the VLM off they skip the lookup and every caption is null.
    const page = { limit: 30, after: null } as const;
    const tracksOn = listTracks(db, page, { captions: true }).tracks;
    const byTrack = new Map(tracksOn.map((t) => [t.id, t.caption]));
    expect(byTrack.get(held)).toBeNull();
    expect(byTrack.get(seen)).toMatchObject({ text: "The dog digs.", model: "m" });
    const episodesOn = listEpisodes(db, page, { captions: true }).items;
    const byEpisode = new Map(episodesOn.map((e) => [e.id, e.caption]));
    expect(byEpisode.get(heldBark)).toBeNull();
    expect(byEpisode.get(seenBark)).toMatchObject({ text: "The dog digs.", model: "m" });
    // Barks are never hidden: both episodes and both tracks are listed.
    expect(episodesOn).toHaveLength(2);
    expect(tracksOn).toHaveLength(2);
    const off = [
      ...listTracks(db, page, { captions: false }).tracks,
      ...listEpisodes(db, page, { captions: false }).items,
    ];
    expect(off).toHaveLength(4);
    for (const item of off) expect(item.caption).toBeNull();

    // Through the routes: existing captions stay visible whatever the VLM state (off only stops
    // generating), held-out ones are null (present, not absent), with the provider.
    const viaRoutes = async () => {
      const tracksRes = await app.inject({ url: "/api/analytics/tracks", headers: AUTH });
      expect(tracksRes.statusCode).toBe(200);
      const episodesRes = await app.inject({ url: "/api/audio/episodes", headers: AUTH });
      expect(episodesRes.statusCode).toBe(200);
      const t = new Map(
        tracksRes.json().tracks.map((x: { id: number; caption: unknown }) => [x.id, x.caption]),
      );
      const e = new Map(
        episodesRes.json().items.map((x: { id: number; caption: unknown }) => [x.id, x.caption]),
      );
      expect(t.get(seen)).toMatchObject({ text: "The dog digs.", provider: "local" });
      expect(t.get(held)).toBeNull();
      expect(e.get(seenBark)).toMatchObject({ text: "The dog digs.", provider: "local" });
      expect(e.get(heldBark)).toBeNull();
      expect(t.size + e.size).toBe(4);
    };
    expect(services.vlm.vlmSettings().enabled).toBe(false);
    await viaRoutes();
    services.settings.setRoot("vlm", {
      ...services.vlm.vlmSettings(),
      enabled: true,
      provider: "local",
    });
    await viaRoutes();
  });

  it("hides the caption of a bark attributed to a held-out dog track, never the bark", async () => {
    const db = services.db.db;
    // A held-out identity span (every camera) over the dog track; no audio held-out span.
    insertSpan(db, T0, T0 + 60 * 60_000, { heldOut: true });
    const dog = insertTrack(db, { startMs: T0 + 10 * 60_000, endMs: T0 + 30 * 60_000 }).id;
    const linked = insertEpisode(db, { startMs: T0 + 20 * 60_000, endMs: T0 + 20 * 60_000 + 4000 });
    db.update(barkEpisodes)
      .set({ trackId: dog, attribution: "visible" })
      .where(eq(barkEpisodes.id, linked))
      .run();
    // Same time, no attributed track: only audio held-out spans apply, so it stays visible.
    const unlinked = insertEpisode(db, {
      startMs: T0 + 25 * 60_000,
      endMs: T0 + 25 * 60_000 + 4000,
    });
    for (const [id, startMs, text] of [
      [linked, T0 + 20 * 60_000, "A brown dog with a white chest barks at the gate."],
      [unlinked, T0 + 25 * 60_000, "Something barks off screen."],
    ] as const) {
      db.insert(captions)
        .values({
          subjectKind: "bark",
          subjectId: id,
          cameraId: "fake-1",
          startMs,
          endMs: startMs + 4000,
          text,
          behaviours: JSON.stringify(DEFAULT_ANSWER.behaviours),
          dogsVisible: 1,
          model: "m",
          modelSha256: sha("x"),
          promptVersion: 1,
          latencyMs: 900,
          createdMs: startMs + 30_000,
        })
        .run();
    }
    // GET /api/captions
    const get = async (subject: string) =>
      captionResultSchema.parse(
        (await app.inject({ url: `/api/captions?subject=${subject}`, headers: AUTH })).json(),
      );
    expect((await get(`bark:${linked}`)).caption).toBeNull();
    expect((await get(`bark:${unlinked}`)).caption?.text).toBe("Something barks off screen.");
    // The bark list embed: both barks listed, only the unlinked one with its caption.
    const items = listEpisodes(db, { limit: 30, after: null }, { captions: true }).items;
    expect(new Map(items.map((e) => [e.id, e.caption?.text ?? null]))).toEqual(
      new Map([
        [linked, null],
        [unlinked, "Something barks off screen."],
      ]),
    );
    // Search.
    const search = await app.inject({ url: "/api/captions/search?q=barks", headers: AUTH });
    expect(search.json().items.map((i: { subjectId: number }) => i.subjectId)).toEqual([unlinked]);
    // The rule without a subject id (summaries read captions by camera and start).
    const heldOut = (startMs: number) =>
      db.get<{ hit: number }>(
        sql`SELECT ${captionHeldOutSql("bark", "fake-1", startMs, startMs + 4000)} AS hit`,
      )?.hit;
    expect(heldOut(T0 + 20 * 60_000)).toBe(1);
    expect(heldOut(T0 + 25 * 60_000)).toBe(0);
    // Once the span is released the caption shows again.
    db.update(identitySpans).set({ heldOut: false }).run();
    expect((await get(`bark:${linked}`)).caption?.text).toMatch(/^A brown dog/);
  });

  it("regenerates (202, audited) and deletes (204, audited)", async () => {
    const id = insertTrack(services.db.db, { startMs: T0, endMs: T0 + 20_000 }).id;
    const res = await app.inject({
      method: "POST",
      url: "/api/captions/regenerate",
      headers: WRITE,
      payload: JSON.stringify({ subjectKind: "track", subjectId: id }),
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ subjectKind: "track", subjectId: id, state: "queued" });
    expect(audits("caption.regenerate")).toEqual([
      { subjectKind: "track", subjectId: id, jobId: res.json().id },
    ]);
    const missing = await app.inject({
      method: "POST",
      url: "/api/captions/regenerate",
      headers: WRITE,
      payload: JSON.stringify({ subjectKind: "bark", subjectId: 77 }),
    });
    expect(missing.statusCode).toBe(404);
    const del = await app.inject({
      method: "DELETE",
      url: "/api/captions/1",
      headers: { ...AUTH, "x-doggodash": "1" },
    });
    expect(del.statusCode).toBe(404);
  });

  it("reads and patches the VLM settings (audited) and reports status", async () => {
    // A provider chosen up front (not audited: no route), so the route patch only turns it on.
    services.vlm.patchSettings({ provider: "local" });
    const status = await app.inject({ url: "/api/vlm/status", headers: AUTH });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      state: "off",
      queued: 0,
      model: { name: "qwen3-vl-2b-instruct-q4_k_m", sha256: QWEN3_VL_2B_Q4_K_M_SHA256 },
    });
    const settings = await app.inject({ url: "/api/vlm/settings", headers: AUTH });
    expect(settings.json()).toMatchObject({
      enabled: false,
      maxJobsPerHour: 20,
      idleStopMinutes: 10,
    });
    const patched = await app.inject({
      method: "PATCH",
      url: "/api/vlm/settings",
      headers: WRITE,
      payload: JSON.stringify({ enabled: true, maxJobsPerHour: 10 }),
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ enabled: true, maxJobsPerHour: 10 });
    expect(services.settings.get().vlm).toMatchObject({ enabled: true, maxJobsPerHour: 10 });
    expect(audits("vlm.update")).toEqual([
      { changes: { enabled: { from: false, to: true }, maxJobsPerHour: { from: 20, to: 10 } } },
    ]);
    const empty = await app.inject({
      method: "PATCH",
      url: "/api/vlm/settings",
      headers: WRITE,
      payload: "{}",
    });
    expect(empty.statusCode).toBe(400);
    // Enabled without the model files: no_model, with a reason that names no path.
    const after = (await app.inject({ url: "/api/vlm/status", headers: AUTH })).json();
    expect(after.state).toBe("no_model");
  });

  it("backfills past events on request (authenticated, validated, audited with counts)", async () => {
    const backfill = (payload: unknown, headers: Record<string, string> = WRITE) =>
      app.inject({
        method: "POST",
        url: "/api/vlm/backfill",
        headers,
        payload: JSON.stringify(payload),
      });
    const range = { from: T0 - 60 * 60_000, to: T0 };
    expect(
      (await backfill(range, { "x-doggodash": "1", "content-type": "application/json" }))
        .statusCode,
    ).toBe(401);
    expect((await backfill(range)).statusCode).toBe(409); // captions are off
    services.vlm.patchSettings({ enabled: true, provider: "local" });
    expect((await backfill({ from: T0, to: T0 })).statusCode).toBe(400);
    expect((await backfill({ ...range, limit: QUEUE_CAP + 1 })).statusCode).toBe(400);
    expect((await backfill({ ...range, extra: 1 })).statusCode).toBe(400);
    insertSegment(services.db.db, {
      path: recorderPath("fake-1", T0 - 30 * 60_000),
      startMs: T0 - 30 * 60_000,
      durationMs: 60_000,
    });
    const id = insertTrack(services.db.db, {
      startMs: T0 - 30 * 60_000 + 5000,
      endMs: T0 - 30 * 60_000 + 25_000,
    }).id;
    const res = await backfill(range);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ queued: 1, noFootage: 0, remaining: 0, queuedTotal: 1 });
    expect(services.vlm.captionResult("track", id).job?.state).toBe("queued");
    expect(audits("vlm.backfill")).toEqual([
      { ...range, limit: 50, queued: 1, noFootage: 0, remaining: 0, queuedTotal: 1 },
    ]);
  });
});

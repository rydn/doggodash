// The caption queue with providers (docs/summaries-design.md 8.1, 8.2, 8.4): Gemini through
// fake-gemini-server.ts only (an injected fetch that throws for any other host), the local server
// through fake-llama-server.ts. No silent fallback either way, held-out time never sent, whole
// frames only when allowed, the daily cap, provider switches, the key routes and the test route.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog, barkEpisodes, captions, notifications, vlmJobs } from "@doggodash/db";
import { vlmStatusSchema } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { HttpError } from "../../src/http/errors.js";
import { buildHttpServer } from "../../src/http/server.js";
import { createNotify } from "../../src/notify/index.js";
import type { ClipRunner } from "../../src/playback/clips.js";
import type { Core, Services } from "../../src/services.js";
import { createVlm, type VlmOptions, type VlmService } from "../../src/vlm/index.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { insertEpisode } from "../audio/fixtures.js";
import { tempDir, testServices } from "../helpers.js";
import { insertMovingSamples, insertSpan } from "../identity/fixture.js";
import { insertSegment, recorderPath } from "../playback/helpers.js";
import {
  capturingLogger,
  FakeGeminiServer,
  GEMINI_ANSWER,
  TEST_GEMINI_KEY,
} from "./fake-gemini-server.js";
import { FakeLlamaServer } from "./fake-llama-server.js";

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const MODEL_BYTES = "synthetic model bytes";
const MMPROJ_BYTES = "synthetic projector bytes";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const AUTH = { cookie: "dd_session=good" };
const WRITE = { ...AUTH, "x-doggodash": "1", "content-type": "application/json" };

describe("caption providers in the queue", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let vlm: VlmService;
  let gemini: FakeGeminiServer;
  let llama: FakeLlamaServer;
  let now: number;
  let ffmpegCalls: string[][];
  let logLines: string[];
  let app: FastifyInstance | null = null;

  const run: ClipRunner = async (_ffmpeg, args) => {
    ffmpegCalls.push([...args]);
    writeFileSync(args.at(-1) as string, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  };

  async function setup(
    options: { yaml?: string; vlm?: Partial<VlmOptions>; key?: boolean; http?: boolean } = {},
  ): Promise<void> {
    ({ dir, cleanup } = tempDir("dd-vlm-prov-"));
    mkdirSync(join(dir, "bin"), { recursive: true });
    mkdirSync(join(dir, "models", "vlm"), { recursive: true });
    writeFileSync(join(dir, "bin", "llama-server"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(dir, "bin", "llama-server"), 0o755);
    writeFileSync(join(dir, "models", "vlm", "m.gguf"), MODEL_BYTES);
    writeFileSync(join(dir, "models", "vlm", "p.gguf"), MMPROJ_BYTES);
    const yaml =
      options.yaml ??
      `vlm:
  model: ${dir}/models/vlm/m.gguf
  mmproj: ${dir}/models/vlm/p.gguf
  model_sha256: "${sha(MODEL_BYTES)}"
  mmproj_sha256: "${sha(MMPROJ_BYTES)}"
`;
    gemini = await new FakeGeminiServer().start();
    llama = new FakeLlamaServer();
    now = T0 + 60_000;
    ffmpegCalls = [];
    const captured = capturingLogger();
    logLines = captured.lines;
    services = testServices(dir, {
      extraServerYaml: yaml,
      areas: (core: Core) => {
        const clocked = { ...core, log: captured.log, clock: { now: () => now } };
        const notify = createNotify(core);
        return {
          notify,
          ...(options.http
            ? {
                auth: {
                  ...createAuth(core),
                  async authenticate(request: { headers: { cookie?: string | undefined } }) {
                    return request.headers.cookie?.includes("dd_session=good")
                      ? { id: 1, username: "admin" }
                      : null;
                  },
                },
              }
            : {}),
          vlm: createVlm(
            { ...clocked, notify },
            {
              spawn: llama.spawn,
              run,
              loadAvg: () => 0,
              cores: 4,
              healthPollMs: 5,
              startupTimeoutMs: 2000,
              backoff: { initialMs: 5, maxMs: 20, jitter: 0 },
              rssOf: async () => null,
              geminiFetch: gemini.fetch,
              geminiSleep: async () => {},
              localSupported: false,
              ...options.vlm,
            },
          ),
        };
      },
    });
    reconcileCameras(services.db.db, services.cameras, T0);
    vlm = services.vlm;
    if (options.key !== false) vlm.setGeminiKey(TEST_GEMINI_KEY);
    if (options.http) app = await buildHttpServer(services, { webRoot: null });
  }

  afterEach(async () => {
    await app?.close();
    app = null;
    await vlm.stop();
    await gemini.stop();
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  function useGemini(extra: Parameters<VlmService["patchSettings"]>[0] = {}) {
    vlm.patchSettings({ enabled: true, provider: "gemini", geminiAcknowledge: true, ...extra });
  }

  function dogTrack(startMs = T0, seconds = 20): number {
    insertSegment(services.db.db, {
      path: recorderPath("fake-1", startMs - 10_000),
      startMs: startMs - 10_000,
      durationMs: 60_000,
    });
    return insertTrack(services.db.db, { startMs, endMs: startMs + seconds * 1000 }).id;
  }

  const job = (kind: "track" | "bark", id: number) =>
    services.db.db
      .select()
      .from(vlmJobs)
      .all()
      .find((j) => j.subjectKind === kind && j.subjectId === id);

  const vlmFailed = () =>
    services.db.db.select().from(notifications).where(eq(notifications.kind, "vlm_failed")).all();

  it("refuses gemini until the privacy notice is acknowledged, then stamps it", async () => {
    await setup();
    expect(() => vlm.patchSettings({ provider: "gemini" })).toThrow(HttpError);
    try {
      vlm.patchSettings({ provider: "gemini" });
    } catch (err) {
      expect(err).toMatchObject({ statusCode: 409, code: "gemini_not_acknowledged" });
    }
    expect(vlm.vlmSettings().provider).toBe("off");
    const next = vlm.patchSettings({ provider: "gemini", geminiAcknowledge: true });
    expect(next.gemini.acknowledgedMs).toBe(now);
    // Later patches keep the stamp; switching away and back needs no new notice.
    vlm.patchSettings({ provider: "off" });
    expect(vlm.patchSettings({ provider: "gemini" }).gemini.acknowledgedMs).toBe(now);
  });

  it("captions a dog track with Gemini: provider stored, cropped frames, local never started", async () => {
    await setup();
    await vlm.start();
    useGemini();
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    await vlm.kick();
    expect(job("track", id)).toMatchObject({ state: "done", provider: "gemini", attempts: 1 });
    const caption = services.db.db.select().from(captions).get();
    expect(caption).toMatchObject({
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      modelSha256: null,
      text: GEMINI_ANSWER.caption,
    });
    expect(gemini.requests).toHaveLength(1);
    expect(llama.calls).toHaveLength(0);
    expect(ffmpegCalls[0]?.[ffmpegCalls[0].indexOf("-vf") + 1]).toMatch(/^crop=/);
    const status = vlmStatusSchema.parse(vlm.vlmStatus());
    expect(status).toMatchObject({
      state: "ready",
      provider: "gemini",
      localSupported: false,
      model: { name: "gemini-3.5-flash-lite", sha256: null },
      gemini: {
        allowed: true,
        keySet: true,
        calls24h: 1,
        cap: 200,
        inputTokens24h: 1800,
        outputTokens24h: 100,
        backoffUntilMs: null,
      },
    });
    expect(vlm.status()).toMatchObject({ state: "running", detail: "Google Gemini" });
    expect(logLines.join("\n")).not.toContain(TEST_GEMINI_KEY);
  });

  it("never sends held-out time: skipped before any frame is read", async () => {
    await setup();
    await vlm.start();
    useGemini();
    const id = dogTrack();
    insertSpan(services.db.db, T0 - 1000, T0 + 5000, { heldOut: true });
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    await vlm.kick();
    expect(job("track", id)).toMatchObject({ state: "skipped", reason: "held_out" });
    expect(ffmpegCalls).toHaveLength(0);
    expect(gemini.requests).toHaveLength(0);
  });

  it("re-checks held-out time right before the call", async () => {
    await setup({
      vlm: {
        run: async (ffmpeg, args, opts) => {
          // The span is marked held-out while the frames are read.
          if (ffmpegCalls.length === 0)
            insertSpan(services.db.db, T0, T0 + 5000, { heldOut: true });
          await run(ffmpeg, args, opts);
        },
      },
    });
    await vlm.start();
    useGemini();
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    await vlm.kick();
    expect(job("track", id)).toMatchObject({ state: "skipped", reason: "held_out" });
    expect(gemini.requests).toHaveLength(0);
  });

  it("skips a bark without a dog box unless whole frames are allowed", async () => {
    await setup();
    await vlm.start();
    useGemini();
    insertSegment(services.db.db, {
      path: recorderPath("fake-1", T0 - 10_000),
      startMs: T0 - 10_000,
      durationMs: 60_000,
    });
    const first = insertEpisode(services.db.db, { startMs: T0, endMs: T0 + 4000 });
    services.events.emit({ type: "bark.ended", cameraId: "fake-1", episodeId: first });
    await vlm.kick();
    expect(job("bark", first)).toMatchObject({ state: "skipped", reason: "no_crop" });
    expect(ffmpegCalls).toHaveLength(0);
    expect(gemini.requests).toHaveLength(0);
    vlm.patchSettings({ gemini: { sendWholeFrames: true } });
    const second = insertEpisode(services.db.db, { startMs: T0 + 10_000, endMs: T0 + 14_000 });
    services.events.emit({ type: "bark.ended", cameraId: "fake-1", episodeId: second });
    await vlm.kick();
    expect(job("bark", second)).toMatchObject({ state: "done", provider: "gemini" });
    expect(gemini.requests).toHaveLength(1);
  });

  it("no fallback: a failing Gemini leaves jobs queued and never starts the local server", async () => {
    await setup();
    await vlm.start();
    useGemini();
    for (let i = 0; i < 3; i++) gemini.script.push({ kind: "status", status: 503 });
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    await vlm.kick();
    expect(job("track", id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(vlm.vlmStatus().state).toBe("backoff");
    expect(vlm.vlmStatus().gemini.backoffUntilMs).not.toBeNull();
    expect(llama.calls).toHaveLength(0);
    expect(services.db.db.select().from(captions).all()).toHaveLength(0);
  });

  it("no fallback: a missing local model never calls Gemini", async () => {
    await setup({ yaml: "vlm:\n  model: /nonexistent/m.gguf\n" });
    await vlm.start();
    vlm.patchSettings({ enabled: true, provider: "local" });
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    await vlm.kick();
    expect(vlm.vlmStatus().state).toBe("no_model");
    expect(job("track", id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(gemini.fetches).toHaveLength(0);
  });

  it("a refused key pauses captions with one notification until a test passes", async () => {
    await setup();
    await vlm.start();
    useGemini();
    gemini.script.push({ kind: "status", status: 403 });
    const a = dogTrack();
    const b = dogTrack(T0 + 120_000);
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: a });
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: b });
    await vlm.kick();
    await vlm.tick();
    expect(vlm.vlmStatus().state).toBe("auth_failed");
    expect(gemini.requests).toHaveLength(1);
    expect(job("track", a)).toMatchObject({ state: "queued", attempts: 0 });
    const sent = vlmFailed();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).not.toContain(TEST_GEMINI_KEY);
    expect(vlm.status()).toMatchObject({ state: "error" });
    expect(vlm.status().detail).toMatch(/^Google Gemini: /);
    expect(await vlm.test()).toMatchObject({ ok: true, provider: "gemini" });
    await vlm.kick();
    expect(job("track", a)?.state).toBe("done");
    expect(job("track", b)?.state).toBe("done");
  });

  it("waits at the daily cap", async () => {
    await setup();
    await vlm.start();
    useGemini({ gemini: { maxCallsPerDay: 1 } });
    const a = dogTrack();
    const b = dogTrack(T0 + 120_000);
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: a });
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: b });
    await vlm.kick();
    expect(job("track", a)?.state).toBe("done");
    expect(job("track", b)).toMatchObject({ state: "queued", attempts: 0 });
    expect(vlm.vlmStatus()).toMatchObject({ state: "daily_cap", gemini: { calls24h: 1, cap: 1 } });
    expect(gemini.requests).toHaveLength(1);
  });

  it("the hourly limit applies to Gemini too", async () => {
    await setup();
    await vlm.start();
    useGemini({ maxJobsPerHour: 1 });
    const a = dogTrack();
    const b = dogTrack(T0 + 120_000);
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: a });
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: b });
    await vlm.kick();
    expect(gemini.requests).toHaveLength(1);
    expect(vlm.vlmStatus().reason).toBe("deferred: hourly limit reached");
  });

  it("cloud_disabled on a host that forbids Gemini, no_key without a key", async () => {
    await setup({ yaml: "vlm:\n  gemini:\n    allow: false\n" });
    await vlm.start();
    useGemini();
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    await vlm.kick();
    expect(vlm.vlmStatus()).toMatchObject({ state: "cloud_disabled", gemini: { allowed: false } });
    expect(job("track", id)?.state).toBe("queued");
    expect(await vlm.test("gemini")).toMatchObject({ ok: false, reason: "cloud_disabled" });
    expect(gemini.fetches).toHaveLength(0);
  });

  it("no_key until the key is stored; a 0644 key file is refused", async () => {
    await setup({ key: false });
    await vlm.start();
    useGemini();
    expect(vlm.vlmStatus()).toMatchObject({ state: "no_key", gemini: { keySet: false } });
    const file = services.config.vlm.gemini.api_key_file;
    vlm.setGeminiKey(TEST_GEMINI_KEY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(vlm.vlmStatus().gemini.keySet).toBe(true);
    chmodSync(file, 0o644);
    expect(vlm.vlmStatus()).toMatchObject({
      state: "no_key",
      reason: "the Gemini key file must be mode 0600",
    });
    expect(vlm.deleteGeminiKey()).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(vlm.deleteGeminiKey()).toBe(false);
  });

  it("switching provider aborts the job in flight; it goes back to the queue as it was", async () => {
    await setup();
    await vlm.start();
    useGemini();
    gemini.script.push({ kind: "slow", delayMs: 2000 });
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    const pending = vlm.kick();
    await new Promise((r) => setTimeout(r, 100));
    expect(job("track", id)?.state).toBe("running");
    vlm.patchSettings({ provider: "off" });
    await pending;
    expect(job("track", id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(services.db.db.select().from(captions).all()).toHaveLength(0);
    expect(llama.calls).toHaveLength(0);
  });

  it("turning captions off while the frames are read aborts the job: nothing is sent", async () => {
    await setup({
      vlm: {
        // ffmpeg takes a while (and honours the abort, like spawnFfmpeg).
        run: (ffmpeg, args, signal) =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => run(ffmpeg, args, signal).then(resolve, reject), 300);
            signal.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(new Error("aborted"));
            });
          }),
      },
    });
    await vlm.start();
    useGemini();
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    const pending = vlm.kick();
    await new Promise((r) => setTimeout(r, 50));
    expect(job("track", id)?.state).toBe("running");
    // The picker's Off: enabled false, provider unchanged.
    vlm.patchSettings({ enabled: false });
    await pending;
    expect(vlm.vlmSettings().provider).toBe("gemini");
    expect(job("track", id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(gemini.fetches).toHaveLength(0);
    expect(services.db.db.select().from(captions).all()).toHaveLength(0);
  });

  it("turning captions off during a retry wait sends no further attempt", async () => {
    await setup({
      vlm: {
        // A 300 ms wait that the abort cuts short.
        geminiSleep: (_ms, signal) =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 300);
            signal.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(signal.reason);
            });
          }),
      },
    });
    await vlm.start();
    useGemini();
    gemini.script.push({ kind: "status", status: 503 });
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    const pending = vlm.kick();
    for (let i = 0; i < 100 && gemini.fetches.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(gemini.fetches).toHaveLength(1);
    vlm.patchSettings({ enabled: false });
    await pending;
    expect(gemini.fetches).toHaveLength(1);
    expect(job("track", id)).toMatchObject({ state: "queued", attempts: 0 });
  });

  it("re-checks that captions are on right before the call", async () => {
    await setup({
      vlm: {
        run: async (ffmpeg, args, opts) => {
          // Captions turned off by a write no listener hears (the settings row itself).
          if (ffmpegCalls.length === 0) {
            const vlmRow = { ...vlm.vlmSettings(), enabled: false };
            services.db.sqlite
              .prepare("UPDATE settings SET value = ? WHERE key = 'vlm'")
              .run(JSON.stringify(vlmRow));
          }
          await run(ffmpeg, args, opts);
        },
      },
    });
    await vlm.start();
    useGemini();
    const id = dogTrack();
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    await vlm.kick();
    expect(vlm.vlmSettings().enabled).toBe(false);
    expect(ffmpegCalls.length).toBeGreaterThan(0);
    expect(gemini.fetches).toHaveLength(0);
    expect(job("track", id)).toMatchObject({ state: "queued", attempts: 0 });
  });

  it("crops each Gemini frame to the dog's box at that time, not the union", async () => {
    await setup();
    await vlm.start();
    useGemini();
    // The dog runs across the whole width in 20 s (x 0.0 .. 0.85).
    const id = dogTrack();
    insertMovingSamples(services.db.db, id, T0, 20, { x0: 0, step: 0.045, y: 0.4 });
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: id });
    await vlm.kick();
    expect(job("track", id)).toMatchObject({ state: "done", provider: "gemini" });
    expect(gemini.requests).toHaveLength(1);
    const crops = ffmpegCalls.map((args) => {
      const vf = args[args.indexOf("-vf") + 1] ?? "";
      const m =
        /crop=w=trunc\(iw\*([\d.]+)\/2\)\*2:h=trunc\(ih\*([\d.]+)\/2\)\*2:x=trunc\(iw\*([\d.]+)\)/.exec(
          vf,
        );
      return m ? { w: Number(m[1]), h: Number(m[2]), x: Number(m[3]) } : null;
    });
    expect(crops.length).toBeGreaterThanOrEqual(4);
    for (const c of crops) {
      expect(c).not.toBeNull();
      expect(c?.w).toBeLessThanOrEqual(0.2);
      expect(c?.h).toBeLessThanOrEqual(0.2);
    }
    // Following the dog left to right.
    const xs = crops.map((c) => c?.x ?? 0);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect((xs.at(-1) ?? 0) - (xs[0] ?? 0)).toBeGreaterThan(0.4);
  });

  it("skips (no_crop) when a crop would cover most of the frame, unless whole frames are allowed", async () => {
    await setup();
    await vlm.start();
    useGemini();
    insertSegment(services.db.db, {
      path: recorderPath("fake-1", T0 - 10_000),
      startMs: T0 - 10_000,
      durationMs: 60_000,
    });
    // A dog right in front of the camera: its box grown by 30 % is nearly the whole frame.
    const big = insertTrack(services.db.db, {
      startMs: T0,
      endMs: T0 + 20_000,
      best: { x: 0.1, y: 0.1, w: 0.75, h: 0.75 },
    }).id;
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: big });
    await vlm.kick();
    expect(job("track", big)).toMatchObject({ state: "skipped", reason: "no_crop" });
    expect(ffmpegCalls).toHaveLength(0);
    expect(gemini.fetches).toHaveLength(0);
    vlm.patchSettings({ gemini: { sendWholeFrames: true } });
    const other = insertTrack(services.db.db, {
      startMs: T0 + 25_000,
      endMs: T0 + 45_000,
      best: { x: 0.1, y: 0.1, w: 0.75, h: 0.75 },
    }).id;
    services.events.emit({ type: "track.ended", cameraId: "fake-1", trackId: other });
    await vlm.kick();
    expect(job("track", other)).toMatchObject({ state: "done", provider: "gemini" });
    expect(gemini.requests).toHaveLength(1);
  });

  it("never sends a bark attributed to a dog track in held-out identity time", async () => {
    await setup();
    await vlm.start();
    useGemini();
    const dog = dogTrack();
    // Identity held-out over the track; no audio held-out span at all.
    insertSpan(services.db.db, T0 - 60_000, T0 + 60 * 60_000, { heldOut: true });
    const bark = insertEpisode(services.db.db, { startMs: T0 + 5000, endMs: T0 + 9000 });
    services.db.db
      .update(barkEpisodes)
      .set({ trackId: dog, attribution: "visible" })
      .where(eq(barkEpisodes.id, bark))
      .run();
    services.events.emit({ type: "bark.ended", cameraId: "fake-1", episodeId: bark });
    await vlm.kick();
    expect(job("bark", bark)).toMatchObject({ state: "skipped", reason: "held_out" });
    expect(ffmpegCalls).toHaveLength(0);
    expect(gemini.fetches).toHaveLength(0);
  });

  it("digest prose goes through the active provider, text only", async () => {
    await setup();
    await vlm.start();
    await expect(vlm.prose("x", new AbortController().signal)).rejects.toThrow(/off/);
    useGemini();
    gemini.script.push({ kind: "prose", prose: "[DOG1] spent the morning in the garden." });
    const answer = await vlm.prose(
      "Rewrite as prose: [DOG1] garden 2 h.",
      AbortSignal.timeout(5000),
    );
    expect(answer).toMatchObject({
      provider: "gemini",
      text: "[DOG1] spent the morning in the garden.",
      model: "gemini-3.5-flash-lite",
    });
    expect(gemini.requests[0]?.body.contents?.[0]?.parts).toEqual([
      { text: "Rewrite as prose: [DOG1] garden 2 h." },
    ]);
    expect(vlm.vlmStatus().gemini.calls24h).toBe(1);
  });

  describe("routes", () => {
    const audits = (action: string) =>
      services.db.db.select().from(auditLog).where(eq(auditLog.action, action)).all();

    it("PUT /api/vlm/gemini-key is write-only: 0600 file, 204 without a body, audited without the key", async () => {
      await setup({ key: false, http: true });
      const api = app as FastifyInstance;
      const put = (headers: Record<string, string>, key = TEST_GEMINI_KEY) =>
        api.inject({
          method: "PUT",
          url: "/api/vlm/gemini-key",
          headers,
          payload: JSON.stringify({ key }),
        });
      expect(
        (await put({ "x-doggodash": "1", "content-type": "application/json" })).statusCode,
      ).toBe(401);
      expect((await put({ ...AUTH, "content-type": "application/json" })).statusCode).toBe(403);
      const bad = await put(WRITE, "has a space");
      expect(bad.statusCode).toBe(400);
      expect(bad.body).not.toContain("has a space");
      const res = await put(WRITE);
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe("");
      const file = services.config.vlm.gemini.api_key_file;
      expect(file).toBe(join(dir, "secrets", "gemini-api-key"));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, "utf8")).toBe(`${TEST_GEMINI_KEY}\n`);
      const rows = audits("vlm.gemini_key");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.detail).toBeNull();
      const status = await api.inject({ url: "/api/vlm/status", headers: AUTH });
      expect(status.json().gemini.keySet).toBe(true);
      const settings = await api.inject({ url: "/api/vlm/settings", headers: AUTH });
      for (const body of [status.body, settings.body]) expect(body).not.toContain(TEST_GEMINI_KEY);
      // Nothing anywhere: audit rows, logs.
      const all = services.db.db.select().from(auditLog).all();
      expect(JSON.stringify(all)).not.toContain(TEST_GEMINI_KEY);
      expect(logLines.join("\n")).not.toContain(TEST_GEMINI_KEY);
      // DELETE: 204, file gone, audited.
      const del = await api.inject({
        method: "DELETE",
        url: "/api/vlm/gemini-key",
        headers: { ...AUTH, "x-doggodash": "1" },
      });
      expect(del.statusCode).toBe(204);
      expect(existsSync(file)).toBe(false);
      expect(audits("vlm.gemini_key_delete").map((r) => JSON.parse(r.detail ?? "{}"))).toEqual([
        { removed: true },
      ]);
      const delNoCsrf = await api.inject({
        method: "DELETE",
        url: "/api/vlm/gemini-key",
        headers: AUTH,
      });
      expect(delNoCsrf.statusCode).toBe(403);
    });

    it("PATCH answers 409 gemini_not_acknowledged; POST /api/vlm/test is audited and limited", async () => {
      await setup({ http: true });
      const api = app as FastifyInstance;
      const patch = await api.inject({
        method: "PATCH",
        url: "/api/vlm/settings",
        headers: WRITE,
        payload: JSON.stringify({ provider: "gemini" }),
      });
      expect(patch.statusCode).toBe(409);
      expect(patch.json().error.code).toBe("gemini_not_acknowledged");
      const ack = await api.inject({
        method: "PATCH",
        url: "/api/vlm/settings",
        headers: WRITE,
        payload: JSON.stringify({ provider: "gemini", geminiAcknowledge: true }),
      });
      expect(ack.statusCode).toBe(200);
      expect(ack.json().gemini.acknowledgedMs).toBe(now);
      const stamp = await api.inject({
        method: "PATCH",
        url: "/api/vlm/settings",
        headers: WRITE,
        payload: JSON.stringify({ gemini: { acknowledgedMs: 1 } }),
      });
      expect(stamp.statusCode).toBe(400);
      const test = () =>
        api.inject({ method: "POST", url: "/api/vlm/test", headers: WRITE, payload: "{}" });
      const first = await test();
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ ok: true, provider: "gemini", reason: "ok" });
      expect(JSON.parse(audits("vlm.test")[0]?.detail ?? "{}")).toEqual({
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        ok: true,
        reason: "ok",
        latencyMs: expect.any(Number),
      });
      for (let i = 1; i < 10; i++) expect((await test()).statusCode).toBe(200);
      expect((await test()).statusCode).toBe(429);
      expect(gemini.requests).toHaveLength(10);
      // Tests do not count against the daily cap.
      expect(vlm.vlmStatus().gemini.calls24h).toBe(0);
    });

    it("POST /api/vlm/test: parallel requests cannot pass the hourly limit", async () => {
      await setup({ http: true });
      const api = app as FastifyInstance;
      useGemini();
      for (let i = 0; i < 14; i++) gemini.script.push({ kind: "slow", delayMs: 100 });
      const results = await Promise.all(
        Array.from({ length: 14 }, () =>
          api.inject({ method: "POST", url: "/api/vlm/test", headers: WRITE, payload: "{}" }),
        ),
      );
      const codes = results.map((r) => r.statusCode).sort();
      expect(codes.filter((c) => c === 200)).toHaveLength(10);
      expect(codes.filter((c) => c === 429)).toHaveLength(4);
      expect(gemini.requests).toHaveLength(10);
      expect(audits("vlm.test")).toHaveLength(10);
    });

    it("POST /api/vlm/test refuses Gemini until the privacy notice is acknowledged", async () => {
      await setup({ http: true });
      const api = app as FastifyInstance;
      expect(vlm.vlmSettings().gemini.acknowledgedMs).toBeNull();
      const res = await api.inject({
        method: "POST",
        url: "/api/vlm/test",
        headers: WRITE,
        payload: JSON.stringify({ provider: "gemini" }),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("gemini_not_acknowledged");
      expect(gemini.fetches).toHaveLength(0);
      expect(audits("vlm.test")).toHaveLength(0);
      useGemini();
      const ok = await api.inject({
        method: "POST",
        url: "/api/vlm/test",
        headers: WRITE,
        payload: JSON.stringify({ provider: "gemini" }),
      });
      expect(ok.statusCode).toBe(200);
      expect(gemini.fetches).toHaveLength(1);
    });
  });
});

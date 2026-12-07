// Phase 5 (T15): statistics end to end with the REAL dd-daemon against the fake camera's
// two-dogs scene (tools/fake-camera/src/two-dogs.ts) and its synthetic bark audio
// (tools/fake-camera/src/audio-scenes.ts). Never the real cameras, never a real recording,
// nobody's dogs: dog A is the public-domain photo, dog B the same photo mirrored and recoloured.
// Runs with RUN_INT=1 (or full); skips, saying why, without go2rtc, ffmpeg, a built dd-daemon
// (target/release, target/debug or DD_DAEMON_BIN; run `cargo build --release -p dd-daemon`
// first), the RF-DETR model or the dog photo.
// - The fake embedder names the dogs once one cycle of crops is labelled from the scene truth
//   (A always in the left half, B in the right), as in identity.int.test.ts.
// - Rollups move live: the minute pass builds the closed minutes of the identified cycle into
//   rollup_minute rows of Dog A and Dog B that agree with their activity segments; the browser
//   hears stats.updated; a correction moves a track's minutes from A to B and back; the today
//   job puts the day into rollup_day (overview and days routes).
// - Long bark: the bark scene's bouts (6 + 3 marker bursts every 44 s) never pause longer than
//   23 s, so with a close quiet of 25 s the episode never closes and splits into a continuation
//   chain every 30 s (maxEpisodeMs). With longBarkMinS 30 the alert goes out once, to a fake
//   ntfy server on a loopback port.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { join } from "node:path";
import { barkEpisodes, notifications, rollupMinute, trackEmbeddings, tracks } from "@doggodash/db";
import {
  ensureDogPhoto,
  type FakeCamera,
  type FakePorts,
  startFakeCamera,
  TWO_DOGS,
} from "@doggodash/fake-camera";
import type {
  ActivitySegment,
  Crop,
  Gallery,
  ServerEvent,
  StatsDay,
  StatsOverview,
  StatsSeries,
  StatsStatus,
} from "@doggodash/shared";
import { and, asc, eq, gte, inArray, lt } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUDIO_EPISODE_DEFAULTS } from "../../src/analytics/daemon-config.js";
import { createAreas, type Services } from "../../src/services.js";
import { localDayOf } from "../../src/stats/time.js";
import { tempDir } from "../helpers.js";
import {
  ApiClient,
  executable,
  FFMPEG,
  FFPROBE,
  GO2RTC,
  REPO_ROOT,
  RUN_INT,
  readSetupToken,
  type Stack,
  startStack,
  waitFor,
  writeConfigs,
} from "./helpers.js";

// Own ports: not those of the other integration suites (stack, analytics, audio, identity and
// its DINOv2 suite), the fake camera's own test, test/real/fake-perf.ts or `pnpm dev`.
const FAKE_PORTS: FakePorts = {
  rtsp: 19854,
  go2rtcRtsp: 19855,
  go2rtcApi: 13284,
  control: 13285,
  onvifBase: 13320,
};
const SERVER_GO2RTC = { api: 43984, rtsp: 41254, webrtc: 41255 };
const ANALYTICS_PORT = 22696;
const NTFY_PORT = 22796;
const NTFY_TOPIC = "doggodash-int";
const RTSP_USER = "devuser";
const RTSP_PASS = "devpass-stats";
const CAMERA = "fake-1";
const MAX_SESSIONS = 2;
const CYCLE_MS = TWO_DOGS.cycleS * 1000;
const CYCLE_DONE_MS = 52_000;
const SEGMENT_SECONDS = 10;
const MINUTE_MS = 60_000;
/**
 * A minute is built this long after it ended. Production waits CLOSE_LAG_MS (120 s): open
 * coverage rows are extended only every COVERAGE_EXTEND_MS (60 s), so a minute must wait for the
 * next extension. Here coverage is extended every 5 s, so 30 s (the 10 s recording segments, the
 * 5 s extension and the 5 s minute pass, with margin) closes the same minutes 90 s sooner.
 */
const CLOSE_LAG_MS = 30_000;
const COVERAGE_EXTEND_MS = 5000;
const DOG_GROUP = ["dog", "cat"] as const;
const LONG_BARK_MIN_S = 30;
/** The audio gate opens after this long recording one stream (production: 30 s). */
const AUDIO_GATE_HOLD_MS = 3000;
/** Stats jobs much more often than in production (30 s, 10 min, 60 s start-up delay, 120 s lag). */
const STATS_TIMINGS = {
  minuteIntervalMs: 5000,
  todayIntervalMs: 15_000,
  alertIntervalMs: 5000,
  startupDelayMs: 2000,
  closeLagMs: CLOSE_LAG_MS,
};

const DAEMON_BIN =
  process.env["DD_DAEMON_BIN"] ??
  [
    join(REPO_ROOT, "target", "release", "dd-daemon"),
    join(REPO_ROOT, "target", "debug", "dd-daemon"),
  ].find(executable) ??
  join(REPO_ROOT, "target", "release", "dd-daemon");
const MODEL = process.env["DD_MODEL_PATH"] ?? join(REPO_ROOT, "models", "rfdetr-n.onnx");

async function preconditions(): Promise<{ missing: string[]; photo: string | null }> {
  const missing: string[] = [];
  if (!executable(GO2RTC)) missing.push(`go2rtc (${GO2RTC})`);
  if (!(existsSync(FFMPEG) || FFMPEG === "ffmpeg")) missing.push("ffmpeg");
  if (!executable(DAEMON_BIN))
    missing.push(`dd-daemon (cargo build --release -p dd-daemon, or DD_DAEMON_BIN)`);
  if (!existsSync(MODEL)) missing.push(`RF-DETR model (${MODEL}; models/MODELS.md)`);
  if (missing.length > 0) return { missing, photo: null };
  const photo = await ensureDogPhoto();
  if (!photo.path) return { missing: [`dog photo: ${photo.skip}`], photo: null };
  return { missing, photo: photo.path };
}

const pre = RUN_INT ? await preconditions() : { missing: ["RUN_INT"], photo: null };
if (pre.missing.length > 0 && RUN_INT) {
  console.warn(`stats integration test skipped, missing: ${pre.missing.join("; ")}`);
}

type Track = typeof tracks.$inferSelect;
type DogName = "A" | "B";

const truthOfX = (centreX: number): DogName => (centreX < 0.5 ? "A" : "B");
const truthOfCrop = (c: Crop): DogName => truthOfX(c.box.x + c.box.w / 2);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const cycleAtOrAfter = (ms: number) => Math.ceil(ms / CYCLE_MS) * CYCLE_MS;

function serverYaml(dir: string, sha256: string): string {
  const recordingsDir = join(dir, "recordings");
  mkdirSync(recordingsDir, { recursive: true });
  return `version: 1
data_dir: ${join(dir, "data")}
recordings:
  dir: ${recordingsDir}
  segment_seconds: ${SEGMENT_SECONDS}
  retention_days: 14
  min_free_gib: 0
  min_free_percent: 0
http: { host: 127.0.0.1, port: 18984, allowed_clients: [loopback] }
go2rtc:
  binary: ${GO2RTC}
  api_port: ${SERVER_GO2RTC.api}
  rtsp_port: ${SERVER_GO2RTC.rtsp}
  webrtc_listen: "127.0.0.1:${SERVER_GO2RTC.webrtc}"
ffmpeg: { ffmpeg: ${FFMPEG}, ffprobe: ${FFPROBE} }
analytics:
  enabled: true
  binary: ${DAEMON_BIN}
  port: ${ANALYTICS_PORT}
  model: ${MODEL}
  model_sha256: "${sha256}"
  execution_provider: cpu
  tile_fps: 0
  idle_fps: 5
  active_fps: 10
  embedder: fake
  audio_tagger: tone
  audio_marker_hz: 1000
notify:
  ntfy_url: http://127.0.0.1:${NTFY_PORT}
  ntfy_topic: ${NTFY_TOPIC}
stats:
  timezone: null
log_level: info
`;
}

function camerasYaml(): string {
  return `version: 1
cameras:
  - id: ${CAMERA}
    name: Fake 1
    host: 127.0.0.1
    rtsp: { port: ${FAKE_PORTS.rtsp}, username: ${RTSP_USER}, password: ${RTSP_PASS}, main_path: ${CAMERA}-main, sub_path: ${CAMERA}-sub }
    onvif: { port: ${FAKE_PORTS.onvifBase} }
`;
}

/** A fake ntfy server: answers 200 to every publish and keeps what it got. */
async function fakeNtfy(): Promise<{
  server: Server;
  received: Array<{ path: string; headers: IncomingHttpHeaders; body: string }>;
}> {
  const received: Array<{ path: string; headers: IncomingHttpHeaders; body: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      received.push({ path: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"id":"fake"}');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(NTFY_PORT, "127.0.0.1", () => resolve());
  });
  return { server, received };
}

/** Reads the server's SSE stream (/api/events) into `events` until stopped. */
function sseReader(origin: string, cookie: string) {
  const events: ServerEvent[] = [];
  const abort = new AbortController();
  const done = (async () => {
    const res = await fetch(`${origin}/api/events`, {
      headers: { origin, cookie, accept: "text/event-stream" },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) throw new Error(`SSE answered ${res.status}`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true });
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end < 0) break;
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n");
        if (data) events.push(JSON.parse(data) as ServerEvent);
      }
    }
  })().catch((err: unknown) => {
    if (!abort.signal.aborted) throw err;
  });
  return {
    events,
    stop: async () => {
      abort.abort();
      await done.catch(() => {});
    },
  };
}

/** Length of the union of intervals clipped to [from, to). */
function unionMs(ivs: Array<[number, number]>, from: number, to: number): number {
  const clipped = ivs
    .map(([s, e]): [number, number] => [Math.max(s, from), Math.min(e, to)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur: [number, number] | null = null;
  for (const iv of clipped) {
    if (cur && iv[0] <= cur[1]) cur[1] = Math.max(cur[1], iv[1]);
    else {
      if (cur) total += cur[1] - cur[0];
      cur = [iv[0], iv[1]];
    }
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

describe.skipIf(pre.missing.length > 0)(
  "statistics with the real dd-daemon (two-dogs scene, bark audio, fake ntfy)",
  () => {
    let tmp: ReturnType<typeof tempDir>;
    let fake: FakeCamera | null = null;
    let stack: Stack | null = null;
    let api: ApiClient | null = null;
    let sse: ReturnType<typeof sseReader> | null = null;
    let ntfy: Awaited<ReturnType<typeof fakeNtfy>> | null = null;
    const started = Date.now();
    const dogs: Record<DogName, number> = { A: 0, B: 0 };
    let c1 = 0;

    const services = (): Services => {
      if (!stack) throw new Error("stack is not running");
      return stack.server.services;
    };
    const client = (): ApiClient => {
      if (!api) throw new Error("not signed in");
      return api;
    };
    const db = () => services().db.db;
    const tz = () => services().stats.timezone();
    const cycleTracks = (cycleMs: number): Track[] =>
      db()
        .select()
        .from(tracks)
        .where(
          and(
            eq(tracks.cameraId, CAMERA),
            inArray(tracks.class, [...DOG_GROUP]),
            gte(tracks.startMs, cycleMs),
            lt(tracks.startMs, cycleMs + CYCLE_MS),
          ),
        )
        .orderBy(asc(tracks.startMs))
        .all();
    async function cycleDone(cycleMs: number): Promise<Track[]> {
      await sleep(cycleMs + CYCLE_DONE_MS - Date.now());
      await waitFor(
        () => {
          const ts = cycleTracks(cycleMs);
          return ts.length > 0 && ts.every((t) => t.endMs !== null) ? ts : null;
        },
        20_000,
        `the tracks of the cycle at ${new Date(cycleMs).toISOString()} to end`,
        500,
      );
      await sleep(1500);
      return cycleTracks(cycleMs);
    }
    /** Sum of one column of the rollup_minute rows of a dog key over [from, to). */
    const minuteSum = (
      dogKey: number,
      from: number,
      to: number,
      column: "visibleMs" | "onlineMs" | "analysedMs" | "barkMs" | "listeningMs",
    ) =>
      db()
        .select()
        .from(rollupMinute)
        .where(
          and(
            eq(rollupMinute.cameraId, CAMERA),
            eq(rollupMinute.dogKey, dogKey),
            gte(rollupMinute.minuteMs, from),
            lt(rollupMinute.minuteMs, to),
          ),
        )
        .all()
        .reduce((n, r) => n + r[column], 0);
    /** A dog's activity segments of [from, to) as the activity API gives them. */
    const segmentsOf = async (dog: DogName, from: number, to: number) =>
      (
        await client().get<ActivitySegment[]>(
          `/api/activity/segments?dogId=${dogs[dog]}&from=${from}&to=${to}`,
        )
      ).body;
    const visibleTruth = async (dog: DogName, from: number, to: number) =>
      unionMs(
        (await segmentsOf(dog, from, to)).map((g): [number, number] => [g.startMs, g.endMs]),
        from,
        to,
      );
    const statsUpdates = () =>
      (sse?.events ?? []).filter(
        (e): e is Extract<ServerEvent, { type: "stats.updated" }> => e.type === "stats.updated",
      );

    beforeAll(async () => {
      tmp = tempDir("dd-stats-int-");
      ntfy = await fakeNtfy();
      fake = await startFakeCamera({
        light: true,
        ports: FAKE_PORTS,
        go2rtcBin: GO2RTC,
        ffmpegBin: FFMPEG,
        runDir: join(tmp.dir, "fake"),
        credentials: { username: RTSP_USER, password: RTSP_PASS },
        maxSessionsPerCamera: MAX_SESSIONS,
        twoDogs: { image: pre.photo ?? "", cameras: [CAMERA] },
        audio: "barks",
      });
      const sha = createHash("sha256").update(readFileSync(MODEL)).digest("hex");
      const paths = writeConfigs(tmp.dir, serverYaml(tmp.dir, sha), camerasYaml());
      stack = await startStack(paths, (core) =>
        createAreas(core, {
          analytics: {
            identity: { rebuildDebounceMs: 300 },
            audioGateHoldMs: AUDIO_GATE_HOLD_MS,
            coverageExtendMs: COVERAGE_EXTEND_MS,
            // The scene's bark bouts are at most 23 s apart: with 25 s of quiet allowed the
            // episode never closes, and the daemon splits it into a chain every 30 s.
            audioEpisode: { ...AUDIO_EPISODE_DEFAULTS, closeQuietMs: 25_000, maxEpisodeMs: 30_000 },
          },
          stats: STATS_TIMINGS,
        }),
      );
      api = new ApiClient(stack.origin);
      const setup = await api.post("/api/auth/setup", {
        setupToken: readSetupToken(join(tmp.dir, "data", "run")),
        username: "admin",
        password: "correct horse battery",
      });
      if (setup.status !== 204) throw new Error(`setup answered ${setup.status}`);
      sse = sseReader(stack.origin, api.cookie ?? "");
      const settings = services().settings;
      settings.patch({ analytics: { identity: { visitGapMs: 2000 } } });
      settings.patch({ stats: { alerts: { longBarkMinS: LONG_BARK_MIN_S } } });
    }, 60_000);

    afterAll(async () => {
      await sse?.stop();
      await stack?.stop().catch(() => {});
      await fake?.stop();
      await new Promise<void>((resolve) => (ntfy ? ntfy.server.close(() => resolve()) : resolve()));
      if (process.env["KEEP_INT_TMP"] !== "1") tmp?.cleanup();
      else console.log(`integration temp dir kept: ${tmp.dir}`);
      console.log(`stats integration runtime ${Math.round((Date.now() - started) / 1000)} s`);
    }, 60_000);

    it("names the dogs from one labelled cycle", async () => {
      const svc = services();
      await waitFor(() => svc.recorder.state(CAMERA).state === "recording", 30_000, "recording");
      await waitFor(() => svc.analytics.analyticsStatus().state === "running", 45_000, "daemon");
      await waitFor(
        () => svc.analytics.analyticsStatus().embed?.state === "ready",
        30_000,
        "embedder ready",
      );
      for (const name of ["A", "B"] as const) {
        const res = await client().post<{ id: number }>("/api/dogs", { name: `Dog ${name}` });
        expect(res.status).toBe(201);
        dogs[name] = res.body.id;
      }
      c1 = cycleAtOrAfter(Date.now());
      await cycleDone(c1);
      const crops: Crop[] = [];
      let cursor: string | null = null;
      do {
        const q: URLSearchParams = new URLSearchParams({
          cameraId: CAMERA,
          from: String(c1),
          to: String(c1 + CYCLE_MS),
          lighting: "day",
          limit: "200",
          order: "time",
          ...(cursor ? { cursor } : {}),
        });
        const page: { body: { items: Crop[]; nextCursor: string | null } } = await client().get<{
          items: Crop[];
          nextCursor: string | null;
        }>(`/api/identity/crops?${q}`);
        crops.push(...page.body.items);
        cursor = page.body.nextCursor;
      } while (cursor);
      expect(crops.length).toBeGreaterThan(0);
      const res = await client().post<{ updated: number; refused: unknown[] }>(
        "/api/identity/crops/labels",
        {
          items: crops.slice(0, 200).map((c) => ({
            embeddingId: c.embeddingId,
            identity: "dog",
            dogId: dogs[truthOfCrop(c)],
          })),
        },
      );
      expect(res.status).toBe(200);
      await waitFor(
        async () => (await client().get<Gallery>("/api/identity/gallery")).body.decisive.day,
        15_000,
        "a decisive day gallery",
      );
    }, 240_000);

    it("builds the identified cycle's closed minutes live, per dog, and tells the browser", async () => {
      const c2 = c1 + CYCLE_MS;
      const ts = await cycleDone(c2);
      const embedded = ts.filter(
        (t) =>
          db().select().from(trackEmbeddings).where(eq(trackEmbeddings.trackId, t.id)).all()
            .length >= 2,
      );
      expect(embedded.length).toBeGreaterThan(0);
      const updatesBefore = statsUpdates().length;
      // The minute closes CLOSE_LAG_MS after it ended; the minute pass runs every 5 s here.
      await sleep(c2 + CYCLE_MS + CLOSE_LAG_MS - Date.now());
      const truth = { A: await visibleTruth("A", c2, c2 + CYCLE_MS), B: 0 };
      truth.B = await visibleTruth("B", c2, c2 + CYCLE_MS);
      expect(truth.A).toBeGreaterThan(0);
      expect(truth.B).toBeGreaterThan(0);
      await waitFor(
        () =>
          minuteSum(dogs.A, c2, c2 + CYCLE_MS, "visibleMs") > 0 &&
          minuteSum(dogs.B, c2, c2 + CYCLE_MS, "visibleMs") > 0 &&
          minuteSum(0, c2, c2 + CYCLE_MS, "onlineMs") > 0,
        30_000,
        "rollup_minute rows of Dog A and Dog B for cycle 2",
        1000,
      );
      const rolled = {
        A: minuteSum(dogs.A, c2, c2 + CYCLE_MS, "visibleMs"),
        B: minuteSum(dogs.B, c2, c2 + CYCLE_MS, "visibleMs"),
        unknown: minuteSum(-1, c2, c2 + CYCLE_MS, "visibleMs"),
        online: minuteSum(0, c2, c2 + CYCLE_MS, "onlineMs"),
        analysed: minuteSum(0, c2, c2 + CYCLE_MS, "analysedMs"),
        listening: minuteSum(0, c2, c2 + CYCLE_MS, "listeningMs"),
        barkMs: minuteSum(0, c2, c2 + CYCLE_MS, "barkMs"),
      };
      console.log(
        `cycle 2 minute rollups: ${JSON.stringify(rolled)}; segment truth ${JSON.stringify(truth)}`,
      );
      // The cycle is one minute (aligned): its minute row is the union of the dog's segments.
      expect(Math.abs(rolled.A - truth.A)).toBeLessThanOrEqual(1000);
      expect(Math.abs(rolled.B - truth.B)).toBeLessThanOrEqual(1000);
      expect(rolled.online).toBeGreaterThan(50_000);
      expect(rolled.analysed).toBeGreaterThan(50_000);
      expect(rolled.listening).toBeGreaterThan(30_000);

      // The routes read the same rows.
      const series = await client().get<StatsSeries>(
        `/api/stats/series?from=${c2}&to=${c2 + CYCLE_MS}&step=60&camera=${CAMERA}&dogKey=${dogs.A}`,
      );
      expect(series.status).toBe(200);
      expect(series.body.series.visibleMs.reduce((a, b) => a + b, 0)).toBe(rolled.A);
      const status = await client().get<StatsStatus>("/api/stats/status");
      expect(status.status).toBe(200);
      expect(status.body.lastMinutePassMs).not.toBeNull();
      expect(status.body.lagMs).not.toBeNull();
      expect(status.body.lagMs ?? Number.POSITIVE_INFINITY).toBeLessThan(CLOSE_LAG_MS + 60_000);

      // The browser heard about it.
      const day = localDayOf(c2, tz());
      await waitFor(
        () =>
          statsUpdates()
            .slice(updatesBefore)
            .some((e) => e.days.includes(day)),
        30_000,
        "a stats.updated event for today",
      );
    }, 360_000);

    it("a correction moves the track's minutes from Dog A to Dog B and back", async () => {
      const c2 = c1 + CYCLE_MS;
      const range: [number, number] = [c2, c2 + CYCLE_MS];
      const segs = await segmentsOf("A", ...range);
      const byTrack = new Map<number, number>();
      for (const g of segs)
        byTrack.set(g.trackId, (byTrack.get(g.trackId) ?? 0) + g.endMs - g.startMs);
      const [trackId] = [...byTrack.entries()].sort((x, y) => y[1] - x[1])[0] ?? [];
      if (trackId === undefined) throw new Error("no segments of Dog A");
      const before = {
        A: minuteSum(dogs.A, ...range, "visibleMs"),
        B: minuteSum(dogs.B, ...range, "visibleMs"),
      };
      const updates = statsUpdates().length;
      const put = await client().request("PUT", `/api/identity/tracks/${trackId}/correction`, {
        kind: "dog",
        dogId: dogs.B,
      });
      expect(put.status).toBe(200);
      const truthA = await visibleTruth("A", ...range);
      const moved = await waitFor(
        () => {
          const a = minuteSum(dogs.A, ...range, "visibleMs");
          return a !== before.A ? { A: a, B: minuteSum(dogs.B, ...range, "visibleMs") } : null;
        },
        30_000,
        "the corrected track's minutes to move",
        500,
      );
      console.log(`correction: before ${JSON.stringify(before)}, after ${JSON.stringify(moved)}`);
      expect(moved.A).toBeLessThan(before.A);
      expect(moved.B).toBeGreaterThan(before.B);
      expect(Math.abs(moved.A - truthA)).toBeLessThanOrEqual(1000);
      await waitFor(
        () => statsUpdates().length > updates,
        30_000,
        "stats.updated after the correction",
      );

      const del = await client().request("DELETE", `/api/identity/tracks/${trackId}/correction`);
      expect(del.status).toBe(200);
      await waitFor(
        () =>
          minuteSum(dogs.A, ...range, "visibleMs") === before.A &&
          minuteSum(dogs.B, ...range, "visibleMs") === before.B,
        30_000,
        "the minutes back with Dog A",
        500,
      );
    }, 120_000);

    it("the today job puts the day into rollup_day (overview and days routes)", async () => {
      const day = localDayOf(Date.now(), tz());
      const overview = await waitFor(
        async () => {
          const res = await client().get<StatsOverview>(`/api/stats/overview?day=${day}`);
          const a = res.body.dogs?.find((d) => d.dogKey === dogs.A);
          return res.status === 200 && res.body.builtMs !== null && (a?.day.visibleMs ?? 0) > 0
            ? res.body
            : null;
        },
        60_000,
        "the overview with Dog A",
        1000,
      );
      expect(overview.timezone).toBe(tz());
      for (const name of ["A", "B"] as const) {
        const card = overview.dogs.find((d) => d.dogKey === dogs[name]);
        expect(card?.day.visibleMs).toBeGreaterThan(0);
      }
      const days = await client().get<StatsDay[]>(
        `/api/stats/days?from=${day}&to=${day}&dogKey=${dogs.B}&camera=${CAMERA}`,
      );
      expect(days.status).toBe(200);
      expect(days.body).toHaveLength(1);
      expect(days.body[0]?.visibleMs).toBeGreaterThan(0);
      expect(days.body[0]?.quality.grade).not.toBe("none");
      console.log(
        `overview ${day}: ${JSON.stringify(
          overview.dogs.map((d) => [d.dogKey, d.day.visibleMs, d.day.activeMs, d.day.barkMs]),
        )}, household ${JSON.stringify(overview.household)}`,
      );
    }, 90_000);

    it("sends one long-bark alert to ntfy for the bark chain", async () => {
      const sent = await waitFor(
        () => {
          const rows = db()
            .select()
            .from(notifications)
            .where(eq(notifications.kind, "long_bark"))
            .all()
            .filter((n) => n.sentMs !== null);
          return rows.length > 0 ? rows : null;
        },
        60_000,
        "a sent long_bark notification",
        1000,
      );
      const chain = db()
        .select()
        .from(barkEpisodes)
        .where(eq(barkEpisodes.cameraId, CAMERA))
        .orderBy(asc(barkEpisodes.startMs))
        .all();
      console.log(
        `bark episodes: ${chain.length}, continuations ${chain.filter((e) => e.continuationOfId !== null).length}; ` +
          `long_bark: ${JSON.stringify(sent.map((n) => [n.title, n.body]))}`,
      );
      expect(chain.some((e) => e.continuationOfId !== null)).toBe(true);
      const published = ntfy?.received.filter((r) => r.path.includes(NTFY_TOPIC)) ?? [];
      const longBark = published.filter((r) =>
        JSON.stringify(r.headers).concat(r.body).includes("Long barking"),
      );
      expect(longBark.length).toBeGreaterThanOrEqual(1);
      // Deduplicated per chain: more ticks do not send it again.
      const count = sent.length;
      await sleep(3 * STATS_TIMINGS.alertIntervalMs);
      const after = db()
        .select()
        .from(notifications)
        .where(eq(notifications.kind, "long_bark"))
        .all();
      expect(after.length).toBe(count);
      // Bark minutes reach the camera rows once closed.
      const firstClosed = chain.find((e) => e.endMs !== null);
      if (firstClosed?.endMs) {
        const from = Math.floor(firstClosed.startMs / MINUTE_MS) * MINUTE_MS;
        await waitFor(
          () => minuteSum(0, from, from + 2 * MINUTE_MS, "barkMs") > 0,
          Math.max(30_000, firstClosed.endMs + CLOSE_LAG_MS + MINUTE_MS + 30_000 - Date.now()),
          "bark_ms in the camera minute rows",
          1000,
        );
      }
    }, 240_000);
  },
);

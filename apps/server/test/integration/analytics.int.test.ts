// P14 and Phase 2b (T7): the whole server with the REAL dd-daemon and the real RF-DETR model against
// the fake camera's dog-walk scenes (tools/fake-camera/src/scenes.ts). Never the real cameras.
// Runs only with RUN_INT=1. Skips, saying why, without go2rtc, ffmpeg, a built dd-daemon
// (target/release or target/debug, or DD_DAEMON_BIN), the model (models/rfdetr-n.onnx or
// DD_MODEL_PATH) or the dog photo (fetched once into .dev-data/fixtures with a pinned sha256).
// The fake camera allows 2 RTSP sessions per camera, like the C530WS: the recorder (main) and
// the daemon (sub through go2rtc) use both, and the talk-back path must free one first.
// - "dog-walk": a large dog the sub stream finds; the main-stream pass stays off (CPU EP).
// - "dog-walk-small": a dog at 12% of the frame height that only the main-stream tiles and
//   crops find. main_on_cpu runs that pass on the CPU EP; the daemon's main reader must ride on
//   the recorder's go2rtc main producer (no third session), and Node gates it on the recorder.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { recordingSegments, tracks } from "@doggodash/db";
import {
  DOG_WALK,
  dogWalkAt,
  dogWalkPhase,
  ensureDogPhoto,
  type FakeCamera,
  type FakePorts,
  startFakeCamera,
} from "@doggodash/fake-camera";
import { type AnalyticsMainHealth, serverDataPaths } from "@doggodash/shared";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { patchDetection } from "../../src/analytics/queries.js";
import { eventAwarePolicy } from "../../src/analytics/retention-policy.js";
import { type AreaOptions, createAreas, type Services } from "../../src/services.js";
import { tempDir } from "../helpers.js";
import {
  executable,
  FFMPEG,
  FFPROBE,
  GO2RTC,
  REPO_ROOT,
  type Stack,
  startStack,
  waitFor,
  writeConfigs,
} from "./helpers.js";

const run = promisify(execFile);

// Own ports: not stack.int's (18954.., 12384.., 33984/39654), live.int's (18854.., 12284..,
// 32984/39554), recorder.int's (18754.., 12184..), the fake camera's own test (18654.., 12084..),
// `pnpm dev` (18554.., 11984, 12020) or the unit tests' analytics port (21986).
const FAKE_PORTS: FakePorts = {
  rtsp: 19054,
  go2rtcRtsp: 19055,
  go2rtcApi: 12484,
  control: 12485,
  onvifBase: 12520,
};
const SERVER_GO2RTC = { api: 34984, rtsp: 39754, webrtc: 39755 };
const ANALYTICS_PORT = 21996;
// The small-dog suite runs after the dog-walk one, on ports of its own.
const SMALL_FAKE_PORTS: FakePorts = {
  rtsp: 19154,
  go2rtcRtsp: 19155,
  go2rtcApi: 12584,
  control: 12585,
  onvifBase: 12620,
};
const SMALL_SERVER_GO2RTC = { api: 35984, rtsp: 39854, webrtc: 39855 };
const SMALL_ANALYTICS_PORT = 22096;
const RTSP_USER = "devuser";
const RTSP_PASS = "devpass-analytics";
const SEGMENT_SECONDS = 10;
const CAMERA = "fake-1";
const MAX_SESSIONS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The small-dog suite opens the main stream gate after this long on main (production: 30 s). */
const GATE_HOLD_MS = 5000;
/**
 * The small-dog suite's recorder degrades after 2 failed main starts spanning 3 s and probes main
 * every 10 s while degraded (production: 5 over 60 s, every 10 min).
 */
const RECORDER_TIMINGS: AreaOptions["recorder"] = {
  failedStartsToDegrade: 2,
  degradeAfterMs: 3000,
  mainProbeIntervalMs: 10_000,
  tickMs: 2000,
  backoff: { initialMs: 500, maxMs: 2000, resetAfterMs: 30_000 },
};

const DAEMON_BIN =
  process.env["DD_DAEMON_BIN"] ??
  [
    join(REPO_ROOT, "target", "release", "dd-daemon"),
    join(REPO_ROOT, "target", "debug", "dd-daemon"),
  ].find(executable) ??
  join(REPO_ROOT, "target", "release", "dd-daemon");
const MODEL = process.env["DD_MODEL_PATH"] ?? join(REPO_ROOT, "models", "rfdetr-n.onnx");

/** Why this suite cannot run here (empty: it can). Only fetches the photo when RUN_INT=1. */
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

const pre =
  process.env["RUN_INT"] === "1" ? await preconditions() : { missing: ["RUN_INT"], photo: null };
if (pre.missing.length > 0 && process.env["RUN_INT"] === "1") {
  console.warn(`analytics integration test skipped, missing: ${pre.missing.join("; ")}`);
}
if (pre.missing.length === 0) {
  const sha = createHash("sha256").update(readFileSync(DAEMON_BIN)).digest("hex");
  console.log(`analytics integration test: dd-daemon ${DAEMON_BIN} sha256 ${sha.slice(0, 16)}`);
}

type Track = typeof tracks.$inferSelect;

/** server.yaml of a suite; `analytics` lines are appended to the analytics section. */
function serverYaml(o: {
  dir: string;
  go2rtc: { api: number; rtsp: number; webrtc: number };
  analyticsPort: number;
  analytics?: string[];
}): string {
  const dataDir = join(o.dir, "data");
  const recordingsDir = join(o.dir, "recordings");
  mkdirSync(recordingsDir, { recursive: true });
  const modelSha = createHash("sha256").update(readFileSync(MODEL)).digest("hex");
  const extra = (o.analytics ?? []).map((line) => `  ${line}\n`).join("");
  return `version: 1
data_dir: ${dataDir}
recordings:
  dir: ${recordingsDir}
  segment_seconds: ${SEGMENT_SECONDS}
  retention_days: 14
  min_free_gib: 0
  min_free_percent: 0
http: { host: 127.0.0.1, port: 18984, allowed_clients: [loopback] }
go2rtc:
  binary: ${GO2RTC}
  api_port: ${o.go2rtc.api}
  rtsp_port: ${o.go2rtc.rtsp}
  webrtc_listen: "127.0.0.1:${o.go2rtc.webrtc}"
ffmpeg: { ffmpeg: ${FFMPEG}, ffprobe: ${FFPROBE} }
analytics:
  enabled: true
  binary: ${DAEMON_BIN}
  port: ${o.analyticsPort}
  model: ${MODEL}
  model_sha256: "${modelSha}"
  # CPU only: a cold CoreML compile (~30 s per temp cache dir) would only slow the test down.
  execution_provider: cpu
  idle_fps: 5
  active_fps: 10
${extra}log_level: info
`;
}

function camerasYaml(ports: FakePorts): string {
  return `version: 1
cameras:
  - id: ${CAMERA}
    name: Fake 1
    host: 127.0.0.1
    rtsp: { port: ${ports.rtsp}, username: ${RTSP_USER}, password: ${RTSP_PASS}, main_path: fake-1-main, sub_path: fake-1-sub }
    onvif: { port: ${ports.onvifBase} }
`;
}

/** The parts of a running suite the checks below read. */
function probes(get: () => { stack: Stack | null; fake: FakeCamera }) {
  const services = (): Services => {
    const { stack } = get();
    if (!stack) throw new Error("stack is not running");
    return stack.server.services;
  };
  const camera = () =>
    services()
      .analytics.analyticsStatus()
      .cameras.find((c) => c.cameraId === CAMERA);
  return {
    services,
    dogTracks: (): Track[] =>
      services()
        .db.db.select()
        .from(tracks)
        .where(and(eq(tracks.cameraId, CAMERA), eq(tracks.class, "dog")))
        .orderBy(asc(tracks.startMs))
        .all(),
    cameraState: () => camera()?.state ?? null,
    /** The daemon's last report of the camera's main-stream pass (null before one arrived). */
    mainHealth: (): AnalyticsMainHealth | null => camera()?.health?.main ?? null,
    fakeSessions: async () =>
      (await get().fake.status()).cameras.find((c) => c.id === CAMERA)?.sessions ?? 0,
    /** Consumers of the camera's streams on the server's go2rtc (recorder, daemon readers). */
    go2rtcConsumers: async (): Promise<{ main: number; sub: number }> => {
      const s = services();
      const res = await fetch(s.go2rtc.apiUrl("/api/streams"), {
        headers: s.go2rtc.apiHeaders(),
        signal: AbortSignal.timeout(2000),
      });
      const body = (await res.json()) as Record<string, { consumers?: unknown[] | null }>;
      return {
        main: body[`${CAMERA}_main`]?.consumers?.length ?? 0,
        sub: body[`${CAMERA}_sub`]?.consumers?.length ?? 0,
      };
    },
  };
}

/** Polls the fake camera's open RTSP sessions of fake-1 every 100 ms; keeps the maximum. */
function sessionMonitor(fakeSessions: () => Promise<number>) {
  let max = 0;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void fakeSessions()
      .then((n) => {
        max = Math.max(max, n);
      })
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, 100);
  return { max: () => max, stop: () => clearInterval(timer) };
}

const sleepUntil = (unixMs: number) =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, unixMs - Date.now())));

describe.skipIf(pre.missing.length > 0)(
  "analytics with the real dd-daemon (dog-walk scene)",
  () => {
    let tmp: ReturnType<typeof tempDir>;
    let fake: FakeCamera;
    let stack: Stack | null = null;
    let thumbnailsDir: string;
    const fakeLog: string[] = [];
    let monitor: ReturnType<typeof sessionMonitor> | undefined;
    /** The cycle whose whole walk the daemon saw, and that cycle's resting dog track. */
    let cycleStartMs = 0;
    let restTrack: Track | null = null;
    const started = Date.now();
    const { services, dogTracks, cameraState, mainHealth, fakeSessions, go2rtcConsumers } = probes(
      () => ({ stack, fake }),
    );
    const limitHits = () => fakeLog.filter((l) => l.includes("session limit"));

    beforeAll(async () => {
      tmp = tempDir("dd-analytics-int-");
      fake = await startFakeCamera({
        light: true,
        ports: FAKE_PORTS,
        go2rtcBin: GO2RTC,
        ffmpegBin: FFMPEG,
        runDir: join(tmp.dir, "fake"),
        credentials: { username: RTSP_USER, password: RTSP_PASS },
        maxSessionsPerCamera: MAX_SESSIONS,
        dogWalk: { image: pre.photo ?? "", cameras: [CAMERA] },
        log: (line) => fakeLog.push(line),
      });
      monitor = sessionMonitor(fakeSessions);
      const paths = writeConfigs(
        tmp.dir,
        serverYaml({ dir: tmp.dir, go2rtc: SERVER_GO2RTC, analyticsPort: ANALYTICS_PORT }),
        camerasYaml(FAKE_PORTS),
      );
      stack = await startStack(paths);
      thumbnailsDir = serverDataPaths(stack.server.services.config).thumbnailsDir;
    }, 60_000);

    afterAll(async () => {
      monitor?.stop();
      await stack?.stop().catch(() => {});
      await fake?.stop();
      if (process.env["KEEP_INT_TMP"] !== "1") tmp?.cleanup();
      else console.log(`integration temp dir kept: ${tmp.dir}`);
      console.log(`analytics integration runtime ${Math.round((Date.now() - started) / 1000)} s`);
    }, 60_000);

    it("records main and analyses sub within the camera's two sessions", async () => {
      await waitFor(
        () => services().recorder.state(CAMERA).state === "recording",
        30_000,
        "recorder recording",
      );
      await waitFor(
        () => services().analytics.analyticsStatus().state === "running",
        30_000,
        "daemon",
      );
      await waitFor(() => cameraState() === "analysing", 30_000, "camera analysing");
      await waitFor(async () => (await fakeSessions()) === MAX_SESSIONS, 15_000, "two sessions");
      expect(services().analytics.analyticsStatus().ep?.active).toBe("cpu");
    }, 120_000);

    it("tracks the dog through a whole walk: appears, rests through a dropout, ends after leaving", async () => {
      // The first cycle that starts after the daemon analyses: it sees the walk from its start.
      const now = Date.now();
      const current = dogWalkPhase(now);
      cycleStartMs = current.cycleStartMs + DOG_WALK.cycleS * 1000;
      const restMs = dogWalkAt(cycleStartMs, DOG_WALK.restS);
      const dropoutMs = dogWalkAt(cycleStartMs, DOG_WALK.dropoutS);
      const backMs = dogWalkAt(cycleStartMs, DOG_WALK.backS);
      const leaveMs = dogWalkAt(cycleStartMs, DOG_WALK.leaveS);
      const absentMs = dogWalkAt(cycleStartMs, DOG_WALK.absentS);
      const ofCycle = () =>
        dogTracks().filter((t) => t.startMs >= cycleStartMs && t.startMs < absentMs);

      // Appears while walking in or soon after it stops.
      const first = await waitFor(
        () => ofCycle()[0],
        cycleStartMs - now + (DOG_WALK.restS + 10) * 1000,
        "a dog track in the watched cycle",
      );
      expect(first.startMs).toBeLessThan(restMs + 5000);
      expect(first.maxScore).toBeGreaterThan(0.5);

      // Ends a few seconds after the dog walked out.
      const ended = await waitFor(
        () => {
          const t = dogTracks().find((x) => x.id === first.id);
          return t?.endMs != null ? t : undefined;
        },
        absentMs - Date.now() + 15_000,
        "the track to end after the dog left",
      );
      restTrack = ended;
      expect(ended.endReason).toBe("lost");
      expect(ended.endMs).toBeGreaterThan(leaveMs);
      expect(ended.endMs).toBeLessThan(absentMs + 10_000);
      // The same track was seen before and after the 5 s dropout: being stationary, it survived
      // missing detections longer than a moving track may (3 s).
      expect(ended.startMs).toBeLessThan(dropoutMs);
      expect(ended.lastSeenMs).toBeGreaterThan(backMs);
      expect(ended.stationaryMs).toBeGreaterThan(5000);
      // No dog track of the cycle ended during the dropout.
      const endedInDropout = ofCycle().filter(
        (t) => t.endMs != null && t.endMs >= dropoutMs && t.endMs <= backMs + 1000,
      );
      expect(endedInDropout).toEqual([]);
    }, 180_000);

    it("cuts the thumbnail once the segment with the best frame is closed", async () => {
      const id = restTrack?.id;
      if (id === undefined) throw new Error("no track from the previous test");
      const done = await waitFor(
        () => {
          const t = dogTracks().find((x) => x.id === id);
          return t?.thumbState === "done" ? t : undefined;
        },
        (SEGMENT_SECONDS + 50) * 1000,
        "thumb_state done",
        500,
      );
      expect(done.thumbPath).toMatch(
        new RegExp(`^${CAMERA}/\\d{4}-\\d{2}-\\d{2}/${done.uuid}\\.jpg$`),
      );
      const jpeg = readFileSync(join(thumbnailsDir, done.thumbPath ?? ""));
      expect(jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(jpeg.length).toBeGreaterThan(1000);
    }, 90_000);

    it("protects the dog footage from age deletion", async () => {
      const track = restTrack;
      if (!track) throw new Error("no track from the previous test");
      const s = services();
      const segment = s.db.db
        .select()
        .from(recordingSegments)
        .where(eq(recordingSegments.cameraId, CAMERA))
        .all()
        .find((r) => r.startMs <= track.bestTsMs && r.endMs >= track.bestTsMs);
      if (!segment) throw new Error("no indexed segment holds the best frame");
      const settings = s.settings.get();
      const policy = eventAwarePolicy(s.db, () => s.settings.get().analytics);
      const now = Date.now();
      expect(settings.analytics.protectedClasses).toContain("dog");
      expect(policy.isProtected(segment, now)).toBe(true);
      // When age deletion would take it (retention_days later), the dog keeps it...
      expect(policy.isProtected(segment, now + (settings.retentionDays + 1) * DAY_MS)).toBe(true);
      // ...until eventRetentionDays after the track ended.
      const expiry = (track.endMs ?? now) + (settings.analytics.eventRetentionDays + 1) * DAY_MS;
      expect(policy.isProtected(segment, expiry)).toBe(false);
      // A retention pass now keeps it (and the policy the service uses is the same one).
      await s.retention.runOnce();
      const still = s.db.db
        .select()
        .from(recordingSegments)
        .where(eq(recordingSegments.id, segment.id))
        .get();
      expect(still?.path).toBe(segment.path);
    }, 60_000);

    it("keeps the main-stream pass off on the CPU EP without main_on_cpu: no main reader", async () => {
      // The gate opens 30 s after recording on main; the daemon then refuses the CPU EP.
      await waitFor(() => mainHealth()?.state === "cpu_ep", 60_000, "main pass cpu_ep");
      expect(services().recorder.state(CAMERA)).toMatchObject({
        state: "recording",
        stream: "main",
      });
      // Only the recorder reads the server's go2rtc main stream.
      expect((await go2rtcConsumers()).main).toBe(1);
    }, 90_000);

    it("pauses analytics for talk-back so a third session never gets a 453, then resumes", async () => {
      const s = services();
      await waitFor(async () => (await fakeSessions()) === MAX_SESSIONS, 15_000, "two sessions");
      expect(limitHits()).toEqual([]);

      // The talk-back ready chain (talkback/index.ts): pause analytics, then release the sub.
      const t0 = Date.now();
      await s.analytics.pauseForTalk(CAMERA);
      await s.live.releaseSub(CAMERA);
      const readyMs = Date.now() - t0;
      expect(s.analytics.isPaused(CAMERA)).toBe(true);
      expect(cameraState()).toBe("paused");

      // The talk upstream stands in as one more RTSP session on the camera, opened at once.
      const talk = await run(
        FFMPEG,
        [
          ...["-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp"],
          ...["-i", fake.rtspUrl("fake-1-sub"), "-t", "3", "-f", "null", "-"],
        ],
        { timeout: 20_000 },
      ).then(
        () => "ok",
        (err: Error & { stderr?: string }) => `failed: ${err.stderr ?? err.message}`,
      );
      expect(talk).toBe("ok");
      expect(readyMs).toBeLessThan(5000);

      const resumedMs = Date.now();
      s.analytics.resume(CAMERA);
      expect(s.analytics.isPaused(CAMERA)).toBe(false);
      await waitFor(() => cameraState() === "analysing", 30_000, "camera analysing again");
      await waitFor(
        async () => (await fakeSessions()) === MAX_SESSIONS,
        15_000,
        "two sessions again",
      );
      // Detection is back: a dog track is seen after the resume (the dog is on screen within a cycle).
      await waitFor(
        () => dogTracks().some((t) => t.lastSeenMs > resumedMs + 1000),
        (DOG_WALK.cycleS + 15) * 1000,
        "a dog sighting after resume",
        500,
      );

      // Throughout the whole suite the camera never had more than two sessions or refused one.
      expect(monitor?.max()).toBeLessThanOrEqual(MAX_SESSIONS);
      expect(limitHits()).toEqual([]);
    }, 120_000);
  },
);

describe.skipIf(pre.missing.length > 0)(
  "small dog with the main-stream tiles and crops (dog-walk-small scene)",
  () => {
    let tmp: ReturnType<typeof tempDir>;
    let fake: FakeCamera;
    let stack: Stack | null = null;
    const fakeLog: string[] = [];
    let monitor: ReturnType<typeof sessionMonitor> | undefined;
    const started = Date.now();
    const { services, dogTracks, cameraState, mainHealth, fakeSessions, go2rtcConsumers } = probes(
      () => ({ stack, fake }),
    );
    const limitHits = () => fakeLog.filter((l) => l.includes("session limit"));
    const setTileFps = (overrides: { tileFps?: number }) => {
      const s = services();
      patchDetection(s.db.db, CAMERA, { overrides }, Date.now());
      s.analytics.reloadConfig();
    };
    /** Start of the first dog-walk cycle that begins after now. */
    const nextCycleMs = () => dogWalkPhase(Date.now()).cycleStartMs + DOG_WALK.cycleS * 1000;
    /** Dog tracks that started within the walk of the cycle starting at cycleMs. */
    const ofCycle = (cycleMs: number) =>
      dogTracks().filter(
        (t) => t.startMs >= cycleMs && t.startMs < dogWalkAt(cycleMs, DOG_WALK.absentS),
      );
    /**
     * Frame clock watch: for every daemon health report, how far the camera's last frame
     * timestamp is ahead of the time Node received the report (frames are stamped with their
     * wall-clock capture time, so this is never meaningfully positive).
     */
    const clock = { lastHealthMs: 0, maxAheadMs: Number.NEGATIVE_INFINITY, reports: 0 };
    let clockWatch: NodeJS.Timeout | undefined;
    const watchClock = () => {
      if (!stack) return;
      const status = services().analytics.analyticsStatus();
      const lastFrameMs = status.cameras.find((c) => c.cameraId === CAMERA)?.health?.lastFrameMs;
      if (status.lastHealthMs === null || status.lastHealthMs === clock.lastHealthMs) return;
      clock.lastHealthMs = status.lastHealthMs;
      if (lastFrameMs == null) return;
      clock.reports++;
      clock.maxAheadMs = Math.max(clock.maxAheadMs, lastFrameMs - status.lastHealthMs);
    };

    beforeAll(async () => {
      tmp = tempDir("dd-analytics-small-int-");
      fake = await startFakeCamera({
        light: true,
        ports: SMALL_FAKE_PORTS,
        go2rtcBin: GO2RTC,
        ffmpegBin: FFMPEG,
        runDir: join(tmp.dir, "fake"),
        credentials: { username: RTSP_USER, password: RTSP_PASS },
        maxSessionsPerCamera: MAX_SESSIONS,
        dogWalk: { image: pre.photo ?? "", cameras: [CAMERA], scene: "dog-walk-small" },
        log: (line) => fakeLog.push(line),
      });
      monitor = sessionMonitor(fakeSessions);
      const paths = writeConfigs(
        tmp.dir,
        serverYaml({
          dir: tmp.dir,
          go2rtc: SMALL_SERVER_GO2RTC,
          analyticsPort: SMALL_ANALYTICS_PORT,
          analytics: [
            "# The main-stream pass needs CoreML unless main_on_cpu.",
            "main_on_cpu: true",
            "tile_fps: 1",
            "crop_fps: 5",
          ],
        }),
        camerasYaml(SMALL_FAKE_PORTS),
      );
      stack = await startStack(paths, (core) =>
        createAreas(core, {
          recorder: RECORDER_TIMINGS,
          analytics: { mainGateHoldMs: GATE_HOLD_MS },
        }),
      );
      // The camera starts with the main-stream pass switched off (a per-camera override).
      setTileFps({ tileFps: 0 });
      clockWatch = setInterval(watchClock, 500);
    }, 60_000);

    afterAll(async () => {
      monitor?.stop();
      if (clockWatch) clearInterval(clockWatch);
      await stack?.stop().catch(() => {});
      await fake?.stop();
      if (process.env["KEEP_INT_TMP"] !== "1") tmp?.cleanup();
      else console.log(`integration temp dir kept: ${tmp.dir}`);
      console.log(
        `small-dog integration runtime ${Math.round((Date.now() - started) / 1000)} s, ` +
          `most fake-1 sessions ${monitor?.max()}, ` +
          `frame clock at most ${clock.maxAheadMs} ms ahead over ${clock.reports} health reports`,
      );
    }, 60_000);

    it("records main and analyses sub; the main pass is off for tileFps 0", async () => {
      await waitFor(
        () => services().recorder.state(CAMERA).state === "recording",
        30_000,
        "recorder recording",
      );
      await waitFor(
        () => services().analytics.analyticsStatus().state === "running",
        30_000,
        "daemon",
      );
      await waitFor(() => cameraState() === "analysing", 30_000, "camera analysing");
      expect(services().analytics.analyticsStatus().ep?.active).toBe("cpu");
      await waitFor(async () => (await fakeSessions()) === MAX_SESSIONS, 15_000, "two sessions");
      const main = await waitFor(
        () => (mainHealth()?.state === "off" ? mainHealth() : null),
        30_000,
        "main pass off",
      );
      expect(main.reason).toBe("tileFps 0");
    }, 120_000);

    it("does not track the 12% dog from the sub stream alone (tileFps 0)", async () => {
      const cycleMs = nextCycleMs();
      const absentMs = dogWalkAt(cycleMs, DOG_WALK.absentS);
      // The dog walks in, rests at the centre (through the dropout), walks out and is gone.
      await sleepUntil(absentMs + 5000);
      expect(dogTracks().filter((t) => t.lastSeenMs >= cycleMs)).toEqual([]);
      // Not asserted: RF-DETR N may call the 12% dog a cat on the sub stream; show what it saw.
      const others = services()
        .db.db.select()
        .from(tracks)
        .where(eq(tracks.cameraId, CAMERA))
        .all()
        .filter((t) => t.lastSeenMs >= cycleMs);
      console.log(
        "sub-only tracks of the small dog's cycle:",
        JSON.stringify(
          others.map((t) => [t.class, t.maxScore, t.endMs ? t.endMs - t.startMs : null]),
        ),
      );
      // The sub stream was analysed all along, and nothing read the main stream but the recorder.
      expect(cameraState()).toBe("analysing");
      const health = services()
        .analytics.analyticsStatus()
        .cameras.find((c) => c.cameraId === CAMERA)?.health;
      expect(health?.fpsInferred).toBeGreaterThan(0);
      expect(mainHealth()).toMatchObject({ state: "off", reason: "tileFps 0", tilePassesPerS: 0 });
      expect((await go2rtcConsumers()).main).toBe(1);
    }, 120_000);

    it("finds it with tileFps 1: one confirmed dog track per cycle, on the camera's two sessions", async () => {
      // Back to the server's tile_fps (1).
      setTileFps({});
      await waitFor(() => mainHealth()?.state === "analysing", 45_000, "main pass analysing");
      // The daemon's main reader rides on the recorder's go2rtc main producer: the camera still
      // serves two sessions (main: recorder + daemon main; sub: daemon sub).
      await waitFor(
        async () => (await go2rtcConsumers()).main >= 2,
        15_000,
        "the daemon's main reader on go2rtc",
      );
      expect(await fakeSessions()).toBe(MAX_SESSIONS);
      expect((await go2rtcConsumers()).sub).toBeGreaterThanOrEqual(1);

      const samples: AnalyticsMainHealth[] = [];
      const sampler = setInterval(() => {
        const m = mainHealth();
        if (m) samples.push(m);
      }, 2000);
      try {
        // Two whole cycles: each walk gives exactly one track (no duplicate after the dropout,
        // no mask left behind by the previous cycle).
        let cycleMs = nextCycleMs();
        for (let i = 0; i < 2; i++, cycleMs += DOG_WALK.cycleS * 1000) {
          const restMs = dogWalkAt(cycleMs, DOG_WALK.restS);
          const dropoutMs = dogWalkAt(cycleMs, DOG_WALK.dropoutS);
          const backMs = dogWalkAt(cycleMs, DOG_WALK.backS);
          const leaveMs = dogWalkAt(cycleMs, DOG_WALK.leaveS);
          const absentMs = dogWalkAt(cycleMs, DOG_WALK.absentS);
          const first = await waitFor(
            () => ofCycle(cycleMs)[0],
            restMs - Date.now() + 10_000,
            `a dog track in cycle ${i + 1}`,
          );
          expect(first.startMs).toBeLessThan(restMs + 5000);
          const ended = await waitFor(
            () => {
              const t = dogTracks().find((x) => x.id === first.id);
              return t?.endMs != null ? t : undefined;
            },
            absentMs - Date.now() + 15_000,
            `the track of cycle ${i + 1} to end after the dog left`,
          );
          expect(ended.endReason).toBe("lost");
          expect(ended.endMs).toBeGreaterThan(leaveMs);
          expect(ended.endMs).toBeLessThan(absentMs + 10_000);
          // One track from the walk in, through the rest and the dropout, to the walk out.
          expect(ended.startMs).toBeLessThan(dropoutMs);
          expect(ended.lastSeenMs).toBeGreaterThan(backMs);
          expect(ended.maxScore).toBeGreaterThanOrEqual(0.7);
          expect(ofCycle(cycleMs).map((t) => t.id)).toEqual([first.id]);
          // No parallel track of another class: the sub stream's "cat" detections of the small
          // dog join the dog track (dog and cat associate as one group, classed by vote).
          const anyClass = services()
            .db.db.select()
            .from(tracks)
            .where(eq(tracks.cameraId, CAMERA))
            .all()
            .filter((t) => t.startMs >= cycleMs && t.startMs < absentMs);
          expect(anyClass.map((t) => [t.id, t.class])).toEqual([[first.id, "dog"]]);
        }
      } finally {
        clearInterval(sampler);
      }
      console.log(
        "small-dog main pass health samples:",
        JSON.stringify(
          samples.map((m) => [m.state, m.tilePassesPerS, m.cropsPerS, m.tilePassesSkipped]),
        ),
      );
      // Tiles found the dog, and crops followed it.
      expect(Math.max(...samples.map((m) => m.tilePassesPerS))).toBeGreaterThan(0);
      expect(Math.max(...samples.map((m) => m.cropsPerS))).toBeGreaterThan(1);
      expect(monitor?.max()).toBeLessThanOrEqual(MAX_SESSIONS);
      expect(limitHits()).toEqual([]);
    }, 240_000);

    it("gates the main pass while the recorder is degraded to the sub stream, then reopens it", async () => {
      const s = services();
      expect(mainHealth()?.state).toBe("analysing");
      // The camera's main stream fails (sub keeps working): the recorder falls back to sub.
      fake.faults.inject({ camera: CAMERA, kind: "drop", seconds: 300, stream: "main" });
      await waitFor(
        () => s.recorder.state(CAMERA).state === "degraded",
        60_000,
        "recorder degraded",
        200,
      );
      expect(s.recorder.state(CAMERA).stream).toBe("sub");
      await waitFor(() => mainHealth()?.state === "gated", 30_000, "main pass gated");
      expect(cameraState()).toBe("analysing");
      // Nothing reads main any more and the camera serves the sub stream only: no session churn.
      await waitFor(async () => (await go2rtcConsumers()).main === 0, 15_000, "no main consumer");
      await waitFor(async () => (await fakeSessions()) === 1, 15_000, "one camera session");
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      expect(mainHealth()?.state).toBe("gated");
      expect(s.recorder.state(CAMERA).state).toBe("degraded");

      // Main is back: the recorder returns to it (main probe) and the gate reopens after the hold.
      fake.faults.clear(CAMERA);
      await waitFor(
        () => {
          const r = s.recorder.state(CAMERA);
          return r.state === "recording" && r.stream === "main";
        },
        60_000,
        "recording main again",
        200,
      );
      await waitFor(() => mainHealth()?.state === "analysing", 60_000, "main pass analysing again");
      await waitFor(async () => (await go2rtcConsumers()).main >= 2, 15_000, "two main consumers");
      expect(monitor?.max()).toBeLessThanOrEqual(MAX_SESSIONS);
      expect(limitHits()).toEqual([]);
    }, 240_000);

    it("pauses sub and main for talk-back so a third session never gets a 453, then resumes", async () => {
      const s = services();
      await waitFor(async () => (await fakeSessions()) === MAX_SESSIONS, 15_000, "two sessions");
      expect(limitHits()).toEqual([]);

      const t0 = Date.now();
      await s.analytics.pauseForTalk(CAMERA);
      await s.live.releaseSub(CAMERA);
      const readyMs = Date.now() - t0;
      expect(s.analytics.isPaused(CAMERA)).toBe(true);
      expect(cameraState()).toBe("paused");
      // The pause stopped the daemon's main reader too; the recorder keeps main.
      await waitFor(async () => (await go2rtcConsumers()).main === 1, 10_000, "main reader gone");

      const talk = await run(
        FFMPEG,
        [
          ...["-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp"],
          ...["-i", fake.rtspUrl("fake-1-sub"), "-t", "3", "-f", "null", "-"],
        ],
        { timeout: 20_000 },
      ).then(
        () => "ok",
        (err: Error & { stderr?: string }) => `failed: ${err.stderr ?? err.message}`,
      );
      expect(talk).toBe("ok");
      expect(readyMs).toBeLessThan(5000);

      const resumedMs = Date.now();
      s.analytics.resume(CAMERA);
      expect(s.analytics.isPaused(CAMERA)).toBe(false);
      await waitFor(() => cameraState() === "analysing", 30_000, "camera analysing again");
      await waitFor(
        async () => (await fakeSessions()) === MAX_SESSIONS,
        15_000,
        "two sessions again",
      );
      await waitFor(async () => (await go2rtcConsumers()).main >= 2, 15_000, "main reader back");
      // The small dog is tracked again (tiles + crops) after the resume.
      await waitFor(
        () => dogTracks().some((t) => t.lastSeenMs > resumedMs + 1000),
        (DOG_WALK.cycleS + 15) * 1000,
        "a small-dog sighting after resume",
        500,
      );

      // Throughout the whole suite the camera never had more than two sessions or refused one.
      expect(monitor?.max()).toBeLessThanOrEqual(MAX_SESSIONS);
      expect(limitHits()).toEqual([]);
    }, 120_000);

    it("keeps frame timestamps at wall-clock time, also when the recorder joined the sub stream", async () => {
      // The degraded recorder asks go2rtc for the sub stream with audio while the daemon reads it
      // video-only, so go2rtc reopens the source under the daemon's running session (an RTP
      // discontinuity). Frames must still carry their capture time: never minutes in the future.
      watchClock();
      expect(clock.reports).toBeGreaterThan(10);
      expect(clock.maxAheadMs).toBeLessThan(2000);
      const s = services();
      const ahead = s.db.db
        .select()
        .from(tracks)
        .where(eq(tracks.cameraId, CAMERA))
        .all()
        .filter((t) => t.startMs > t.createdMs + 2000)
        .map((t) => ({ id: t.id, class: t.class, aheadMs: t.startMs - t.createdMs }));
      expect(ahead).toEqual([]);
    }, 30_000);
  },
);

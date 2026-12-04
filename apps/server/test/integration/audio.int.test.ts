// Phase 3 (T13): bark detection end to end with the REAL dd-daemon against the fake cameras'
// synthetic audio (tools/fake-camera/src/audio-scenes.ts). Never the real cameras, never a real
// recording. Runs only with RUN_INT=1; skips, saying why, without go2rtc, ffmpeg, a built
// dd-daemon (target/release, target/debug or DD_DAEMON_BIN; run `cargo build --release -p
// dd-daemon` first), the RF-DETR model or the dog photo.
// - "bark scene": both cameras play the BARK_SCENE marker bursts (bout A of 6 while the dog rests
//   in view of fake-1, bout B of 3 while it is absent), the daemon runs the tone tagger. Per
//   44 s cycle each camera gets exactly 2 episodes; the two cameras hear the same bursts, so one
//   of each pair is a duplicate. The audio reader rides on the recorder's go2rtc producer: no
//   third camera session.
// - "real YAMNet": only when models/yamnet.onnx (or DD_YAMNET_MODEL) exists. YAMNet scores the
//   same marker bursts (they open the energy/flux gate) and raises no episode: it does not hear
//   synthetic sounds as a dog. A plain sine would not even open the gate (the floor follows it).
//   It also measures the CPU the audio path costs (daemon delta audio on/off plus the readers).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { audioCoverage, barkEpisodes, tracks } from "@doggodash/db";
import {
  BARK_SCENE,
  DOG_WALK,
  dogWalkPhase,
  ensureDogPhoto,
  type FakeCamera,
  type FakePorts,
  startFakeCamera,
} from "@doggodash/fake-camera";
import type { AudioCameraHealth } from "@doggodash/shared";
import { and, asc, eq, gte } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

// Own ports: not analytics.int's (19054.., 19154.., 12484.., 12584.., 34984/35984, 21996/22096),
// stack.int's, live.int's, recorder.int's, the fake camera's own test, test/real/fake-perf.ts's
// (19254.., 19354.., 36984, 22196) or `pnpm dev`'s.
const FAKE_PORTS: FakePorts = {
  rtsp: 19454,
  go2rtcRtsp: 19455,
  go2rtcApi: 12884,
  control: 12885,
  onvifBase: 12920,
};
const SERVER_GO2RTC = { api: 37984, rtsp: 40054, webrtc: 40055 };
const ANALYTICS_PORT = 22296;
const YAMNET_FAKE_PORTS: FakePorts = {
  rtsp: 19554,
  go2rtcRtsp: 19555,
  go2rtcApi: 12984,
  control: 12985,
  onvifBase: 13020,
};
const YAMNET_SERVER_GO2RTC = { api: 38984, rtsp: 40154, webrtc: 40155 };
const YAMNET_ANALYTICS_PORT = 22396;
const RTSP_USER = "devuser";
const RTSP_PASS = "devpass-audio";
const SEGMENT_SECONDS = 10;
const CAMERAS = ["fake-1", "fake-2"] as const;
/** fake-1 shows the dog; fake-2 only hears the same bursts. */
const DOG_CAMERA = "fake-1";
const OTHER_CAMERA = "fake-2";
const MAX_SESSIONS = 2;
const CYCLE_MS = BARK_SCENE.cycleS * 1000;
/** The audio gate opens after this long recording one stream (production: 30 s). */
const AUDIO_GATE_HOLD_MS = 3000;
/** As the small-dog suite: degrade after 2 failed main starts over 3 s, probe main every 10 s. */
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
const YAMNET = process.env["DD_YAMNET_MODEL"] ?? join(REPO_ROOT, "models", "yamnet.onnx");

const sha256Of = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Why the suites cannot run here (empty: they can). Only fetches the photo when RUN_INT=1. */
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
  console.warn(`audio integration test skipped, missing: ${pre.missing.join("; ")}`);
}
const yamnetMissing =
  pre.missing.length > 0
    ? pre.missing
    : existsSync(YAMNET)
      ? []
      : [`YAMNet model (${YAMNET}; tools/export-yamnet, models/MODELS.md)`];
if (pre.missing.length === 0 && yamnetMissing.length > 0) {
  console.warn(`audio integration test: YAMNet suite skipped, missing: ${yamnetMissing[0]}`);
}
if (pre.missing.length === 0) {
  console.log(
    `audio integration test: dd-daemon ${DAEMON_BIN} sha256 ${sha256Of(DAEMON_BIN).slice(0, 16)}`,
  );
}

type Episode = typeof barkEpisodes.$inferSelect;

/** server.yaml of a suite; `analytics` lines are appended to the analytics section. */
function serverYaml(o: {
  dir: string;
  go2rtc: { api: number; rtsp: number; webrtc: number };
  analyticsPort: number;
  analytics: string[];
  /** Vision frame rates (default 5 idle, 10 while a dog is tracked). */
  fps?: { idle: number; active: number };
}): string {
  const dataDir = join(o.dir, "data");
  const recordingsDir = join(o.dir, "recordings");
  mkdirSync(recordingsDir, { recursive: true });
  const extra = o.analytics.map((line) => `  ${line}\n`).join("");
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
  model_sha256: "${sha256Of(MODEL)}"
  # CPU only: a cold CoreML compile would only slow the test down.
  execution_provider: cpu
  idle_fps: ${o.fps?.idle ?? 5}
  active_fps: ${o.fps?.active ?? 10}
${extra}log_level: info
`;
}

function camerasYaml(ports: FakePorts): string {
  const cams = CAMERAS.map(
    (id, i) => `  - id: ${id}
    name: Fake ${i + 1}
    host: 127.0.0.1
    rtsp: { port: ${ports.rtsp}, username: ${RTSP_USER}, password: ${RTSP_PASS}, main_path: ${id}-main, sub_path: ${id}-sub }
    onvif: { port: ${ports.onvifBase + i} }
`,
  ).join("");
  return `version: 1\ncameras:\n${cams}`;
}

/** The parts of a running suite the checks below read. */
function probes(get: () => { stack: Stack | null; fake: FakeCamera }) {
  const services = (): Services => {
    const { stack } = get();
    if (!stack) throw new Error("stack is not running");
    return stack.server.services;
  };
  const status = (camera: string) =>
    services()
      .analytics.analyticsStatus()
      .cameras.find((c) => c.cameraId === camera);
  return {
    services,
    audio: (camera: string): AudioCameraHealth | null => status(camera)?.audio ?? null,
    cameraState: (camera: string) => status(camera)?.state ?? null,
    episodes: (camera: string, fromMs = 0): Episode[] =>
      services()
        .db.db.select()
        .from(barkEpisodes)
        .where(and(eq(barkEpisodes.cameraId, camera), gte(barkEpisodes.startMs, fromMs)))
        .orderBy(asc(barkEpisodes.startMs))
        .all(),
    coverage: (camera: string) =>
      services()
        .db.db.select()
        .from(audioCoverage)
        .where(eq(audioCoverage.cameraId, camera))
        .orderBy(asc(audioCoverage.startMs))
        .all(),
    dogTracks: () =>
      services()
        .db.db.select()
        .from(tracks)
        .where(and(eq(tracks.cameraId, DOG_CAMERA), eq(tracks.class, "dog")))
        .all(),
    fakeSessions: async (camera: string) =>
      (await get().fake.status()).cameras.find((c) => c.id === camera)?.sessions ?? 0,
    /** Consumers of a camera's streams on the server's go2rtc (recorder, daemon readers). */
    go2rtcConsumers: async (camera: string): Promise<{ main: number; sub: number }> => {
      const s = services();
      const res = await fetch(s.go2rtc.apiUrl("/api/streams"), {
        headers: s.go2rtc.apiHeaders(),
        signal: AbortSignal.timeout(2000),
      });
      const body = (await res.json()) as Record<string, { consumers?: unknown[] | null }>;
      return {
        main: body[`${camera}_main`]?.consumers?.length ?? 0,
        sub: body[`${camera}_sub`]?.consumers?.length ?? 0,
      };
    },
  };
}

/** Polls every camera's open RTSP sessions every 100 ms; keeps the maximum per camera. */
function sessionMonitor(fakeSessions: (camera: string) => Promise<number>) {
  const max = new Map<string, number>();
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void Promise.all(
      CAMERAS.map(async (c) => {
        max.set(c, Math.max(max.get(c) ?? 0, await fakeSessions(c)));
      }),
    )
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, 100);
  return { max: () => Math.max(0, ...max.values()), stop: () => clearInterval(timer) };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
/** Start (Unix ms) of the first scene cycle that begins after now. */
const nextCycleMs = () => dogWalkPhase(Date.now()).cycleStartMs + CYCLE_MS;
const bout = (name: "A" | "B") => {
  const b = BARK_SCENE.bouts.find((x) => x.name === name);
  if (!b) throw new Error(`no bout ${name}`);
  return {
    startMs: b.startS * 1000,
    endMs: (b.startS + (b.count - 1) * b.gapS + BARK_SCENE.burstS) * 1000,
    count: b.count,
  };
};

describe.skipIf(pre.missing.length > 0)(
  "bark detection with the real dd-daemon (bark scene)",
  () => {
    let tmp: ReturnType<typeof tempDir>;
    let fake: FakeCamera;
    let stack: Stack | null = null;
    const fakeLog: string[] = [];
    let monitor: ReturnType<typeof sessionMonitor> | undefined;
    const started = Date.now();
    const p = probes(() => ({ stack, fake }));
    const { services, audio, episodes, coverage, fakeSessions, go2rtcConsumers } = p;
    const limitHits = () => fakeLog.filter((l) => l.includes("session limit"));
    /** Episodes of a camera that started within the cycle starting at cycleMs. */
    const ofCycle = (camera: string, cycleMs: number) =>
      episodes(camera, cycleMs).filter((e) => e.startMs < cycleMs + CYCLE_MS);

    beforeAll(async () => {
      tmp = tempDir("dd-audio-int-");
      fake = await startFakeCamera({
        light: true,
        ports: FAKE_PORTS,
        go2rtcBin: GO2RTC,
        ffmpegBin: FFMPEG,
        runDir: join(tmp.dir, "fake"),
        credentials: { username: RTSP_USER, password: RTSP_PASS },
        maxSessionsPerCamera: MAX_SESSIONS,
        dogWalk: { image: pre.photo ?? "", cameras: [DOG_CAMERA] },
        audio: "barks",
        log: (line) => fakeLog.push(line),
      });
      monitor = sessionMonitor(fakeSessions);
      const paths = writeConfigs(
        tmp.dir,
        serverYaml({
          dir: tmp.dir,
          go2rtc: SERVER_GO2RTC,
          analyticsPort: ANALYTICS_PORT,
          analytics: ["audio_tagger: tone", "audio_marker_hz: 1000"],
        }),
        camerasYaml(FAKE_PORTS),
      );
      stack = await startStack(paths, (core) =>
        createAreas(core, {
          recorder: RECORDER_TIMINGS,
          analytics: { audioGateHoldMs: AUDIO_GATE_HOLD_MS },
        }),
      );
      // Attribution window 1 s (default 5 s): bout B's first burst is 4 s after the dog walked out
      // (34 s; its track ends ~34.4 s by frame arrival time, and B's episode opens up to ~0.7 s
      // before the burst) and its episode ends ~5 s before the next cycle's dog is first seen, so
      // with 5 s both tracks would claim it. 1 s keeps "dog absent" meaning unattributed here.
      services().settings.patch({ analytics: { audio: { attributionWindowS: 1 } } });
    }, 60_000);

    afterAll(async () => {
      monitor?.stop();
      await stack?.stop().catch(() => {});
      await fake?.stop();
      if (process.env["KEEP_INT_TMP"] !== "1") tmp?.cleanup();
      else console.log(`integration temp dir kept: ${tmp.dir}`);
      console.log(
        `audio integration runtime ${Math.round((Date.now() - started) / 1000)} s, ` +
          `most sessions on one camera ${monitor?.max()}`,
      );
    }, 60_000);

    it("listens on the recorder's main producer of both cameras without another camera session", async () => {
      const s = services();
      for (const camera of CAMERAS) {
        await waitFor(
          () => s.recorder.state(camera).state === "recording",
          30_000,
          `${camera} recording`,
        );
      }
      await waitFor(() => s.analytics.analyticsStatus().state === "running", 30_000, "daemon");
      expect(s.analytics.analyticsStatus().audioModel?.name).toBe("tone");
      for (const camera of CAMERAS) {
        await waitFor(() => audio(camera)?.state === "listening", 45_000, `${camera} listening`);
        await waitFor(
          () => coverage(camera).some((r) => r.state === "listening"),
          15_000,
          `${camera} listening coverage`,
        );
        // main: the recorder and the daemon's audio reader (main pass off on the CPU EP);
        // sub: the daemon's video reader. The camera serves its two sessions, no more.
        await waitFor(
          async () => (await go2rtcConsumers(camera)).main === 2,
          15_000,
          `${camera} audio consumer on main`,
        );
        expect((await go2rtcConsumers(camera)).sub).toBe(1);
        await waitFor(
          async () => (await fakeSessions(camera)) === MAX_SESSIONS,
          15_000,
          "two sessions",
        );
      }
      // Health is filled once windows went through: the noise floor sits under the gate.
      const h = await waitFor(
        () => {
          const a = audio(DOG_CAMERA);
          return a?.levelDbfs != null && a.gateOpenRatio != null ? a : null;
        },
        20_000,
        "audio health",
      );
      expect(h.floorDbfs).not.toBeNull();
      expect(h.chunksDropped).toBe(0);
      expect(limitHits()).toEqual([]);
    }, 150_000);

    it("finds exactly two episodes per cycle: A (6 barks, dog visible) and B (3 barks, unattributed)", async () => {
      const A = bout("A");
      const B = bout("B");
      let cycleMs = nextCycleMs();
      for (let i = 0; i < 2; i++, cycleMs += CYCLE_MS) {
        // Bout B's episode closes ~5 s after its last burst (merge gap), about when the cycle ends.
        const closed = await waitFor(
          () => {
            const all = CAMERAS.map((c) => ofCycle(c, cycleMs));
            return all.every(
              (e) =>
                e.length >= 2 && e.every((x) => x.endMs !== null && x.attribution !== "pending"),
            )
              ? all
              : null;
          },
          cycleMs + CYCLE_MS + 10_000 - Date.now(),
          `two closed episodes per camera in cycle ${i + 1}`,
          500,
        );
        const [dogEps, otherEps] = closed as [Episode[], Episode[]];
        console.log(
          `cycle ${i + 1} episodes:`,
          JSON.stringify(
            [...dogEps, ...otherEps].map((e) => [
              e.cameraId,
              e.startMs - cycleMs,
              e.endMs === null ? null : e.endMs - cycleMs,
              e.barkCount,
              e.endReason,
              e.attribution,
              e.duplicateOfId,
            ]),
          ),
        );
        for (const eps of [dogEps, otherEps]) {
          expect(eps).toHaveLength(2);
          const [a, b] = eps as [Episode, Episode];
          // A: opens within the bout, closes after its last burst, 6 ± 1 barks.
          expect(a.startMs - cycleMs).toBeGreaterThanOrEqual(A.startMs - 1500);
          expect(a.startMs - cycleMs).toBeLessThanOrEqual(A.endMs);
          expect((a.endMs ?? 0) - cycleMs).toBeGreaterThanOrEqual(A.endMs - 1000);
          expect(a.endReason).toBe("quiet");
          expect(a.kind).toBe("bark");
          expect(a.tagger).toBe("tone");
          expect(Math.abs((a.barkCount ?? 0) - A.count)).toBeLessThanOrEqual(1);
          // B: 3 ± 1.
          expect(b.startMs - cycleMs).toBeGreaterThanOrEqual(B.startMs - 1500);
          expect(b.startMs - cycleMs).toBeLessThanOrEqual(B.endMs);
          expect(b.endReason).toBe("quiet");
          expect(Math.abs((b.barkCount ?? 0) - B.count)).toBeLessThanOrEqual(1);
          expect(b.attribution).toBe("unattributed");
          expect(b.trackId).toBeNull();
        }
        // A is attributed to the resting dog on fake-1, and heard on fake-2 while fake-1 saw it.
        const dogA = dogEps[0];
        const otherA = otherEps[0];
        expect(dogA?.attribution).toBe("visible");
        const track = p.dogTracks().find((t) => t.id === dogA?.trackId);
        expect(track?.cameraId).toBe(DOG_CAMERA);
        expect(track?.startMs).toBeLessThan(cycleMs + DOG_WALK.restS * 1000 + 5000);
        expect(otherA?.attribution).toBe("other_camera");
        expect(otherA?.trackId).toBe(dogA?.trackId);
        // Both cameras heard the same bursts: one of each pair is the other's duplicate.
        for (let k = 0; k < 2; k++) {
          const x = dogEps[k] as Episode;
          const y = otherEps[k] as Episode;
          const marks = [x.duplicateOfId === y.id, y.duplicateOfId === x.id];
          expect(marks.filter(Boolean)).toHaveLength(1);
        }
        // No third episode came in later in the cycle.
        expect(CAMERAS.map((c) => ofCycle(c, cycleMs).length)).toEqual([2, 2]);
      }
      expect(monitor?.max()).toBeLessThanOrEqual(MAX_SESSIONS);
      expect(limitHits()).toEqual([]);
    }, 240_000);

    it("ends the open episode as paused for talk-back and listens again after the resume", async () => {
      const s = services();
      const cycleMs = nextCycleMs();
      const A = bout("A");
      // Bout A's episode on fake-1 is open (3 of 5 windows positive) part way through the bout.
      const open = await waitFor(
        () => ofCycle(DOG_CAMERA, cycleMs).find((e) => e.endMs === null),
        cycleMs + A.endMs + 5000 - Date.now(),
        "an open bout A episode",
        100,
      );
      const pausedAt = Date.now();
      expect(pausedAt - cycleMs).toBeLessThan(A.endMs);
      await s.analytics.pauseForTalk(DOG_CAMERA);
      expect(s.analytics.isPaused(DOG_CAMERA)).toBe(true);
      const ended = await waitFor(
        () => {
          const e = episodes(DOG_CAMERA, cycleMs).find((x) => x.id === open.id);
          return e?.endMs != null ? e : null;
        },
        10_000,
        "the paused episode to end",
      );
      expect(ended.endReason).toBe("paused");
      expect(ended.endMs).toBeLessThanOrEqual(Date.now());
      await waitFor(() => audio(DOG_CAMERA)?.state === "paused", 10_000, "audio paused");
      // The audio reader let go of main; the recorder keeps it.
      await waitFor(
        async () => (await go2rtcConsumers(DOG_CAMERA)).main === 1,
        10_000,
        "audio reader gone",
      );
      // Hold the pause past the end of the bout, so nothing reopens before the resume.
      await sleep(cycleMs + A.endMs + 1000 - Date.now());
      s.analytics.resume(DOG_CAMERA);
      expect(s.analytics.isPaused(DOG_CAMERA)).toBe(false);
      await waitFor(() => audio(DOG_CAMERA)?.state === "listening", 30_000, "listening again");
      await waitFor(
        async () => (await go2rtcConsumers(DOG_CAMERA)).main === 2,
        15_000,
        "audio reader back",
      );
      // The talk shows in the coverage, followed by listening again.
      const rows = coverage(DOG_CAMERA);
      const talk = rows.find((r) => r.state === "paused_talk" && r.endMs >= pausedAt - 1000);
      expect(talk).toBeDefined();
      await waitFor(
        () =>
          coverage(DOG_CAMERA).some(
            (r) => r.state === "listening" && r.startMs >= (talk?.endMs ?? 0) - 1000,
          ),
        15_000,
        "listening coverage after the talk",
      );
      // fake-2 was not paused: its bout A episode closed normally.
      const otherA = await waitFor(
        () => ofCycle(OTHER_CAMERA, cycleMs).find((e) => e.endMs !== null),
        20_000,
        "fake-2's bout A episode",
      );
      expect(otherA.endReason).toBe("quiet");
      // And fake-1 hears bout B of the same cycle again.
      const b = await waitFor(
        () =>
          ofCycle(DOG_CAMERA, cycleMs).find(
            (e) => e.startMs >= cycleMs + bout("B").startMs - 1500 && e.endMs !== null,
          ),
        cycleMs + CYCLE_MS + 10_000 - Date.now(),
        "bout B after the resume",
        500,
      );
      expect(b.endReason).toBe("quiet");
      expect(monitor?.max()).toBeLessThanOrEqual(MAX_SESSIONS);
      expect(limitHits()).toEqual([]);
    }, 150_000);

    it("follows the recorder to the sub stream while it is degraded, still on one camera session", async () => {
      const s = services();
      fake.faults.inject({ camera: DOG_CAMERA, kind: "drop", seconds: 300, stream: "main" });
      await waitFor(
        () => s.recorder.state(DOG_CAMERA).state === "degraded",
        60_000,
        "recorder degraded",
        200,
      );
      expect(s.recorder.state(DOG_CAMERA).stream).toBe("sub");
      // sub: the daemon's video reader, the recorder and (after the hold) the audio reader.
      await waitFor(
        async () => (await go2rtcConsumers(DOG_CAMERA)).sub === 3,
        30_000,
        "audio on sub",
      );
      await waitFor(() => audio(DOG_CAMERA)?.state === "listening", 30_000, "listening on sub");
      expect((await go2rtcConsumers(DOG_CAMERA)).main).toBe(0);
      await waitFor(
        async () => (await fakeSessions(DOG_CAMERA)) === 1,
        15_000,
        "one camera session",
      );
      // Barks are still heard: the next bout gives a closed episode on fake-1.
      const since = Date.now();
      const ep = await waitFor(
        () => episodes(DOG_CAMERA, since).find((e) => e.endMs !== null),
        CYCLE_MS + 20_000,
        "an episode while degraded",
        500,
      );
      expect(ep.endReason).toBe("quiet");
      expect(await fakeSessions(DOG_CAMERA)).toBe(1);

      // Main is back: the recorder returns to it and the audio follows after the hold.
      fake.faults.clear(DOG_CAMERA);
      await waitFor(
        () => {
          const r = s.recorder.state(DOG_CAMERA);
          return r.state === "recording" && r.stream === "main";
        },
        60_000,
        "recording main again",
        200,
      );
      await waitFor(
        async () => (await go2rtcConsumers(DOG_CAMERA)).main === 2,
        30_000,
        "audio on main again",
      );
      await waitFor(() => audio(DOG_CAMERA)?.state === "listening", 30_000, "listening on main");
      expect(monitor?.max()).toBeLessThanOrEqual(MAX_SESSIONS);
      expect(limitHits()).toEqual([]);
    }, 240_000);
  },
);

/** Cumulative CPU seconds of a process (ps TIME: [[dd-]hh:]mm:ss.ss), 0 when it is gone. */
async function cpuSeconds(pid: number): Promise<number> {
  const out = await run("ps", ["-o", "time=", "-p", String(pid)]).then(
    (r) => r.stdout.trim(),
    () => "",
  );
  if (!out) return 0;
  const [days, rest] = out.includes("-") ? out.split("-") : ["0", out];
  const parts = (rest ?? "").split(":").map(Number);
  let s = 0;
  for (const part of parts) s = s * 60 + part;
  return Number(days) * 86400 + s;
}

/** Children of this process running the daemon, and the daemon's audio ffmpeg readers. */
async function daemonProcesses(): Promise<{ daemon: number | null; audioReaders: number[] }> {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,command="]);
  const rows = stdout
    .split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] ?? "" }));
  const daemon = rows.find((r) => r.ppid === process.pid && r.command.startsWith(DAEMON_BIN));
  if (!daemon) return { daemon: null, audioReaders: [] };
  const audioReaders = rows
    .filter((r) => r.ppid === daemon.pid && r.command.includes("?audio"))
    .map((r) => r.pid);
  return { daemon: daemon.pid, audioReaders };
}

describe.skipIf(yamnetMissing.length > 0)("real YAMNet on the synthetic bark scene", () => {
  let tmp: ReturnType<typeof tempDir>;
  let fake: FakeCamera;
  let stack: Stack | null = null;
  const started = Date.now();
  const { services, audio, episodes } = probes(() => ({ stack, fake }));

  beforeAll(async () => {
    tmp = tempDir("dd-audio-yamnet-int-");
    fake = await startFakeCamera({
      light: true,
      ports: YAMNET_FAKE_PORTS,
      go2rtcBin: GO2RTC,
      ffmpegBin: FFMPEG,
      runDir: join(tmp.dir, "fake"),
      credentials: { username: RTSP_USER, password: RTSP_PASS },
      maxSessionsPerCamera: MAX_SESSIONS,
      audio: "barks",
    });
    const paths = writeConfigs(
      tmp.dir,
      serverYaml({
        dir: tmp.dir,
        go2rtc: YAMNET_SERVER_GO2RTC,
        analyticsPort: YAMNET_ANALYTICS_PORT,
        analytics: [
          "audio_tagger: yamnet",
          `audio_model: ${YAMNET}`,
          `audio_model_sha256: "${sha256Of(YAMNET)}"`,
        ],
        // Vision at its lowest rate, so its CPU varies less around the audio measurement.
        fps: { idle: 2, active: 2 },
      }),
      camerasYaml(YAMNET_FAKE_PORTS),
    );
    stack = await startStack(paths, (core) =>
      createAreas(core, { analytics: { audioGateHoldMs: AUDIO_GATE_HOLD_MS } }),
    );
  }, 60_000);

  afterAll(async () => {
    await stack?.stop().catch(() => {});
    await fake?.stop();
    if (process.env["KEEP_INT_TMP"] !== "1") tmp?.cleanup();
    console.log(`YAMNet integration runtime ${Math.round((Date.now() - started) / 1000)} s`);
  }, 60_000);

  it("scores the marker bursts and raises no episode over two cycles", async () => {
    const s = services();
    await waitFor(() => s.analytics.analyticsStatus().state === "running", 45_000, "daemon");
    for (const camera of CAMERAS) {
      await waitFor(() => audio(camera)?.state === "listening", 60_000, `${camera} listening`);
    }
    expect(s.analytics.analyticsStatus().audioModel?.name).toBe("yamnet");
    const from = Date.now();
    await sleep(2 * CYCLE_MS + 5000);
    const health = CAMERAS.map((c) => audio(c));
    console.log("YAMNet audio health:", JSON.stringify(health));
    for (const h of health) {
      expect(h?.state).toBe("listening");
      // The bursts open the gate (the -60 dBFS noise between them does not), so YAMNet scored
      // windows: it does not hear the synthetic marker bursts as a dog (models/MODELS.md).
      expect(h?.gateOpenRatio ?? 0).toBeGreaterThan(0.05);
      expect(h?.inferMsP95 ?? Number.POSITIVE_INFINITY).toBeLessThan(50);
      expect(h?.chunksDropped).toBe(0);
    }
    expect(CAMERAS.flatMap((c) => episodes(c))).toEqual([]);
    expect(Date.now() - from).toBeGreaterThan(2 * CYCLE_MS);
  }, 240_000);

  it("measures the CPU of the audio path (both cameras, one scene cycle each way)", async () => {
    const s = services();
    // One whole cycle per sample, so both see the same bursts.
    const windowMs = CYCLE_MS;
    const sample = async () => {
      const procs = await daemonProcesses();
      if (procs.daemon === null) throw new Error("no dd-daemon child process");
      const pids = [procs.daemon, ...procs.audioReaders];
      const before = await Promise.all(pids.map(cpuSeconds));
      await sleep(windowMs);
      const after = await Promise.all(pids.map(cpuSeconds));
      const pct = (i: number) => (((after[i] ?? 0) - (before[i] ?? 0)) / (windowMs / 1000)) * 100;
      return {
        daemonPct: pct(0),
        readersPct: procs.audioReaders.reduce((sum, _, i) => sum + pct(i + 1), 0),
        readers: procs.audioReaders.length,
      };
    };
    const setAudio = async (enabled: boolean) => {
      s.settings.patch({ analytics: { audio: { enabled } } });
      for (const camera of CAMERAS) {
        await waitFor(
          () => (audio(camera)?.state === "listening") === enabled,
          30_000,
          `${camera} audio ${enabled ? "listening" : "off"}`,
        );
      }
      await sleep(2000);
    };
    // Alternate twice, so drift in the vision load does not count as audio.
    const on = [await sample()];
    const health = Object.fromEntries(CAMERAS.map((c) => [c, audio(c)]));
    await setAudio(false);
    const off = [await sample()];
    await setAudio(true);
    on.push(await sample());
    await setAudio(false);
    off.push(await sample());
    await setAudio(true);
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const daemonOn = mean(on.map((x) => x.daemonPct));
    const daemonOff = mean(off.map((x) => x.daemonPct));
    const readers = mean(on.map((x) => x.readersPct));
    const audioPct = daemonOn - daemonOff + readers;
    // Upper bound if every window passed the gate: 2 cameras x 1/0.48 s windows x p95.
    const p95 = Math.max(...CAMERAS.map((c) => health[c]?.inferMsP95 ?? 0));
    const worstPct = ((CAMERAS.length / 0.48) * p95) / 10;
    console.log(
      `audio CPU, 2 cameras, YAMNet, bark scene, vision at 2 fps: daemon ` +
        `${on.map((x) => x.daemonPct.toFixed(1))}% with audio, ` +
        `${off.map((x) => x.daemonPct.toFixed(1))}% without; audio readers (ffmpeg) ` +
        `${readers.toFixed(1)}%; audio path ≈ ${audioPct.toFixed(1)}% of one core; ` +
        `inference p95 ${p95} ms, gate open ${CAMERAS.map((c) => health[c]?.gateOpenRatio)}; ` +
        `every window scored would cost ≤ ${worstPct.toFixed(1)}% for inference`,
    );
    for (const x of on) expect(x.readers).toBe(CAMERAS.length);
    for (const x of off) expect(x.readers).toBe(0);
  }, 420_000);
});

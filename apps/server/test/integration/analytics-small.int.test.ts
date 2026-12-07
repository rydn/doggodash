// Phase 2b (T7): the whole server with the REAL dd-daemon and the real RF-DETR model against the
// fake camera's dog-walk-small scene: a dog at 12% of the frame height that only the main-stream
// tiles and crops find. main_on_cpu runs that pass on the CPU EP; the daemon's main reader must
// ride on the recorder's go2rtc main producer (no third session), and Node gates it on the
// recorder. Runs with RUN_INT=1 (or full), and skips like analytics.int.test.ts. Its own ports:
// it runs beside analytics.int.test.ts.
import { join } from "node:path";
import { tracks } from "@doggodash/db";
import {
  DOG_WALK,
  dogWalkAt,
  dogWalkPhase,
  type FakeCamera,
  type FakePorts,
  startFakeCamera,
} from "@doggodash/fake-camera";
import type { AnalyticsMainHealth } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { patchDetection } from "../../src/analytics/queries.js";
import { createAreas } from "../../src/services.js";
import { tempDir } from "../helpers.js";
import {
  CAMERA,
  camerasYaml,
  GATE_HOLD_MS,
  MAX_SESSIONS,
  pre,
  probes,
  RECORDER_TIMINGS,
  RTSP_PASS,
  RTSP_USER,
  run,
  serverYaml,
  sessionMonitor,
  sleepUntil,
} from "./analytics-scene.js";
import { FFMPEG, GO2RTC, type Stack, startStack, waitFor, writeConfigs } from "./helpers.js";

// Own ports: not those of analytics.int.test.ts or the other integration suites.
const FAKE_PORTS: FakePorts = {
  rtsp: 19154,
  go2rtcRtsp: 19155,
  go2rtcApi: 12584,
  control: 12585,
  onvifBase: 12620,
};
const SERVER_GO2RTC = { api: 35984, rtsp: 39854, webrtc: 39855 };
const ANALYTICS_PORT = 22096;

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
        ports: FAKE_PORTS,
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
          go2rtc: SERVER_GO2RTC,
          analyticsPort: ANALYTICS_PORT,
          analytics: [
            "# The main-stream pass needs CoreML unless main_on_cpu.",
            "main_on_cpu: true",
            "tile_fps: 1",
            "crop_fps: 5",
          ],
        }),
        camerasYaml(FAKE_PORTS),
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

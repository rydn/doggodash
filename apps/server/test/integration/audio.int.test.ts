// Phase 3 (T13): bark detection end to end with the REAL dd-daemon against the fake cameras'
// synthetic audio (tools/fake-camera/src/audio-scenes.ts). Never the real cameras, never a real
// recording. Runs with RUN_INT=1 (or full); skips, saying why, without go2rtc, ffmpeg, a built
// dd-daemon (target/release, target/debug or DD_DAEMON_BIN; run `cargo build --release -p
// dd-daemon` first), the RF-DETR model or the dog photo. Real YAMNet: audio-yamnet.int.test.ts.
// Both cameras play the BARK_SCENE marker bursts (bout A of 6 while the dog rests in view of
// fake-1, bout B of 3 while it is absent), the daemon runs the tone tagger. Per 44 s cycle each
// camera gets exactly 2 episodes; the two cameras hear the same bursts, so one of each pair is a
// duplicate. The audio reader rides on the recorder's go2rtc producer: no third camera session.
import { join } from "node:path";
import {
  DOG_WALK,
  dogWalkPhase,
  type FakeCamera,
  type FakePorts,
  startFakeCamera,
} from "@doggodash/fake-camera";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAreas } from "../../src/services.js";
import { tempDir } from "../helpers.js";
import {
  AUDIO_GATE_HOLD_MS,
  bout,
  CAMERAS,
  CYCLE_MS,
  camerasYaml,
  DOG_CAMERA,
  type Episode,
  MAX_SESSIONS,
  nextCycleMs,
  OTHER_CAMERA,
  pre,
  probes,
  RECORDER_TIMINGS,
  RTSP_PASS,
  RTSP_USER,
  serverYaml,
  sessionMonitor,
  sleep,
} from "./audio-scene.js";
import {
  FFMPEG,
  GO2RTC,
  RUN_INT_FULL,
  type Stack,
  startStack,
  waitFor,
  writeConfigs,
} from "./helpers.js";

// Own ports: not those of the other integration suites, the fake camera's own test,
// test/real/fake-perf.ts's (19254.., 19354.., 36984, 22196) or `pnpm dev`'s.
const FAKE_PORTS: FakePorts = {
  rtsp: 19454,
  go2rtcRtsp: 19455,
  go2rtcApi: 12884,
  control: 12885,
  onvifBase: 12920,
};
const SERVER_GO2RTC = { api: 37984, rtsp: 40054, webrtc: 40055 };
const ANALYTICS_PORT = 22296;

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
      // One cycle proves it; RUN_INT=full watches a second one (the window phase shifts 160 ms
      // per cycle, so more cycles meet more of the attribution edges).
      const cycles = RUN_INT_FULL ? 2 : 1;
      let cycleMs = nextCycleMs();
      for (let i = 0; i < cycles; i++, cycleMs += CYCLE_MS) {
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
      const A = bout("A");
      // The cycle under way when its bout A is still ahead (the previous test ends just after
      // bout B's episode closed, ~0.4 s into a cycle), else the next one.
      const current = dogWalkPhase(Date.now()).cycleStartMs;
      const cycleMs = Date.now() < current + A.startMs - 3000 ? current : nextCycleMs();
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

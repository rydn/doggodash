// P14: the whole server with the REAL dd-daemon and the real RF-DETR model against the fake
// camera's dog-walk scene (tools/fake-camera/src/scenes.ts). Never the real cameras. Runs with
// RUN_INT=1 (or full). Skips, saying why, without go2rtc, ffmpeg, a built dd-daemon
// (target/release or target/debug, or DD_DAEMON_BIN), the model (models/rfdetr-n.onnx or
// DD_MODEL_PATH) or the dog photo (fetched once into .dev-data/fixtures with a pinned sha256).
// The fake camera allows 2 RTSP sessions per camera, like the C530WS: the recorder (main) and
// the daemon (sub through go2rtc) use both, and the talk-back path must free one first.
// "dog-walk": a large dog the sub stream finds; the main-stream pass stays off (CPU EP). The
// small dog that only the main-stream tiles find is analytics-small.int.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { recordingSegments } from "@doggodash/db";
import {
  DOG_WALK,
  dogWalkAt,
  dogWalkPhase,
  type FakeCamera,
  type FakePorts,
  startFakeCamera,
} from "@doggodash/fake-camera";
import { serverDataPaths } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventAwarePolicy } from "../../src/analytics/retention-policy.js";
import { tempDir } from "../helpers.js";
import {
  CAMERA,
  camerasYaml,
  DAY_MS,
  MAX_SESSIONS,
  pre,
  probes,
  RTSP_PASS,
  RTSP_USER,
  run,
  SEGMENT_SECONDS,
  serverYaml,
  sessionMonitor,
  type Track,
} from "./analytics-scene.js";
import { FFMPEG, GO2RTC, type Stack, startStack, waitFor, writeConfigs } from "./helpers.js";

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

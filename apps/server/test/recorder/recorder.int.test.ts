// Recorder against the synthetic cameras with the real ffmpeg/ffprobe (RUN_INT=1 or full; needs
// .dev-data/bin/go2rtc and Homebrew ffmpeg). The recorder reads the fake's RTSP proxy directly
// here instead of the server's go2rtc restream; faults come from the fake's FaultController.
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { recordingSegments } from "@doggodash/db";
import { type FakeCamera, type FakePorts, startFakeCamera } from "@doggodash/fake-camera";
import type { StreamKind } from "@doggodash/shared";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRecorder, type RecorderService } from "../../src/recorder/index.js";
import { tempDir } from "../helpers.js";
import { recorderCore, waitFor } from "./helpers.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const GO2RTC = process.env["FAKE_CAMERA_GO2RTC"] ?? join(REPO_ROOT, ".dev-data", "bin", "go2rtc");
// Own ports: runs beside `pnpm dev` and the fake camera's and T15's integration tests.
const PORTS: FakePorts = {
  rtsp: 18754,
  go2rtcRtsp: 18755,
  go2rtcApi: 12184,
  control: 12185,
  onvifBase: 12220,
};

function haveGo2rtc(): boolean {
  try {
    accessSync(GO2RTC, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!haveGo2rtc())("recorder with the fake camera", () => {
  let fake: FakeCamera;
  let tmp: ReturnType<typeof tempDir>;
  let recorder: RecorderService | null = null;
  let cleanup: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    tmp = tempDir("dd-rec-int-");
    fake = await startFakeCamera({
      light: true,
      ports: PORTS,
      go2rtcBin: GO2RTC,
      runDir: join(tmp.dir, "fake"),
      log: () => {},
    });
  }, 60_000);

  afterAll(async () => {
    await fake?.stop();
    tmp?.cleanup();
  });

  afterEach(async () => {
    fake.faults.clear();
    await recorder?.stop();
    await cleanup?.();
    recorder = null;
  });

  /** Only `cameraId` records; its stream kinds map to the fake streams given. */
  async function startRecorder(
    cameraId: "fake-1" | "fake-2",
    streams: Record<StreamKind, string>,
    extra: Parameters<typeof createRecorder>[1] = {},
  ) {
    const dataDir = join(tmp.dir, `data-${Date.now()}`);
    const { deps, notified } = recorderCore(dataDir, { segment_seconds: 10 });
    const other = cameraId === "fake-1" ? "fake-2" : "fake-1";
    deps.db.sqlite.prepare("UPDATE cameras SET enabled = 0 WHERE id = ?").run(other);
    cleanup = () => deps.scheduler.stop();
    recorder = createRecorder(deps, {
      inputUrl: (_id, kind) => fake.rtspUrl(streams[kind]),
      ...extra,
    });
    await recorder.start();
    const rows = () =>
      deps.db.db
        .select()
        .from(recordingSegments)
        .where(eq(recordingSegments.cameraId, cameraId))
        .orderBy(asc(recordingSegments.startMs))
        .all();
    return { deps, notified, rows, recorder };
  }

  it("records contiguous 10 s segments from the main stream", async () => {
    const { rows, recorder: r } = await startRecorder("fake-1", {
      main: "fake-1-main",
      sub: "fake-1-sub",
    });
    await waitFor(() => r.state("fake-1").state === "recording", 20_000, "recording", 200);
    await waitFor(() => rows().length >= 3, 60_000, "three segments", 500);
    const segs = rows().slice(0, 3);
    for (const s of segs) {
      expect(s).toMatchObject({
        streamKind: "main",
        videoCodec: "h264",
        audioCodec: "aac",
        width: 1280,
        height: 720,
      });
      // Cut on 2.5 s keyframes at the clock boundary: never assume exactly 10 s.
      expect(s.durationMs).toBeGreaterThan(0);
      // Slack for a loaded machine (a late keyframe stretches a segment); the median below
      // still catches a real regression in the cut interval.
      expect(s.durationMs).toBeLessThanOrEqual(20_000);
      // The fake encodes in software and may run a little under 20 fps on a busy machine.
      expect(s.fps).toBeGreaterThan(5);
    }
    const sorted = segs.map((s) => s.durationMs).sort((a, b) => a - b);
    expect(sorted[1]).toBeLessThanOrEqual(13_000);
    expect(segs.map((s) => s.hasGap)).toEqual([false, false, false]);
    expect(Math.abs(segs[2]?.gapBeforeMs ?? 99_999)).toBeLessThanOrEqual(2000);
    expect(Math.abs(segs[1]?.gapBeforeMs ?? 99_999)).toBeLessThanOrEqual(2000);
    expect(new Set(segs.map((s) => s.runId)).size).toBe(1);
    expect(r.openFiles().size).toBe(1);
  }, 90_000);

  it("restarts the recorder when the camera freezes, leaving a gap", async () => {
    const { rows, recorder: r } = await startRecorder(
      "fake-1",
      { main: "fake-1-main", sub: "fake-1-sub" },
      { watchdogIntervalMs: 1000, stallMs: 4000, failedStartsToDegrade: 100 },
    );
    await waitFor(() => r.state("fake-1").state === "recording", 20_000, "recording", 200);
    await waitFor(() => rows().length >= 1, 40_000, "first segment", 500);
    fake.faults.inject({ camera: "fake-1", kind: "freeze", seconds: 12 });
    await waitFor(() => (r.processes()[0]?.restarts24h ?? 0) >= 1, 20_000, "watchdog restart", 200);
    await waitFor(() => rows().some((s) => s.hasGap), 60_000, "segment after the gap", 500);
    expect(r.state("fake-1").state).toBe("recording");
  }, 90_000);

  it("records the sub stream while main is refused and returns to main", async () => {
    // fake-2's sub stands in for this camera's sub, so refusing fake-1 fails main only.
    const {
      rows,
      notified,
      recorder: r,
    } = await startRecorder(
      "fake-1",
      { main: "fake-1-main", sub: "fake-2-sub" },
      {
        failedStartsToDegrade: 3,
        degradeAfterMs: 0,
        backoff: { initialMs: 200, maxMs: 1000 },
        mainProbeIntervalMs: 3000,
        tickMs: 500,
      },
    );
    fake.faults.inject({ camera: "fake-1", kind: "refuse", seconds: 120 });
    await waitFor(() => r.state("fake-1").state === "degraded", 30_000, "degraded", 200);
    expect(notified.some((n) => n.kind === "recorder_degraded")).toBe(true);
    await waitFor(() => rows().some((s) => s.streamKind === "sub"), 40_000, "sub segment", 500);
    expect(rows().find((s) => s.streamKind === "sub")).toMatchObject({ width: 640, height: 360 });

    fake.faults.clear("fake-1");
    await waitFor(() => r.state("fake-1").state === "recording", 30_000, "back on main", 200);
    expect(r.state("fake-1").stream).toBe("main");
    await waitFor(
      () => rows().some((s) => s.streamKind === "main"),
      40_000,
      "main segment again",
      500,
    );
  }, 120_000);
});

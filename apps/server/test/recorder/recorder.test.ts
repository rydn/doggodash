import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cameraStreams, recordingSegments } from "@doggodash/db";
import type { StreamKind } from "@doggodash/shared";
import { parseCameraConfig } from "@doggodash/shared";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { buildRecorderArgs, RECORDER_ENV } from "../../src/recorder/args.js";
import { parseSegmentListLine } from "../../src/recorder/csv.js";
import {
  ensureDayDirs,
  listSegmentFiles,
  newestSegmentFile,
  resolveClosedSegment,
  type SegmentFile,
  segmentStartMs,
} from "../../src/recorder/dirs.js";
import { createRecorder, type RecorderService } from "../../src/recorder/index.js";
import { recoverySweep, SegmentIndexer } from "../../src/recorder/indexer.js";
import { parseFfprobeJson, type SegmentProbe } from "../../src/recorder/probe.js";
import { isMountPoint, VOLUME_MISSING } from "../../src/recorder/volume.js";
import type { SpawnFn } from "../../src/supervisor/index.js";
import { memoryDb, silentLogger, TEST_CAMERAS_YAML, tempDir } from "../helpers.js";
import { recorderCore, waitFor } from "./helpers.js";

const FAKE_FFMPEG = fileURLToPath(new URL("./fixtures/fake-ffmpeg.mjs", import.meta.url));

describe("buildRecorderArgs", () => {
  it("matches the golden argument list", () => {
    const args = buildRecorderArgs({
      inputUrl: "rtsp://127.0.0.1:8554/garden-1_main",
      cameraDir: "/rec/garden-1",
      segmentSeconds: 60,
      audioBitrateKbps: 64,
      audioSampleRate: 16000,
    });
    expect(args.join(" ")).toBe(
      "-hide_banner -nostdin -loglevel warning -nostats " +
        "-rtsp_transport tcp -timeout 5000000 -fflags +genpts " +
        "-i rtsp://127.0.0.1:8554/garden-1_main " +
        "-map 0:v:0 -map 0:a:0? -c:v copy -c:a aac -b:a 64k -ar 16000 -ac 1 " +
        "-f segment -segment_time 60 -segment_atclocktime 1 -reset_timestamps 1 " +
        "-segment_format mp4 -segment_format_options movflags=+frag_keyframe+empty_moov+default_base_moof:flush_packets=1 " +
        "-strftime 1 -segment_list pipe:1 -segment_list_type csv " +
        "/rec/garden-1/%Y-%m-%d/%H-%M-%S.mp4",
    );
  });

  it("runs ffmpeg with TZ=UTC so file names are UTC", () => {
    expect(RECORDER_ENV).toEqual({ TZ: "UTC" });
  });
});

describe("parseSegmentListLine", () => {
  it("parses plain and quoted lines", () => {
    expect(parseSegmentListLine("12-00-00.mp4,0.000000,60.100000")).toEqual({
      file: "12-00-00.mp4",
      startS: 0,
      endS: 60.1,
    });
    expect(parseSegmentListLine('"a,""b"".mp4",1.5,2.5\r')).toEqual({
      file: 'a,"b".mp4',
      startS: 1.5,
      endS: 2.5,
    });
  });

  it("rejects anything else", () => {
    for (const bad of ["", "x.mp4", "x.mp4,1", "x.mp4,a,b", ",1,2", '"x.mp4,1,2', "x,1,2,3"]) {
      expect(parseSegmentListLine(bad)).toBeNull();
    }
  });
});

describe("recording layout", () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir("dd-rec-dirs-");
  });
  afterEach(() => tmp.cleanup());

  it("reads the UTC start from day dir and file name", () => {
    expect(segmentStartMs("2026-12-03", "23-59-58.mp4")).toBe(Date.UTC(2026, 11, 3, 23, 59, 58));
    expect(segmentStartMs("2026-02-31", "00-00-00.mp4")).toBeNull();
    expect(segmentStartMs("2026-12-03", "24-00-00.mp4")).toBeNull();
    expect(segmentStartMs("2026-12-03", "12-00-00.mkv")).toBeNull();
  });

  it("creates today's and tomorrow's dir and finds a closed segment across midnight", () => {
    const cam = join(tmp.dir, "fake-1");
    const now = Date.UTC(2026, 11, 4, 0, 0, 30);
    ensureDayDirs(cam, now);
    expect(existsSync(join(cam, "2026-12-04"))).toBe(true);
    expect(existsSync(join(cam, "2026-12-05"))).toBe(true);
    mkdirSync(join(cam, "2026-12-03"));
    writeFileSync(join(cam, "2026-12-03", "23-59-30.mp4"), "x");
    writeFileSync(join(cam, "2026-12-04", "00-00-29.mp4"), "x");
    expect(resolveClosedSegment("fake-1", cam, "23-59-30.mp4", now)?.rel).toBe(
      "fake-1/2026-12-03/23-59-30.mp4",
    );
    expect(resolveClosedSegment("fake-1", cam, "00-00-29.mp4", now)?.startMs).toBe(
      Date.UTC(2026, 11, 4, 0, 0, 29),
    );
    expect(resolveClosedSegment("fake-1", cam, "01-00-00.mp4", now)).toBeNull();
    expect(listSegmentFiles("fake-1", cam).map((f) => f.rel)).toEqual([
      "fake-1/2026-12-03/23-59-30.mp4",
      "fake-1/2026-12-04/00-00-29.mp4",
    ]);
    expect(newestSegmentFile("fake-1", cam, now)?.file).toBe("00-00-29.mp4");
  });
});

describe("parseFfprobeJson", () => {
  it("takes duration from the format and fps from avg_frame_rate when nb_frames is missing", () => {
    const probe = parseFfprobeJson(
      {
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            width: 2880,
            height: 1620,
            avg_frame_rate: "20/1",
          },
          { codec_type: "audio", codec_name: "aac", sample_rate: "16000" },
        ],
        format: { duration: "60.120000", size: "12345678" },
      },
      1,
    );
    expect(probe).toEqual({
      durationMs: 60120,
      bytes: 12345678,
      videoCodec: "h264",
      audioCodec: "aac",
      audioRate: 16000,
      width: 2880,
      height: 1620,
      fps: 20,
    });
  });

  it("prefers nb_frames / duration and rejects files without video or duration", () => {
    const probe = parseFfprobeJson(
      {
        streams: [{ codec_type: "video", codec_name: "h264", nb_frames: "1199" }],
        format: { duration: "60" },
      },
      42,
    );
    expect(probe?.fps).toBe(19.98);
    expect(probe?.bytes).toBe(42);
    expect(probe?.audioCodec).toBeNull();
    expect(parseFfprobeJson({ streams: [{ codec_type: "audio" }], format: {} }, 1)).toBeNull();
    expect(parseFfprobeJson({ streams: [{ codec_type: "video" }], format: {} }, 1)).toBeNull();
    expect(parseFfprobeJson(null, 1)).toBeNull();
  });
});

function fakeProbe(durationMs: number, height = 1620): SegmentProbe {
  return {
    durationMs,
    bytes: 1000,
    videoCodec: "h264",
    audioCodec: "aac",
    audioRate: 16000,
    width: height === 1620 ? 2880 : 640,
    height,
    fps: 20,
  };
}

function seg(day: string, file: string, cameraId = "fake-1"): SegmentFile {
  const startMs = segmentStartMs(day, file);
  if (startMs === null) throw new Error("bad name");
  return {
    day,
    file,
    abs: `/x/${cameraId}/${day}/${file}`,
    rel: `${cameraId}/${day}/${file}`,
    startMs,
  };
}

function dbWithCameras() {
  const db = memoryDb();
  reconcileCameras(db.db, parseCameraConfig(TEST_CAMERAS_YAML), Date.now());
  return db;
}

describe("SegmentIndexer", () => {
  it("indexes idempotently and computes gaps, fixing the next one on out-of-order inserts", async () => {
    const db = dbWithCameras();
    const durations = new Map<string, number>([
      ["/x/fake-1/2026-12-04/10-00-00.mp4", 60_500],
      ["/x/fake-1/2026-12-04/10-01-00.mp4", 60_000],
      ["/x/fake-1/2026-12-04/10-02-00.mp4", 59_000],
      ["/x/fake-1/2026-12-04/10-10-00.mp4", 60_000],
    ]);
    const indexer = new SegmentIndexer({
      db: db.db,
      probe: async (abs) => {
        const d = durations.get(abs);
        return d === undefined ? null : fakeProbe(d);
      },
      now: () => 1,
    });
    const index = (file: string, kind: StreamKind = "main") =>
      indexer.index({
        cameraId: "fake-1",
        file: seg("2026-12-04", file),
        runId: "r1",
        streamKind: kind,
      });

    const first = await index("10-00-00.mp4");
    expect(first).toMatchObject({
      status: "indexed",
      segment: { hasGap: false, gapBeforeMs: null },
    });
    expect(await index("10-00-00.mp4")).toEqual({ status: "exists" });
    // 10:01:00 - (10:00:00 + 60.5 s) = -500 ms: contiguous (an overlap is a gap of 0).
    expect(await index("10-01-00.mp4")).toMatchObject({
      segment: { hasGap: false, gapBeforeMs: 0 },
    });
    // 10:10:00 after 10:02:00 is missing: gap against 10:01:00's end (8 min).
    expect(await index("10-10-00.mp4")).toMatchObject({
      segment: { hasGap: true, gapBeforeMs: 480_000 },
    });
    // The missing one arrives (recovery): it is contiguous, and 10:10's gap shrinks.
    expect(await index("10-02-00.mp4", "sub")).toMatchObject({
      segment: { hasGap: false, gapBeforeMs: 0, streamKind: "sub" },
    });
    expect(await index("10-09-00.mp4")).toEqual({ status: "unreadable" });

    const rows = db.db
      .select()
      .from(recordingSegments)
      .orderBy(asc(recordingSegments.startMs))
      .all();
    expect(rows.map((r) => [r.path, r.endMs - r.startMs, r.hasGap, r.gapBeforeMs])).toEqual([
      ["fake-1/2026-12-04/10-00-00.mp4", 60_500, false, null],
      ["fake-1/2026-12-04/10-01-00.mp4", 60_000, false, 0],
      ["fake-1/2026-12-04/10-02-00.mp4", 59_000, false, 0],
      ["fake-1/2026-12-04/10-10-00.mp4", 60_000, true, 421_000],
    ]);
    expect(rows[0]).toMatchObject({ width: 2880, height: 1620, fps: 20, runId: "r1", bytes: 1000 });
    expect(indexer.lastEndMs("fake-1")).toBe(rows[3]?.endMs);
    const streams = db.db.select().from(cameraStreams).all();
    expect(streams.find((r) => r.cameraId === "fake-1" && r.kind === "main")).toMatchObject({
      videoCodec: "h264",
      width: 2880,
      height: 1620,
      fps: 20,
      audioCodec: "aac",
      audioRate: 16000,
    });
    expect(streams.find((r) => r.cameraId === "fake-2" && r.kind === "main")?.width).toBeNull();
    db.sqlite.close();
  });
});

describe("SegmentIndexer first segment of a run", () => {
  it("pulls the first segment back when its successor of the same run overlaps it", async () => {
    const db = dbWithCameras();
    // ffmpeg buffered ~4 s while probing: the first file is named 10:00:06 but holds 10 s.
    const durations = new Map<string, number>([
      ["/x/fake-1/2026-12-04/09-00-00.mp4", 10_000],
      ["/x/fake-1/2026-12-04/10-00-06.mp4", 10_048],
      ["/x/fake-1/2026-12-04/10-00-12.mp4", 10_000],
    ]);
    const indexer = new SegmentIndexer({
      db: db.db,
      probe: async (abs) => fakeProbe(durations.get(abs) ?? 0),
      now: () => 1,
    });
    const index = (file: string, runId: string) =>
      indexer.index({
        cameraId: "fake-1",
        file: seg("2026-12-04", file),
        runId,
        streamKind: "main",
      });
    await index("09-00-00.mp4", "old-run");
    await index("10-00-06.mp4", "run");
    expect(await index("10-00-12.mp4", "run")).toMatchObject({
      segment: { gapBeforeMs: 0, hasGap: false },
    });
    const rows = db.db
      .select()
      .from(recordingSegments)
      .orderBy(asc(recordingSegments.startMs))
      .all();
    const t = (h: number, m: number, s: number) => Date.UTC(2026, 11, 4, h, m, s);
    expect(rows.map((r) => [r.startMs, r.endMs, r.hasGap])).toEqual([
      [t(9, 0, 0), t(9, 0, 10), false],
      [t(10, 0, 12) - 10_048, t(10, 0, 12), true],
      [t(10, 0, 12), t(10, 0, 22), false],
    ]);
    expect(rows[1]?.gapBeforeMs).toBe(t(10, 0, 12) - 10_048 - t(9, 0, 10));
    db.sqlite.close();
  });
});

describe("recoverySweep", () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir("dd-rec-sweep-");
  });
  afterEach(() => tmp.cleanup());

  it("indexes unknown closed files, deletes tiny unreadable ones, quarantines big ones", async () => {
    const db = dbWithCameras();
    const cam = join(tmp.dir, "fake-1");
    const day = join(cam, "2026-12-04");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, "10-00-00.mp4"), "good"); // indexed by the sweep
    writeFileSync(join(day, "10-01-00.mp4"), "good"); // already indexed
    writeFileSync(join(day, "10-02-00.mp4"), "bad"); // tiny + unreadable: deleted
    writeFileSync(join(day, "10-03-00.mp4"), `bad${"x".repeat(5000)}`); // quarantined
    writeFileSync(join(day, "10-04-00.mp4"), "good"); // open: untouched
    writeFileSync(join(day, "notes.txt"), "ignored");
    const indexer = new SegmentIndexer({
      db: db.db,
      probe: async (abs) =>
        readFileSync(abs, "utf8").startsWith("good") ? fakeProbe(60_000, 360) : null,
      now: () => 1,
    });
    await indexer.index({
      cameraId: "fake-1",
      file: { ...seg("2026-12-04", "10-01-00.mp4"), abs: join(day, "10-01-00.mp4") },
      runId: "old",
      streamKind: "main",
    });
    const indexed: string[] = [];
    const result = await recoverySweep({
      cameraId: "fake-1",
      cameraDir: cam,
      recordingsDir: tmp.dir,
      indexer,
      log: silentLogger(),
      isOpen: (f) => f.file === "10-04-00.mp4",
      runFor: () => null,
      onIndexed: (s) => indexed.push(s.path),
    });
    expect(result).toEqual({ indexed: 1, deleted: 1, quarantined: 1 });
    expect(indexed).toEqual(["fake-1/2026-12-04/10-00-00.mp4"]);
    expect(existsSync(join(day, "10-02-00.mp4"))).toBe(false);
    expect(existsSync(join(day, "10-03-00.mp4"))).toBe(false);
    expect(existsSync(join(tmp.dir, "_quarantine", "fake-1", "2026-12-04", "10-03-00.mp4"))).toBe(
      true,
    );
    expect(existsSync(join(day, "10-04-00.mp4"))).toBe(true);
    const recovered = db.db
      .select()
      .from(recordingSegments)
      .all()
      .find((r) => r.runId !== "old");
    // Unknown run: stream kind guessed from the height (640x360 is the sub stream).
    expect(recovered).toMatchObject({ streamKind: "sub", path: "fake-1/2026-12-04/10-00-00.mp4" });
    expect(recovered?.runId.startsWith("recovered-")).toBe(true);
    db.sqlite.close();
  });
});

describe("isMountPoint", () => {
  it("is false for a missing path and for a plain directory", () => {
    const tmp = tempDir("dd-rec-mount-");
    expect(isMountPoint(join(tmp.dir, "missing"))).toBe(false);
    expect(isMountPoint(tmp.dir)).toBe(false);
    tmp.cleanup();
  });

  it("is true for the root and for /dev (devfs)", () => {
    expect(isMountPoint("/")).toBe(true);
    if (existsSync("/dev")) expect(isMountPoint("/dev")).toBe(true);
  });
});

// The service, driven by test/recorder/fixtures/fake-ffmpeg.mjs: inputs are control files.
describe("createRecorder with a fake ffmpeg", () => {
  let tmp: ReturnType<typeof tempDir>;
  let recorder: RecorderService | null = null;
  let stopScheduler: (() => Promise<void>) | null = null;
  const spawned: string[] = [];
  const fakeSpawn: SpawnFn = (_command, args, options) => {
    spawned.push(args[args.indexOf("-i") + 1] ?? "");
    return nodeSpawn(process.execPath, [FAKE_FFMPEG, ...args], options);
  };
  const control = (dir: string, cameraId: string, kind: StreamKind, mode: string) =>
    writeFileSync(join(dir, `${cameraId}-${kind}.json`), JSON.stringify({ mode, segmentMs: 1200 }));
  const fast = (dir: string) => ({
    spawn: fakeSpawn,
    inputUrl: (cameraId: string, kind: StreamKind) => join(dir, `${cameraId}-${kind}`),
    probeFile: async (abs: string) => (existsSync(abs) ? fakeProbe(1200) : null),
    watchdogIntervalMs: 100,
    stallMs: 600,
    failedStartsToDegrade: 3,
    degradeAfterMs: 0,
    noSegmentMs: 60_000,
    mainProbeIntervalMs: 300,
    stopTimeoutMs: 1000,
    tickMs: 100,
    volumeCheckMs: 100,
    backoff: { initialMs: 50, maxMs: 100, jitter: 0 },
  });

  beforeEach(() => {
    tmp = tempDir("dd-rec-svc-");
    spawned.length = 0;
  });
  afterEach(async () => {
    await recorder?.stop();
    await stopScheduler?.();
    recorder = null;
    tmp.cleanup();
  });

  it("refuses to record while the recordings volume is missing, and starts when it is back", async () => {
    const mount = join(tmp.dir, "volume");
    const recDir = join(mount, "recordings");
    const { deps, notified } = recorderCore(tmp.dir, { require_mount: mount, dir: recDir });
    stopScheduler = () => deps.scheduler.stop();
    // Only fake-1 records.
    deps.db.sqlite.prepare("UPDATE cameras SET enabled = 0 WHERE id = 'fake-2'").run();
    let mounted = false;
    control(tmp.dir, "fake-1", "main", "ok");
    recorder = createRecorder(deps, { ...fast(tmp.dir), isMountPoint: () => mounted });
    await recorder.start();

    expect(recorder.status()).toEqual({ name: "recorder", state: "error", detail: VOLUME_MISSING });
    expect(recorder.state("fake-1")).toMatchObject({ state: "error", lastError: VOLUME_MISSING });
    expect(notified.map((n) => n.kind)).toEqual(["volume_missing"]);
    await new Promise((r) => setTimeout(r, 300));
    expect(spawned).toEqual([]);
    expect(existsSync(recDir)).toBe(false); // never created on the internal disk

    mounted = true;
    await waitFor(() => recorder?.state("fake-1").state === "recording", 3000, "recording");
    expect(existsSync(join(recDir, "fake-1"))).toBe(true);
    expect(recorder.state("fake-2").state).toBe("stopped");
  });

  it("indexes closed segments, reports the open file and indexes the last one on stop", async () => {
    const { deps } = recorderCore(tmp.dir);
    stopScheduler = () => deps.scheduler.stop();
    deps.db.sqlite.prepare("UPDATE cameras SET enabled = 0 WHERE id = 'fake-2'").run();
    control(tmp.dir, "fake-1", "main", "ok");
    const events: string[] = [];
    deps.events.subscribe((e) => events.push(e.type));
    recorder = createRecorder(deps, fast(tmp.dir));
    await recorder.start();
    await waitFor(() => recorder?.state("fake-1").state === "recording", 3000, "recording");
    const count = () => deps.db.db.select().from(recordingSegments).all().length;
    await waitFor(() => count() >= 2, 5000, "two segments");
    const open = [...recorder.openFiles()];
    expect(open).toHaveLength(1);
    const rows = deps.db.db.select().from(recordingSegments).all();
    expect(rows.every((r) => r.streamKind === "main" && !r.hasGap)).toBe(true);
    expect(rows.map((r) => join(deps.config.recordings.dir, r.path))).not.toContain(open[0]);
    expect(new Set(rows.map((r) => r.runId)).size).toBe(1);
    expect(recorder.state("fake-1").lastSegmentEndMs).toBe(Math.max(...rows.map((r) => r.endMs)));
    expect(events).toContain("segment.indexed");
    expect(events).toContain("recorder.state");

    await recorder.stopCamera("fake-1");
    const after = deps.db.db.select().from(recordingSegments).all();
    expect(after.map((r) => join(deps.config.recordings.dir, r.path))).toContain(open[0]);
    expect(recorder.state("fake-1").state).toBe("stopped");
    expect(recorder.openFiles().size).toBe(0);
  });

  it("holds the ffmpeg respawn until go2rtc is running again", async () => {
    const { deps } = recorderCore(tmp.dir);
    stopScheduler = () => deps.scheduler.stop();
    deps.db.sqlite.prepare("UPDATE cameras SET enabled = 0 WHERE id = 'fake-2'").run();
    let go2rtcState: "backoff" | "running" = "backoff";
    const go2rtc = {
      ...deps.go2rtc,
      processStatus: () => ({ ...deps.go2rtc.processStatus(), state: go2rtcState }),
    };
    control(tmp.dir, "fake-1", "main", "fail");
    recorder = createRecorder(
      { ...deps, go2rtc },
      { ...fast(tmp.dir), failedStartsToDegrade: 100 },
    );
    await recorder.start();
    await waitFor(() => spawned.length >= 1, 3000, "first spawn");
    await new Promise((r) => setTimeout(r, 600)); // many backoff periods
    expect(spawned).toHaveLength(1);
    go2rtcState = "running";
    await waitFor(() => spawned.length >= 2, 3000, "respawn once go2rtc runs");
  });

  it("restarts a recorder whose file stops growing (watchdog)", async () => {
    const { deps } = recorderCore(tmp.dir);
    stopScheduler = () => deps.scheduler.stop();
    deps.db.sqlite.prepare("UPDATE cameras SET enabled = 0 WHERE id = 'fake-2'").run();
    control(tmp.dir, "fake-1", "main", "freeze");
    recorder = createRecorder(deps, { ...fast(tmp.dir), failedStartsToDegrade: 100 });
    await recorder.start();
    await waitFor(() => (recorder?.processes()[0]?.restarts24h ?? 0) >= 2, 5000, "restarts");
    control(tmp.dir, "fake-1", "main", "ok");
    await waitFor(
      () => deps.db.db.select().from(recordingSegments).all().length >= 1,
      8000,
      "segment after the stall",
    );
  });

  it("restarts ffmpeg when the input is lost even though its file keeps growing", async () => {
    const { deps } = recorderCore(tmp.dir);
    stopScheduler = () => deps.scheduler.stop();
    deps.db.sqlite.prepare("UPDATE cameras SET enabled = 0 WHERE id = 'fake-2'").run();
    control(tmp.dir, "fake-1", "main", "lost");
    // The watchdog would never fire here: the file grows. Only stderr shows the lost input.
    recorder = createRecorder(deps, {
      ...fast(tmp.dir),
      stallMs: 60_000,
      failedStartsToDegrade: 100,
    });
    await recorder.start();
    await waitFor(() => spawned.length >= 2, 3000, "restart on the lost input");
    expect(recorder.processes()[0]?.restarts24h ?? 0).toBeGreaterThanOrEqual(1);
    control(tmp.dir, "fake-1", "main", "ok");
    await waitFor(
      () => deps.db.db.select().from(recordingSegments).all().length >= 1,
      8000,
      "segment after the restart",
    );
  });

  it("does not degrade on failed starts shorter than degradeAfterMs (a camera blip)", async () => {
    const { deps, notified } = recorderCore(tmp.dir);
    stopScheduler = () => deps.scheduler.stop();
    deps.db.sqlite.prepare("UPDATE cameras SET enabled = 0 WHERE id = 'fake-2'").run();
    control(tmp.dir, "fake-1", "main", "fail");
    recorder = createRecorder(deps, { ...fast(tmp.dir), degradeAfterMs: 60_000 });
    await recorder.start();
    await waitFor(() => spawned.length >= 6, 5000, "many failed starts");
    expect(recorder.state("fake-1").stream).toBe("main");
    expect(notified.some((n) => n.kind === "recorder_degraded")).toBe(false);
  });

  it("switches to the sub stream after failed starts and back when main answers", async () => {
    const { deps, notified } = recorderCore(tmp.dir);
    stopScheduler = () => deps.scheduler.stop();
    deps.db.sqlite.prepare("UPDATE cameras SET enabled = 0 WHERE id = 'fake-2'").run();
    control(tmp.dir, "fake-1", "main", "fail");
    control(tmp.dir, "fake-1", "sub", "ok");
    let mainUp = false;
    recorder = createRecorder(deps, { ...fast(tmp.dir), probeStream: async () => mainUp });
    await recorder.start();

    await waitFor(() => recorder?.state("fake-1").state === "degraded", 5000, "degraded");
    expect(recorder.state("fake-1").stream).toBe("sub");
    expect(recorder.status().state).toBe("degraded");
    expect(notified.map((n) => [n.kind, n.cameraId])).toEqual([["recorder_degraded", "fake-1"]]);
    expect(notified[0]?.body).not.toMatch(/rtsp|127\.0\.0\.1/);
    await waitFor(
      () =>
        deps.db.db
          .select()
          .from(recordingSegments)
          .all()
          .some((r) => r.streamKind === "sub"),
      5000,
      "a sub segment",
    );

    control(tmp.dir, "fake-1", "main", "ok");
    mainUp = true;
    await waitFor(() => recorder?.state("fake-1").state === "recording", 5000, "back on main");
    expect(recorder.state("fake-1").stream).toBe("main");
    await waitFor(
      () =>
        deps.db.db
          .select()
          .from(recordingSegments)
          .all()
          .some((r) => r.streamKind === "main"),
      5000,
      "a main segment",
    );
    expect(spawned.filter((s) => s.endsWith("-sub")).length).toBeGreaterThan(0);
  });
});

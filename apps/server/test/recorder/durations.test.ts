// Segment durations are never taken on trust: a resumed RTSP session makes ffmpeg write audio
// timestamps 14 h ahead, which stretches the container duration (task #54).
import { execFile } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { recordingSegments } from "@doggodash/db";
import { parseCameraConfig } from "@doggodash/shared";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { type SegmentFile, segmentStartMs } from "../../src/recorder/dirs.js";
import {
  MAX_RUN_START_SHIFT_MS,
  maxSegmentMs,
  SegmentIndexer,
} from "../../src/recorder/indexer.js";
import { ffprobeFile, parseFfprobeJson, type SegmentProbe } from "../../src/recorder/probe.js";
import { memoryDb, silentLogger, TEST_CAMERAS_YAML, tempDir } from "../helpers.js";

const DAY = "2026-12-04";
const t = (h: number, m: number, s: number) => Date.UTC(2026, 11, 4, h, m, s);

function seg(file: string, dir = "/x"): SegmentFile {
  const startMs = segmentStartMs(DAY, file);
  if (startMs === null) throw new Error("bad name");
  return { day: DAY, file, abs: join(dir, file), rel: `fake-1/${DAY}/${file}`, startMs };
}

function probe(durationMs: number, containerDurationMs?: number): SegmentProbe {
  return {
    durationMs,
    ...(containerDurationMs !== undefined ? { containerDurationMs } : {}),
    bytes: 1000,
    videoCodec: "h264",
    audioCodec: "aac",
    audioRate: 16000,
    width: 1280,
    height: 720,
    fps: 20,
  };
}

function setup(probes: Map<string, SegmentProbe>, maxDurationMs = maxSegmentMs(10)) {
  const db = memoryDb();
  reconcileCameras(db.db, parseCameraConfig(TEST_CAMERAS_YAML), Date.now());
  const indexer = new SegmentIndexer({
    db: db.db,
    probe: async (abs) => probes.get(abs) ?? null,
    now: () => 1,
    maxDurationMs,
    log: silentLogger(),
  });
  const index = (file: string, runId = "run") =>
    indexer.index({ cameraId: "fake-1", file: seg(file), runId, streamKind: "main" });
  const rows = () =>
    db.db.select().from(recordingSegments).orderBy(asc(recordingSegments.startMs)).all();
  return { db, index, rows };
}

describe("parseFfprobeJson duration", () => {
  it("takes the video stream's duration when audio timestamps jumped", () => {
    const p = parseFfprobeJson(
      {
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            duration: "10.000000",
            avg_frame_rate: "20/1",
          },
          { codec_type: "audio", codec_name: "aac", duration: "52032.931500" },
        ],
        format: { duration: "52032.931500", size: "1900000" },
      },
      1,
    );
    expect(p).toMatchObject({ durationMs: 10_000, containerDurationMs: 52_032_932, fps: 20 });
  });

  it("reports no container duration when it agrees with the video", () => {
    const p = parseFfprobeJson(
      {
        streams: [{ codec_type: "video", duration: "60.0" }],
        format: { duration: "60.4" },
      },
      1,
    );
    expect(p?.durationMs).toBe(60_000);
    expect(p).not.toHaveProperty("containerDurationMs");
  });
});

describe("SegmentIndexer with implausible durations", () => {
  it("indexes {video 10 s, audio 52032.9 s} as 10 s and leaves the previous row alone", async () => {
    const { db, index, rows } = setup(
      new Map([
        ["/x/10-00-00.mp4", probe(10_000)],
        ["/x/10-00-10.mp4", probe(10_000, 52_032_932)],
      ]),
    );
    await index("10-00-00.mp4");
    expect(await index("10-00-10.mp4")).toMatchObject({
      status: "indexed",
      segment: { startMs: t(10, 0, 10), endMs: t(10, 0, 20), hasGap: false, gapBeforeMs: 0 },
    });
    expect(rows().map((r) => [r.startMs, r.endMs, r.durationMs])).toEqual([
      [t(10, 0, 0), t(10, 0, 10), 10_000],
      [t(10, 0, 10), t(10, 0, 20), 10_000],
    ]);
    db.sqlite.close();
  });

  it("clamps a duration with no video duration to the configured bound", async () => {
    const { db, index, rows } = setup(new Map([["/x/10-00-00.mp4", probe(52_032_932)]]));
    await index("10-00-00.mp4");
    expect(rows()[0]?.durationMs).toBe(maxSegmentMs(10));
    expect(rows()[0]?.endMs).toBe(t(10, 0, 0) + maxSegmentMs(10));
    db.sqlite.close();
  });

  it("never moves an earlier row by more than MAX_RUN_START_SHIFT_MS and never stores a negative gap", async () => {
    // Unbounded indexer: a bad 14 h row of the run is already in the database.
    const { db, index, rows } = setup(
      new Map([
        ["/x/09-00-00.mp4", probe(10_000)],
        ["/x/10-00-00.mp4", probe(52_032_932)],
        ["/x/10-00-10.mp4", probe(10_000)],
      ]),
      Number.POSITIVE_INFINITY,
    );
    await index("09-00-00.mp4", "old");
    await index("10-00-00.mp4");
    await index("10-00-10.mp4");
    const r = rows();
    expect(r.map((x) => [x.startMs, x.endMs])).toEqual([
      [t(9, 0, 0), t(9, 0, 10)],
      // Cut at its successor's start instead of being pulled 14 h into the past.
      [t(10, 0, 0), t(10, 0, 10)],
      [t(10, 0, 10), t(10, 0, 20)],
    ]);
    expect(r.every((x) => x.gapBeforeMs === null || x.gapBeforeMs >= 0)).toBe(true);
    expect(r[2]?.gapBeforeMs).toBe(0);
    db.sqlite.close();
  });

  it("still pulls a run's first segment back by its probe backlog (within the bound)", async () => {
    const { db, index, rows } = setup(
      new Map([
        ["/x/10-00-06.mp4", probe(10_000)],
        ["/x/10-00-12.mp4", probe(10_000)],
      ]),
    );
    await index("10-00-06.mp4");
    await index("10-00-12.mp4");
    const first = rows()[0];
    expect(first?.endMs).toBe(t(10, 0, 12));
    expect(t(10, 0, 6) - (first?.startMs ?? 0)).toBe(4000);
    expect(4000).toBeLessThanOrEqual(MAX_RUN_START_SHIFT_MS);
    db.sqlite.close();
  });

  it("cuts a recovered segment that runs far into the next indexed one", async () => {
    const { db, index, rows } = setup(
      new Map([
        ["/x/10-00-10.mp4", probe(10_000)],
        ["/x/10-00-00.mp4", probe(24_000)],
      ]),
    );
    await index("10-00-10.mp4", "a");
    await index("10-00-00.mp4", "recovered");
    expect(rows().map((r) => [r.startMs, r.endMs, r.gapBeforeMs])).toEqual([
      [t(10, 0, 0), t(10, 0, 10), null],
      [t(10, 0, 10), t(10, 0, 20), 0],
    ]);
    db.sqlite.close();
  });
});

const FFMPEG = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p));
const FFPROBE = FFMPEG?.replace(/ffmpeg$/, "ffprobe");

describe.skipIf(!FFMPEG || !FFPROBE || !existsSync(FFPROBE))(
  "a crafted fMP4 with an audio jump",
  () => {
    let tmp: ReturnType<typeof tempDir>;
    beforeEach(() => {
      tmp = tempDir("dd-durations-");
    });
    afterEach(() => tmp.cleanup());

    it("probes and indexes as the 10 s of video it holds", async () => {
      const file = seg("10-00-10.mp4", tmp.dir);
      // 10 s of video and audio; from 5 s on the audio timestamps are 52000 s ahead, as after a
      // resumed RTSP session. Same muxer flags as the recorder.
      await promisify(execFile)(FFMPEG as string, [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=20:duration=10",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=16000:duration=10",
        "-af",
        "asetpts='if(gte(T,5),PTS+52000/TB,PTS)'",
        "-c:v",
        "libx264",
        "-bf",
        "0",
        "-g",
        "50",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-ar",
        "16000",
        "-ac",
        "1",
        "-f",
        "mp4",
        "-movflags",
        "+frag_keyframe+empty_moov+default_base_moof",
        file.abs,
      ]);
      const probed = await ffprobeFile(FFPROBE as string)(file.abs);
      expect(probed?.durationMs).toBeGreaterThan(9_500);
      expect(probed?.durationMs).toBeLessThan(10_500);
      expect(probed?.containerDurationMs).toBeGreaterThan(50_000_000);

      const db = memoryDb();
      reconcileCameras(db.db, parseCameraConfig(TEST_CAMERAS_YAML), Date.now());
      const indexer = new SegmentIndexer({
        db: db.db,
        probe: ffprobeFile(FFPROBE as string),
        now: () => 1,
        maxDurationMs: maxSegmentMs(10),
        log: silentLogger(),
      });
      const prevFile = { ...seg("10-00-00.mp4", tmp.dir), rel: `fake-1/${DAY}/10-00-00.mp4` };
      copyFileSync(file.abs, prevFile.abs);
      await indexer.index({ cameraId: "fake-1", file: prevFile, runId: "run", streamKind: "main" });
      const before = db.db.select().from(recordingSegments).all()[0];
      const out = await indexer.index({
        cameraId: "fake-1",
        file,
        runId: "run",
        streamKind: "main",
      });
      expect(out.status).toBe("indexed");
      const rows = db.db
        .select()
        .from(recordingSegments)
        .orderBy(asc(recordingSegments.startMs))
        .all();
      expect(rows[0]?.startMs).toBe(before?.startMs);
      expect(rows[0]?.startMs).toBe(t(10, 0, 0));
      for (const r of rows) expect(r.endMs - r.startMs).toBeLessThan(10_500);
      expect(rows.every((r) => (r.gapBeforeMs ?? 0) >= 0)).toBe(true);
      db.sqlite.close();
    }, 30_000);
  },
);

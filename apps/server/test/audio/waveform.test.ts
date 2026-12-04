import { recordingSegments } from "@doggodash/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { audioSegmentsInRange, decodeArgs, WaveformService } from "../../src/audio/waveform.js";
import { type AudioApp, audioApp, insertToneSegment, T0 } from "./fixtures.js";

describe("waveform", () => {
  let t: AudioApp;
  beforeEach(async () => {
    t = await audioApp();
  });
  afterEach(async () => {
    await t.close();
  });

  it("builds ffmpeg arguments from numbers and the file only", () => {
    const args = decodeArgs("/rec/a.mp4", 1500, 2000, 8000);
    expect(args).toEqual([
      "-hide_banner",
      "-nostdin",
      "-loglevel",
      "error",
      "-ss",
      "1.500",
      "-t",
      "2.000",
      "-i",
      "/rec/a.mp4",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "8000",
      "-f",
      "s16le",
      "pipe:1",
    ]);
  });

  it("decodes a synthetic recording into 100 ms peaks, -1 where nothing was recorded", async () => {
    insertToneSegment(t.services, T0 + 1000, 3);
    const res = await t.get(`/api/audio/cameras/fake-1/waveform?from=${T0}&to=${T0 + 6000}`);
    expect(res.statusCode).toBe(200);
    const wf = res.json();
    expect(wf).toMatchObject({ bucketMs: 100, firstMs: T0 });
    expect(wf.peaks).toHaveLength(60);
    expect(wf.peaks.slice(0, 8).every((p: number) => p === -1)).toBe(true);
    expect(wf.peaks.slice(14, 36).every((p: number) => p > 20)).toBe(true);
    expect(wf.peaks.slice(45).every((p: number) => p === -1)).toBe(true);
  });

  it("serves a repeat from the cache and a request with no audio as all -1", async () => {
    let runs = 0;
    const service = new WaveformService({
      ffmpeg: "ffmpeg",
      recordingsDir: t.services.config.recordings.dir,
      run: async (_f, _a, _s, onData) => {
        runs += 1;
        onData(Buffer.alloc(16_000));
      },
    });
    insertToneSegment(t.services, T0, 2);
    const db = t.services.db.db;
    const first = await service.waveform(db, "fake-1", T0, T0 + 1000);
    const second = await service.waveform(db, "fake-1", T0, T0 + 1000);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(runs).toBe(1);
    const empty = await service.waveform(db, "fake-1", T0 + 3_600_000, T0 + 3_601_000);
    expect(empty.waveform.peaks.every((p) => p === -1)).toBe(true);
  });

  it("answers 503 when the decoder fails or times out, and rejects long ranges", async () => {
    const long = await t.get(`/api/audio/cameras/fake-1/waveform?from=${T0}&to=${T0 + 3_600_001}`);
    expect(long.statusCode).toBe(400);
    const service = new WaveformService({
      ffmpeg: "ffmpeg",
      recordingsDir: t.services.config.recordings.dir,
      timeoutMs: 20,
      run: (_f, _a, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("x")))),
    });
    insertToneSegment(t.services, T0, 2);
    await expect(service.waveform(t.services.db.db, "fake-1", T0, T0 + 1000)).rejects.toMatchObject(
      {
        statusCode: 503,
      },
    );
  });

  it("uses the sub stream wherever no main segment covers the time", async () => {
    const db = t.services.db.db;
    const row = (streamKind: "main" | "sub", startMs: number, endMs: number) =>
      db
        .insert(recordingSegments)
        .values({
          cameraId: "fake-1",
          streamKind,
          path: `fake-1/${streamKind}-${startMs}.mp4`,
          startMs,
          endMs,
          durationMs: endMs - startMs,
          bytes: 1000,
          audioCodec: "aac",
          hasGap: false,
          runId: "run-1",
          createdMs: startMs,
        })
        .returning({ id: recordingSegments.id })
        .get().id;
    // Main covers 0-2 s and 4-5 s; sub runs over the whole 0-6 s.
    const main1 = row("main", T0, T0 + 2000);
    const main2 = row("main", T0 + 4000, T0 + 5000);
    const sub = row("sub", T0, T0 + 6000);
    const pieces = audioSegmentsInRange(db, "fake-1", T0, T0 + 6000).map((p) => [
      p.id,
      p.fromMs - T0,
      p.toMs - T0,
    ]);
    expect(pieces).toEqual([
      [main1, 0, 2000],
      [sub, 2000, 4000],
      [main2, 4000, 5000],
      [sub, 5000, 6000],
    ]);

    // Every decode yields loud samples for its -t duration: no bucket of the 6 s stays -1.
    const calls: string[][] = [];
    const service = new WaveformService({
      ffmpeg: "ffmpeg",
      recordingsDir: t.services.config.recordings.dir,
      run: async (_f, args, _s, onData) => {
        calls.push([...args]);
        const seconds = Number(args[args.indexOf("-t") + 1]);
        onData(Buffer.alloc(Math.round(seconds * 8000) * 2, 0x40));
      },
    });
    const { waveform } = await service.waveform(db, "fake-1", T0, T0 + 6000);
    expect(waveform.peaks).toHaveLength(60);
    expect(waveform.peaks.every((p) => p > 0)).toBe(true);
    // The sub file is decoded from its own start offset (2 s and 5 s in).
    const subCalls = calls.filter((a) => a.some((x) => x.includes("sub-")));
    expect(subCalls.map((a) => [a[a.indexOf("-ss") + 1], a[a.indexOf("-t") + 1]])).toEqual([
      ["2.000", "2.000"],
      ["5.000", "1.000"],
    ]);
  });
});

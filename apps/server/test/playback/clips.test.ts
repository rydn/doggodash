import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildConcatList,
  CLIP_MAX_QUEUED,
  CLIP_RETENTION_MS,
  ClipExporter,
  ClipQueueFullError,
  type ClipRequest,
  type ClipRunner,
  clipDownloadName,
  clipFfmpegArgs,
} from "../../src/playback/clips.js";
import { silentLogger, tempDir } from "../helpers.js";
import { FIXTURES, fixturePath } from "./helpers.js";

const hasFfmpeg =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);

function topLevelBoxes(bytes: Buffer): string[] {
  const types: string[] = [];
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    let size = bytes.readUInt32BE(offset);
    if (size === 1) size = Number(bytes.readBigUInt64BE(offset + 8));
    if (size === 0) size = bytes.length - offset;
    types.push(bytes.toString("latin1", offset + 4, offset + 8));
    if (size < 8) break;
    offset += size;
  }
  return types;
}

function request(overrides: Partial<ClipRequest> = {}): ClipRequest {
  return {
    cameraId: "fake-1",
    fromMs: T0,
    toMs: T0 + 1000,
    sources: [{ file: "/r/a.mp4", startMs: T0, endMs: T0 + 60_000 }],
    ...overrides,
  };
}

/** A runner the test resolves by hand; it writes the output file like ffmpeg would. */
function manualRunner() {
  const calls: { args: readonly string[]; signal: AbortSignal; finish: (ok: boolean) => void }[] =
    [];
  const run: ClipRunner = (_ffmpeg, args, signal) =>
    new Promise((resolve, reject) => {
      const finish = (ok: boolean) => {
        if (ok) {
          writeFileSync(args[args.length - 1] as string, "clip-bytes");
          resolve();
        } else reject(new Error("ffmpeg exited with code 1"));
      };
      signal.addEventListener("abort", () => reject(new Error("killed")), { once: true });
      calls.push({ args, signal, finish });
    });
  return { run, calls };
}

describe("concat list and ffmpeg args", () => {
  it("sets inpoint on the first file and outpoint on the last, relative to each file", () => {
    const sources = [
      { file: "/rec/fake-1/2026-12-01/10-00-00.mp4", startMs: T0, endMs: T0 + 60_000 },
      { file: "/rec/fake-1/2026-12-01/10-01-00.mp4", startMs: T0 + 60_000, endMs: T0 + 120_000 },
      { file: "/rec/it's/10-02-00.mp4", startMs: T0 + 120_000, endMs: T0 + 181_500 },
    ];
    expect(buildConcatList(sources, T0 + 12_345, T0 + 150_500)).toBe(
      [
        "ffconcat version 1.0",
        "file '/rec/fake-1/2026-12-01/10-00-00.mp4'",
        "inpoint 12.345",
        "file '/rec/fake-1/2026-12-01/10-01-00.mp4'",
        "file '/rec/it'\\''s/10-02-00.mp4'",
        "outpoint 30.500",
        "",
      ].join("\n"),
    );
    // One file: both points on it; none when the clip covers the whole file.
    const one = sources.slice(0, 1);
    expect(buildConcatList(one, T0 + 1000, T0 + 2000)).toContain("inpoint 1.000\noutpoint 2.000");
    expect(buildConcatList(one, T0 - 5000, T0 + 90_000)).toBe(
      "ffconcat version 1.0\nfile '/rec/fake-1/2026-12-01/10-00-00.mp4'\n",
    );
    expect(() => buildConcatList([], T0, T0 + 1)).toThrow();
  });

  it("stream-copies with the concat demuxer into an mp4 with faststart", () => {
    expect(clipFfmpegArgs("/x/list.txt", "/x/out.tmp").join(" ")).toBe(
      "-hide_banner -nostdin -loglevel error -f concat -safe 0 -i /x/list.txt -map 0 -c copy -movflags +faststart -f mp4 -y /x/out.tmp",
    );
  });

  it("names downloads <camera>-<local start>.mp4", () => {
    expect(clipDownloadName({ cameraId: "fake-1", fromMs: T0 })).toMatch(
      /^fake-1-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.mp4$/,
    );
  });
});

describe("ClipExporter", () => {
  let dir: string;
  let cleanup: () => void;
  let now: number;
  const clock = { now: () => now };

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-clips-"));
    now = T0;
  });
  afterEach(() => cleanup());

  function exporter(run: ClipRunner, timeoutMs?: number) {
    return new ClipExporter({
      exportsDir: join(dir, "exports"),
      ffmpeg: "ffmpeg",
      log: silentLogger(),
      clock,
      run,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  it("runs one job at a time and queues at most CLIP_MAX_QUEUED", async () => {
    const { run, calls } = manualRunner();
    const ex = exporter(run);
    const first = ex.submit(request());
    const queued = Array.from({ length: CLIP_MAX_QUEUED }, () => ex.submit(request()));
    expect(() => ex.submit(request())).toThrow(ClipQueueFullError);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(1);
    expect(ex.status(first.clipId)?.state).toBe("running");
    expect(queued.map((j) => ex.status(j.clipId)?.state)).toEqual(
      Array(CLIP_MAX_QUEUED).fill("queued"),
    );
    expect(first.clipId).toMatch(/^[A-Za-z0-9_-]{16}$/);

    // The list file exists while ffmpeg runs.
    const list = calls[0]?.args[calls[0].args.indexOf("-i") + 1] as string;
    expect(existsSync(list)).toBe(true);

    calls[0]?.finish(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(ex.status(first.clipId)).toEqual({ clipId: first.clipId, state: "done", bytes: 10 });
    expect(existsSync(join(dir, "exports", `${first.clipId}.mp4`))).toBe(true);
    expect(existsSync(list)).toBe(false);
    expect(calls).toHaveLength(2);
    // A slot is free again.
    expect(() => ex.submit(request())).not.toThrow();

    calls[1]?.finish(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(ex.status(queued[0]?.clipId as string)).toEqual({
      clipId: queued[0]?.clipId,
      state: "failed",
      error: "export failed",
    });
    expect(readdirSync(join(dir, "exports")).filter((n) => n.endsWith(".tmp"))).toEqual([]);

    await ex.stop();
    expect(queued.slice(1).map((j) => ex.status(j.clipId)?.error)).toEqual(
      Array(CLIP_MAX_QUEUED - 1).fill("server stopping"),
    );
    expect(() => ex.submit(request())).toThrow(/stopped/);
  });

  it("inUse() lists the segments of queued and running exports (retention skips them)", async () => {
    const { run, calls } = manualRunner();
    const ex = exporter(run);
    expect(ex.inUse()).toEqual(new Set());
    const src = (segmentId: number) => ({
      file: `/r/${segmentId}.mp4`,
      startMs: T0,
      endMs: T0 + 60_000,
      segmentId,
    });
    ex.submit(request({ sources: [src(1), src(2)] }));
    ex.submit(request({ sources: [src(2), src(3)] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(ex.inUse()).toEqual(new Set([1, 2, 3]));
    calls[0]?.finish(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(ex.inUse()).toEqual(new Set([2, 3]));
    calls[1]?.finish(true);
    await ex.idle();
    expect(ex.inUse()).toEqual(new Set());
  });

  it("times out a hung export", async () => {
    const { run } = manualRunner();
    const ex = exporter(run, 50);
    const job = ex.submit(request());
    await ex.idle();
    expect(ex.status(job.clipId)).toMatchObject({ state: "failed", error: "export timed out" });
  });

  it("forgets jobs and deletes exports after 24 h, but not files of active jobs", async () => {
    const { run, calls } = manualRunner();
    const ex = exporter(run);
    const done = ex.submit(request());
    await new Promise((r) => setTimeout(r, 20));
    calls[0]?.finish(true);
    await ex.idle();
    const running = ex.submit(request());
    await new Promise((r) => setTimeout(r, 20));

    const exportsDir = join(dir, "exports");
    writeFileSync(join(exportsDir, "leftover.tmp"), "x");
    writeFileSync(join(exportsDir, "fresh.mp4"), "x");
    now = T0 + 2 * CLIP_RETENTION_MS;
    const old = (now - CLIP_RETENTION_MS - 60_000) / 1000;
    for (const name of [`${done.clipId}.mp4`, "leftover.tmp", `${running.clipId}.txt`]) {
      utimesSync(join(exportsDir, name), old, old);
    }
    utimesSync(join(exportsDir, "fresh.mp4"), now / 1000, now / 1000);
    expect(await ex.cleanup()).toBe(2);
    expect(readdirSync(exportsDir).sort()).toEqual(["fresh.mp4", `${running.clipId}.txt`].sort());
    expect(ex.status(done.clipId)).toBeUndefined();
    expect(ex.status(running.clipId)?.state).toBe("running");

    await ex.stop();
    expect(ex.status(running.clipId)).toMatchObject({ state: "failed", error: "server stopping" });
  });

  it("cleanup copes with a missing exports dir", async () => {
    expect(await exporter(manualRunner().run).cleanup()).toBe(0);
  });

  it.skipIf(!hasFfmpeg)("exports a playable clip across fixtures with ffmpeg", async () => {
    let start = T0;
    const sources = FIXTURES.map((fx) => {
      const src = { file: fixturePath(fx.name), startMs: start, endMs: start + fx.durationMs };
      start += fx.durationMs;
      return src;
    });
    const ex = new ClipExporter({
      exportsDir: join(dir, "exports"),
      ffmpeg: "ffmpeg",
      log: silentLogger(),
      clock,
    });
    // From 2.2 s into the first file to 1.5 s into the last: ~9.3 s; -c copy snaps the start
    // back to the keyframe at 2.0 s.
    const job = ex.submit({
      cameraId: "fake-1",
      fromMs: T0 + 2200,
      toMs: T0 + 5120 + 4024 + 1500,
      sources,
    });
    await ex.idle();
    const status = ex.status(job.clipId);
    expect(status?.state, JSON.stringify(status)).toBe("done");
    const out = join(dir, "exports", `${job.clipId}.mp4`);
    const probe = JSON.parse(
      execFileSync("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "format=duration,size:stream=codec_name",
        "-of",
        "json",
        out,
      ]).toString(),
    ) as { format: { duration: string; size: string }; streams: { codec_name: string }[] };
    expect(probe.streams.map((s) => s.codec_name).sort()).toEqual(["aac", "h264"]);
    const duration = Number(probe.format.duration);
    expect(duration).toBeGreaterThan(8.5);
    expect(duration).toBeLessThan(10.5);
    expect(Number(probe.format.size)).toBe(status?.bytes);
    // faststart: moov before mdat.
    const types = topLevelBoxes(readFileSync(out));
    expect(types.indexOf("moov")).toBeGreaterThan(-1);
    expect(types.indexOf("moov")).toBeLessThan(types.indexOf("mdat"));
    await ex.stop();
  });
});

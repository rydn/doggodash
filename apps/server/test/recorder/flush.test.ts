// The recorder's open segment must grow on every keyframe, even at a low bitrate, or the 12 s
// file-growth watchdog restarts a healthy ffmpeg (task #108: a quiet fake scene at about 20 KB/s
// grew the file in 256 KiB steps, one every ~13 s). Real ffmpeg, a low-bitrate H.264 + G.711
// clip played at real time through the recorder's own output arguments.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { buildRecorderArgs, RECORDER_ENV } from "../../src/recorder/args.js";
import { tempDir } from "../helpers.js";

const FFMPEG = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p));
const CLIP_S = 10;

describe.skipIf(!FFMPEG)("recorder output flushing (real ffmpeg)", () => {
  let tmp: ReturnType<typeof tempDir> | null = null;
  let child: ChildProcess | null = null;

  afterEach(() => {
    child?.kill("SIGKILL");
    child = null;
    tmp?.cleanup();
    tmp = null;
  });

  it("writes each fragment of a low-bitrate stream to the file at once", async () => {
    tmp = tempDir("dd-rec-flush-");
    const clip = join(tmp.dir, "quiet.mkv");
    // A flat 640x360 scene at about 6 KB/s: keyframe every 2.5 s, like the cameras (-g 50 at 20 fps).
    await promisify(execFile)(FFMPEG as string, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x4a6b3a:size=640x360:rate=20:duration=${CLIP_S}`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:sample_rate=8000:duration=${CLIP_S}`,
      "-c:v",
      "libx264",
      "-g",
      "50",
      "-keyint_min",
      "50",
      "-sc_threshold",
      "0",
      "-bf",
      "0",
      "-b:v",
      "40k",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "pcm_alaw",
      "-ar",
      "8000",
      "-ac",
      "1",
      clip,
    ]);

    const cameraDir = join(tmp.dir, "rec");
    const args = buildRecorderArgs({
      inputUrl: clip,
      cameraDir,
      segmentSeconds: 60,
      audioBitrateKbps: 32,
      audioSampleRate: 16000,
    });
    // The RTSP input options do not apply to a file: replace them by a real-time file input.
    const input = args.indexOf("-rtsp_transport");
    const url = args.indexOf(clip);
    args.splice(input, url - input + 1, "-re", "-i", clip);
    // The output (segment muxer and its options) is the recorder's, unchanged.
    const day = new Date().toISOString().slice(0, 10);
    mkdirSync(join(cameraDir, day), { recursive: true });

    child = spawn(FFMPEG as string, args, {
      env: { ...process.env, ...RECORDER_ENV },
      stdio: ["ignore", "ignore", "ignore"],
    });
    const exited = new Promise<number | null>((resolve) => child?.once("exit", resolve));

    // Sample the open file's size; record when it grew.
    const growths: number[] = [];
    let last = { name: "", size: -1 };
    let done = false;
    void exited.then(() => {
      done = true;
    });
    const started = Date.now();
    while (!done && Date.now() - started < (CLIP_S + 10) * 1000) {
      const files = existsSync(join(cameraDir, day)) ? readdirSync(join(cameraDir, day)) : [];
      const name = files.sort().at(-1);
      if (name) {
        const size = statSync(join(cameraDir, day, name)).size;
        // A new file (a clock-time cut during the clip) counts as growth too.
        if (name !== last.name || size > last.size) {
          growths.push(Date.now());
          last = { name, size };
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await exited).toBe(0);

    // Growth while ffmpeg ran (the trailer at exit flushes everything anyway): the header, then a
    // fragment per keyframe, never more than about one GOP (2.5 s) apart.
    const running = growths.filter((at) => at < started + (CLIP_S - 0.5) * 1000);
    expect(running.length).toBeGreaterThanOrEqual(4);
    const gaps = running.slice(1).map((at, i) => at - (running[i] as number));
    expect(Math.max(...gaps)).toBeLessThan(4_000);
  }, 40_000);
});

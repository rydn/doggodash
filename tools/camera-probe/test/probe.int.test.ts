// Needs ffmpeg/ffprobe on PATH; runs only with RUN_INT=1. No cameras or network.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "camera-probe-int-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

describe("probe --input on a synthetic Tapo-like file", () => {
  it("reports codecs and bitrate", () => {
    const clip = join(dir, "synth.mkv");
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=25"],
      ...["-f", "lavfi", "-i", "sine=r=8000", "-t", "4", "-c:v", "libx264", "-g", "25"],
      ...["-c:a", "pcm_alaw", "-ac", "1", clip],
    ]);
    const out = execFileSync(
      "pnpm",
      ["exec", "tsx", cli, "probe", "--input", clip, "--duration", "3", "--window", "1"],
      { encoding: "utf8" },
    );
    expect(out).toMatch(/h264 \S+ 640x360 @25 fps; pcm_alaw 8000 Hz 1 ch/);
    const written = /wrote (\S+\.json)/.exec(out)?.[1];
    expect(written).toBeDefined();
    const doc = JSON.parse(
      readFileSync(fileURLToPath(new URL(`../../../${written}`, import.meta.url)), "utf8"),
    );
    rmSync(fileURLToPath(new URL(`../../../${written}`, import.meta.url)));
    const video = doc.streams.main.bitrate.streams[0];
    expect(video.packet_rate).toBeCloseTo(25, 0);
    expect(video.avg_keyframe_interval_s).toBeCloseTo(1, 1);
  }, 60_000);
});

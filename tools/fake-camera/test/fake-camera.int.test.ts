// End-to-end check of the synthetic cameras with the real go2rtc and ffmpeg.
// Runs only with RUN_INT=1 and needs go2rtc in .dev-data/bin (deploy/install-go2rtc.sh) plus
// ffmpeg/ffprobe. Uses its own ports, so it can run while `pnpm fake-camera` is up.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Onvif } from "onvif";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FakePorts } from "../src/cameras.js";
import { type FakeCamera, REPO_ROOT, startFakeCamera } from "../src/fake-camera.js";

const run = promisify(execFile);
const GO2RTC = process.env["FAKE_CAMERA_GO2RTC"] ?? join(REPO_ROOT, ".dev-data", "bin", "go2rtc");
const PORTS: FakePorts = {
  rtsp: 18654,
  go2rtcRtsp: 18655,
  go2rtcApi: 12084,
  control: 12085,
  onvifBase: 12120,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ffprobe(args: string[]): Promise<string> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-timeout", "15000000", ...args], {
    timeout: 40_000,
  });
  return stdout;
}

/** An ffmpeg reader that reports how many video frames it has received so far. */
function consumer(url: string) {
  const proc = spawn(
    "ffmpeg",
    ["-nostats", "-loglevel", "error", "-progress", "pipe:1", "-timeout", "10000000"].concat([
      "-rtsp_transport",
      "tcp",
      "-i",
      url,
      "-map",
      "0:v",
      "-c",
      "copy",
      "-f",
      "null",
      "-",
    ]),
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let frames = 0;
  let exited = false;
  proc.stdout.on("data", (c: Buffer) => {
    for (const m of c.toString().matchAll(/frame=(\d+)/g)) frames = Number(m[1]);
  });
  proc.on("exit", () => {
    exited = true;
  });
  return {
    frames: () => frames,
    exited: () => exited,
    stop: () => proc.kill("SIGKILL"),
  };
}

async function until(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(100);
  }
}

describe.skipIf(!existsSync(GO2RTC))("fake camera end to end", () => {
  let fake: FakeCamera;
  let runDir: string;

  beforeAll(async () => {
    runDir = mkdtempSync(join(tmpdir(), "fake-camera-int-"));
    fake = await startFakeCamera({ ports: PORTS, runDir, go2rtcBin: GO2RTC, log: () => {} });
  }, 30_000);

  afterAll(async () => {
    await fake?.stop();
    rmSync(runDir, { recursive: true, force: true });
  });

  it("serves the main stream shaped like the C530WS", async () => {
    const url = fake.rtspUrl("fake-1-main");
    const streams = await ffprobe([
      "-rtsp_transport",
      "tcp",
      "-show_entries",
      "stream=codec_type,codec_name,profile,width,height,avg_frame_rate,sample_rate,channels",
      "-of",
      "json",
      url,
    ]);
    const parsed = JSON.parse(streams) as { streams: Array<Record<string, unknown>> };
    const video = parsed.streams.find((s) => s["codec_type"] === "video");
    const audio = parsed.streams.find((s) => s["codec_type"] === "audio");
    expect(video).toMatchObject({
      codec_name: "h264",
      profile: "Main",
      width: 2880,
      height: 1620,
      avg_frame_rate: "20/1",
    });
    expect(audio).toMatchObject({ codec_name: "pcm_alaw", sample_rate: "8000", channels: 1 });

    const packets = await ffprobe([
      "-rtsp_transport",
      "tcp",
      "-select_streams",
      "v",
      "-read_intervals",
      "%+6",
      "-show_entries",
      "packet=pts_time,flags",
      "-of",
      "csv=p=0",
      url,
    ]);
    const rows = packets
      .trim()
      .split("\n")
      .map((l) => l.split(","))
      .filter(([pts]) => pts !== undefined && pts !== "N/A")
      .map(([pts, flags]) => ({ t: Number(pts), key: (flags ?? "").includes("K") }));
    const span = (rows.at(-1)?.t ?? 0) - (rows[0]?.t ?? 0);
    expect((rows.length - 1) / span).toBeCloseTo(20, 0);
    const keys = rows.filter((r) => r.key).map((r) => r.t);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < keys.length; i++) {
      expect((keys[i] ?? 0) - (keys[i - 1] ?? 0)).toBeCloseTo(2.5, 1);
    }
  }, 60_000);

  it("rejects wrong credentials", async () => {
    const bad = `rtsp://dev:wrong@127.0.0.1:${PORTS.rtsp}/fake-1-sub`;
    await expect(ffprobe(["-rtsp_transport", "tcp", bad])).rejects.toThrow(/401/);
  }, 30_000);

  it("speaks ONVIF PTZ with MoveStatus UNKNOWN", async () => {
    const device = new Onvif({
      hostname: "127.0.0.1",
      port: PORTS.onvifBase + 1,
      username: "dev",
      password: "dev",
      timeout: 3000,
    });
    await device.connect();
    const profileToken = "profile_1";
    const before = await device.ptz.getStatus({ profileToken });
    await device.ptz.continuousMove({ profileToken, velocity: { x: 0.5, y: 0 } });
    await sleep(400);
    await device.ptz.stop({ profileToken, panTilt: true, zoom: true });
    const after = await device.ptz.getStatus({ profileToken });
    expect(after.moveStatus).toEqual({ panTilt: "UNKNOWN" });
    expect(after.position?.panTilt?.x ?? 0).toBeGreaterThan(before.position?.panTilt?.x ?? 0);
    await device.close();
  }, 30_000);

  it("injects freeze, refuse and drop faults", async () => {
    const reader = consumer(fake.rtspUrl("fake-2-sub"));
    try {
      await until(() => reader.frames() > 20, 20_000);
      const status = await fake.status();
      const cam2 = status.cameras.find((c) => c.id === "fake-2");
      expect(cam2?.sessions).toBe(1);
      expect(cam2?.consumers["fake-2-sub"]).toBe(1);

      fake.faults.inject({ camera: "fake-2", kind: "freeze", seconds: 3 });
      await sleep(1000);
      const frozenAt = reader.frames();
      await sleep(1500);
      expect(reader.frames()).toBeLessThanOrEqual(frozenAt + 1);
      await until(() => reader.frames() > frozenAt + 10, 10_000);
      expect(reader.exited()).toBe(false);

      fake.faults.inject({ camera: "fake-2", kind: "refuse", seconds: 5 });
      await expect(
        ffprobe(["-rtsp_transport", "tcp", fake.rtspUrl("fake-2-main")]),
      ).rejects.toThrow(/503|5XX/);
      const during = reader.frames();
      await sleep(1000);
      expect(reader.frames()).toBeGreaterThan(during);
      fake.faults.clear("fake-2", "refuse");

      fake.faults.inject({ camera: "fake-2", kind: "drop", seconds: 3 });
      await until(() => reader.exited(), 15_000);
      await expect(
        ffprobe(["-rtsp_transport", "tcp", fake.rtspUrl("fake-2-sub")]),
      ).rejects.toThrow();
      await sleep(3000);
      const back = await ffprobe([
        "-rtsp_transport",
        "tcp",
        "-show_entries",
        "stream=codec_name",
        "-of",
        "csv=p=0",
        fake.rtspUrl("fake-2-sub"),
      ]);
      expect(back).toContain("h264");
    } finally {
      reader.stop();
    }
  }, 90_000);

  it("faults one stream: a main-only drop leaves the sub stream and ONVIF working", async () => {
    const sub = consumer(fake.rtspUrl("fake-2-sub"));
    const main = consumer(fake.rtspUrl("fake-2-main"));
    try {
      await until(() => sub.frames() > 20 && main.frames() > 20, 30_000);
      fake.faults.inject({ camera: "fake-2", kind: "drop", seconds: 60, stream: "main" });
      await until(() => main.exited(), 15_000);
      await expect(
        ffprobe(["-rtsp_transport", "tcp", fake.rtspUrl("fake-2-main")]),
      ).rejects.toThrow();
      const during = sub.frames();
      await sleep(1000);
      expect(sub.frames()).toBeGreaterThan(during);
      expect(sub.exited()).toBe(false);
      const cam2 = (await fake.status()).cameras.find((c) => c.id === "fake-2");
      expect(cam2?.faults).toMatchObject([{ camera: "fake-2", kind: "drop", stream: "main" }]);
      expect(cam2?.sessions).toBe(1);
      // Only a whole-camera drop takes ONVIF down.
      const device = new Onvif({
        hostname: "127.0.0.1",
        port: PORTS.onvifBase + 1,
        username: "dev",
        password: "dev",
        timeout: 3000,
      });
      await device.connect();
      await device.close();

      fake.faults.clear("fake-2");
      const back = await ffprobe([
        "-rtsp_transport",
        "tcp",
        "-show_entries",
        "stream=codec_name",
        "-of",
        "csv=p=0",
        fake.rtspUrl("fake-2-main"),
      ]);
      expect(back).toContain("h264");
    } finally {
      sub.stop();
      main.stop();
    }
  }, 90_000);
});

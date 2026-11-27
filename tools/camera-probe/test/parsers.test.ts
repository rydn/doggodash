import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BitrateAccumulator, gibPerDay, kbps, parsePacketLine } from "../src/bitrate.js";
import { clockDriftSeconds, parseSystemDateAndTime } from "../src/clock.js";
import { parseRtspStatusLine } from "../src/commands/offline-check.js";
import { readerArgs, sessionKind } from "../src/commands/sessions.js";
import {
  FfprobeParseError,
  ffprobeStreamsArgs,
  inputArgs,
  parseFfprobe,
  parseRate,
} from "../src/ffprobe.js";
import { classifySession, ProgressParser } from "../src/progress.js";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("ffprobe parsing", () => {
  it("extracts the Tapo-like main stream fields", () => {
    const info = parseFfprobe(fixture("ffprobe-tapo-main.json"));
    expect(info.format).toBe("rtsp");
    expect(info.video).toEqual([
      {
        index: 0,
        codec: "h264",
        profile: "Main",
        width: 2880,
        height: 1620,
        fps: 25, // avg_frame_rate 0/0 falls back to r_frame_rate
        pix_fmt: "yuvj420p",
        level: 51,
      },
    ]);
    expect(info.audio).toEqual([
      {
        index: 1,
        codec: "pcm_alaw",
        profile: null,
        sample_rate: 8000,
        channels: 1,
        channel_layout: "mono",
      },
    ]);
    expect(info.other).toEqual([]);
  });

  it("handles fractional rates, missing audio and data streams", () => {
    const info = parseFfprobe(JSON.parse(fixture("ffprobe-file.json")));
    expect(info.video[0]?.fps).toBe(29.97);
    expect(info.audio).toEqual([]);
    expect(info.other).toEqual(["data:bin_data"]);
  });

  it("rejects non-JSON and JSON without streams", () => {
    expect(() => parseFfprobe("not json")).toThrow(FfprobeParseError);
    expect(() => parseFfprobe("{}")).toThrow(/no streams/);
  });

  it("parses rates", () => {
    expect(parseRate("15/1")).toBe(15);
    expect(parseRate("0/0")).toBeNull();
    expect(parseRate("25")).toBe(25);
    expect(parseRate(undefined)).toBeNull();
  });

  it("uses TCP transport and a socket timeout for RTSP, plain -i for files", () => {
    expect(inputArgs("rtsp://h/s")).toEqual([
      "-rtsp_transport",
      "tcp",
      "-timeout",
      "10000000",
      "-i",
      "rtsp://h/s",
    ]);
    expect(inputArgs("clip.mkv")).toEqual(["-i", "clip.mkv"]);
    expect(ffprobeStreamsArgs("clip.mkv")).toContain("-show_streams");
  });
});

describe("bitrate maths", () => {
  it("parses packet lines and skips garbage", () => {
    expect(parsePacketLine("stream_index=0|pts_time=1.5|dts_time=1.4|size=10|flags=K_")).toEqual({
      stream: 0,
      time: 1.5,
      size: 10,
      keyframe: true,
    });
    expect(parsePacketLine("stream_index=1|pts_time=N/A|dts_time=2|size=3|flags=__")?.time).toBe(2);
    expect(parsePacketLine("garbage")).toBeNull();
    expect(parsePacketLine("stream_index=0|pts_time=1")).toBeNull();
  });

  it("computes kbps and storage", () => {
    expect(kbps(125_000, 1)).toBe(1000);
    expect(kbps(1, 0)).toBeNull();
    // 1 Mbit/s for a day = 10.8 GB = 10.06 GiB
    expect(gibPerDay(1000)).toBe(10.06);
  });

  it("summarises per-stream average, peak, packet rate and GOP", () => {
    const acc = new BitrateAccumulator(1);
    for (const line of fixture("packets.txt").split("\n")) {
      const p = parsePacketLine(line);
      if (p) acc.add(p);
    }
    const s = acc.summary();
    const video = s.streams[0];
    const audio = s.streams[1];
    // video: 200,500 bytes over 2 s (the N/A packet counts bytes but not time)
    expect(video).toMatchObject({
      stream: 0,
      packets: 6,
      bytes: 200_500,
      span_s: 2,
      avg_kbps: 802,
      keyframes: 3,
      avg_keyframe_interval_s: 1,
    });
    // windows [0,1) = 70,000 B and [1,2) = 70,000 B -> 560 kbps each; [2,..) is partial
    expect(video?.peak_kbps).toBe(560);
    expect(video?.min_kbps).toBe(560);
    expect(video?.packet_rate).toBe(2.5);
    expect(audio).toMatchObject({ packets: 5, bytes: 5000, avg_kbps: 20 });
    expect(s.total_avg_kbps).toBe(822);
    expect(acc.packetCount).toBe(11);
  });

  it("reports nulls when there is no time span", () => {
    const acc = new BitrateAccumulator();
    acc.add({ stream: 0, time: 5, size: 100, keyframe: true });
    const s = acc.summary();
    expect(s.streams[0]).toMatchObject({ avg_kbps: null, peak_kbps: null, packet_rate: null });
    expect(s.total_avg_kbps).toBeNull();
  });
});

describe("ffmpeg progress and sessions", () => {
  it("parses progress blocks across chunk boundaries", () => {
    const p = new ProgressParser();
    expect(p.push("frame=10\nfps=25.0\nout_time_us=400000\nspe")).toEqual([]);
    const blocks = p.push("ed=1.0x\nprogress=continue\nframe=N/A\nprogress=end\n");
    expect(blocks).toEqual([
      { frame: 10, out_time_us: 400000, fps: 25, speed: 1, progress: "continue" },
      { frame: null, out_time_us: null, fps: null, speed: null, progress: "end" },
    ]);
  });

  const base = { exitCode: null, frames: 100, msSinceAdvance: 0, msSinceStart: 10_000, stderr: "" };
  it("classifies sessions", () => {
    expect(classifySession(base, 5000, 15000)).toBe("ok");
    expect(classifySession({ ...base, msSinceAdvance: 6000 }, 5000, 15000)).toBe("stalled");
    expect(classifySession({ ...base, frames: null }, 5000, 15000)).toBe("connecting");
    expect(classifySession({ ...base, frames: null, msSinceStart: 20_000 }, 5000, 15000)).toBe(
      "stalled",
    );
    expect(
      classifySession(
        {
          ...base,
          frames: null,
          exitCode: 1,
          stderr: "method DESCRIBE failed: 503 Service Unavailable",
        },
        5000,
        15000,
      ),
    ).toBe("refused");
    expect(classifySession({ ...base, frames: null, exitCode: 1 }, 5000, 15000)).toBe("exited");
    expect(classifySession({ ...base, exitCode: 0 }, 5000, 15000)).toBe("exited");
  });

  it("cycles the stream mix and reads video only with -c copy", () => {
    expect([0, 1, 2, 3].map((i) => sessionKind(["main", "sub"], i))).toEqual([
      "main",
      "sub",
      "main",
      "sub",
    ]);
    const args = readerArgs("rtsp://h/s");
    expect(args).toEqual(expect.arrayContaining(["-rtsp_transport", "tcp", "-c", "copy", "null"]));
    expect(args.slice(args.indexOf("-progress"), args.indexOf("-progress") + 2)).toEqual([
      "-progress",
      "pipe:1",
    ]);
  });
});

describe("offline-check parsing", () => {
  it("parses GetSystemDateAndTime", () => {
    const clock = parseSystemDateAndTime(fixture("get-system-date-and-time.xml"));
    expect(clock.utc.toISOString()).toBe("2026-11-27T09:05:07.000Z");
    expect(clock.dateTimeType).toBe("NTP");
    expect(clock.timezone).toBe("GMT+00:00");
  });

  it("rejects a response without UTCDateTime", () => {
    expect(() => parseSystemDateAndTime("<Envelope/>")).toThrow(/UTCDateTime/);
  });

  it("computes drift against the request midpoint", () => {
    const cam = new Date("2026-11-27T09:05:07.000Z");
    const sent = cam.getTime() - 3200;
    expect(clockDriftSeconds(cam, sent, sent + 400)).toBe(3);
    expect(clockDriftSeconds(cam, cam.getTime() + 60_000, cam.getTime() + 60_000)).toBe(-60);
  });

  it("recognises RTSP status lines", () => {
    expect(parseRtspStatusLine("RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\n")).toBe(
      "RTSP/1.0 401 Unauthorized",
    );
    expect(parseRtspStatusLine("HTTP/1.1 200 OK\r\n")).toBeNull();
  });
});

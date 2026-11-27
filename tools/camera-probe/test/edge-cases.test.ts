import { redact } from "@doggodash/shared";
import { describe, expect, it } from "vitest";
import { BitrateAccumulator, gibPerDay, kbps, parsePacketLine } from "../src/bitrate.js";
import { FfprobeParseError, parseFfprobe, parseRate } from "../src/ffprobe.js";
import { makeScrubber } from "../src/sanitize.js";

describe("malformed ffprobe output", () => {
  it("rejects empty, truncated and non-object JSON", () => {
    expect(() => parseFfprobe("")).toThrow(FfprobeParseError);
    expect(() => parseFfprobe('{"streams": [')).toThrow(FfprobeParseError);
    expect(() => parseFfprobe("null")).toThrow(/no streams/);
    expect(() => parseFfprobe("[]")).toThrow(/no streams/);
    expect(() => parseFfprobe('"streams"')).toThrow(/no streams/);
    expect(() => parseFfprobe({ streams: "nope" })).toThrow(/no streams/);
  });

  it("accepts an empty streams array", () => {
    expect(parseFfprobe('{"streams": []}')).toEqual({
      format: null,
      video: [],
      audio: [],
      other: [],
    });
  });

  it("skips non-object stream entries and tolerates missing fields", () => {
    const info = parseFfprobe({
      streams: [null, 7, "x", [], { codec_type: "video" }, { codec_type: "audio" }, {}],
    });
    expect(info.video).toEqual([
      {
        index: -1,
        codec: "unknown",
        profile: null,
        width: null,
        height: null,
        fps: null,
        pix_fmt: null,
        level: null,
      },
    ]);
    expect(info.audio[0]).toMatchObject({ codec: "unknown", sample_rate: null, channels: null });
    expect(info.other).toEqual(["unknown:unknown"]);
  });

  it("coerces numeric strings and rejects garbage numbers", () => {
    const info = parseFfprobe({
      streams: [
        {
          index: 0,
          codec_type: "audio",
          codec_name: "aac",
          sample_rate: "44100",
          channels: "two",
          channel_layout: "unknown",
        },
      ],
    });
    expect(info.audio[0]).toMatchObject({
      sample_rate: 44100,
      channels: null,
      channel_layout: null,
    });
  });

  it("rejects non-finite and malformed frame rates", () => {
    expect(parseRate("abc/def")).toBeNull();
    expect(parseRate("30/0")).toBeNull();
    expect(parseRate("0/1")).toBeNull();
    expect(parseRate("0")).toBeNull();
    expect(parseRate("-5")).toBeNull();
    expect(parseRate(25)).toBeNull();
    expect(parseRate("")).toBeNull();
  });

  it("falls back to r_frame_rate only when avg_frame_rate is unusable", () => {
    const info = parseFfprobe({
      streams: [
        { codec_type: "video", avg_frame_rate: "20/1", r_frame_rate: "25/1" },
        { codec_type: "video", avg_frame_rate: "0/0", r_frame_rate: "25/1" },
      ],
    });
    expect(info.video.map((v) => v.fps)).toEqual([20, 25]);
  });
});

describe("bitrate edge cases", () => {
  it("returns null bitrate for zero or negative duration", () => {
    expect(kbps(1000, 0)).toBeNull();
    expect(kbps(1000, -1)).toBeNull();
    expect(kbps(1000, Number.NaN)).toBeNull();
  });

  it("zero-duration stream (all packets share one timestamp) reports nulls, not Infinity", () => {
    const acc = new BitrateAccumulator(1);
    for (let i = 0; i < 5; i++) acc.add({ stream: 0, time: 3, size: 100, keyframe: i === 0 });
    const s = acc.summary();
    expect(s.streams[0]).toMatchObject({
      packets: 5,
      bytes: 500,
      span_s: 0,
      avg_kbps: null,
      peak_kbps: null,
      min_kbps: null,
      packet_rate: null,
    });
    expect(s.total_avg_kbps).toBeNull();
  });

  it("an empty accumulator summarises to no streams and a null total", () => {
    const s = new BitrateAccumulator().summary();
    expect(s.streams).toEqual([]);
    expect(s.total_avg_kbps).toBeNull();
  });

  it("packets with no timestamp count bytes but no span", () => {
    const acc = new BitrateAccumulator(1);
    acc.add({ stream: 2, time: null, size: 50, keyframe: false });
    expect(acc.summary().streams[0]).toMatchObject({ bytes: 50, span_s: 0, avg_kbps: null });
  });

  it("rejects a non-positive window", () => {
    expect(() => new BitrateAccumulator(0)).toThrow(RangeError);
    expect(() => new BitrateAccumulator(-1)).toThrow(RangeError);
    expect(() => new BitrateAccumulator(Number.NaN)).toThrow(RangeError);
  });

  it("a total is null when any stream has no span", () => {
    const acc = new BitrateAccumulator(1);
    acc.add({ stream: 0, time: 0, size: 1000, keyframe: true });
    acc.add({ stream: 0, time: 2, size: 1000, keyframe: false });
    acc.add({ stream: 1, time: 1, size: 10, keyframe: true });
    expect(acc.summary().total_avg_kbps).toBeNull();
  });

  it("clamps a packet reordered before the first timestamp into window 0", () => {
    const acc = new BitrateAccumulator(1);
    acc.add({ stream: 0, time: 1, size: 100, keyframe: true });
    acc.add({ stream: 0, time: 0.9, size: 100, keyframe: false });
    acc.add({ stream: 0, time: 2.5, size: 100, keyframe: false });
    const v = acc.summary().streams[0];
    expect(v?.span_s).toBe(1.5);
    expect(v?.peak_kbps).toBe(1.6);
  });

  it("parses packet lines with odd input", () => {
    expect(parsePacketLine("")).toBeNull();
    expect(parsePacketLine("stream_index=x|size=1")).toBeNull();
    expect(parsePacketLine("stream_index=0|size=abc")).toBeNull();
    expect(parsePacketLine("stream_index=0|size=")).toMatchObject({ size: 0 });
    expect(parsePacketLine("stream_index=0|size=5|flags=__")?.keyframe).toBe(false);
    expect(parsePacketLine("stream_index=0|pts_time=N/A|dts_time=N/A|size=5")?.time).toBeNull();
    expect(parsePacketLine("  stream_index=0|pts_time=-0.5|size=5\r")?.time).toBe(-0.5);
  });

  it("gibPerDay of zero is zero", () => {
    expect(gibPerDay(0)).toBe(0);
  });
});

describe("redaction with special characters in passwords", () => {
  const passwords = [
    "p@ss:word/with?odd#chars",
    "a b&c=d%e",
    "pa$$w0rd'\"`",
    "ünï©ödé-密码",
    "***",
    "x.y+z(1)[2]{3}|^\\",
  ];

  for (const password of passwords) {
    it(`never leaks ${JSON.stringify(password)} in raw, encoded or URL form`, () => {
      const encoded = encodeURIComponent(password);
      const text = [
        `rtsp://admin:${encoded}@192.0.2.5:554/stream1`,
        `rtsp://admin:${password}@192.0.2.5:554/stream1`,
        `plain ${password} and encoded ${encoded}`,
        `[error] ${password}`,
      ].join("\n");
      const out = redact(text, [password]);
      if (password !== "***") expect(out).not.toContain(password);
      expect(out).not.toContain(encoded === "***" ? "\u0000" : encoded);
      expect(out).toContain("***");
      expect(out).not.toContain("admin:p@ss");
    });
  }

  it("masks a password that is a substring of another secret as a whole", () => {
    const out = redact("tokenAB and AB", ["AB", "tokenAB"]);
    expect(out).toBe("*** and ***");
  });

  it("regex metacharacters in a secret are matched literally", () => {
    expect(redact("a.c abc", [".*"])).toBe("a.c abc");
    expect(redact("x .* y", [".*"])).toBe("x *** y");
  });

  it("scrubber fixtures redact secrets with special characters and hosts", () => {
    const pw = 'p"w\\d@1';
    const scrub = makeScrubber([pw], ["cam.local"]);
    const out = scrub.fixture({ url: `rtsp://u:${pw}@cam.local/s`, note: pw });
    expect(out).not.toContain("cam.local");
    expect(out).not.toContain('p\\"w');
    expect(out).not.toContain("d@1");
    expect(scrub.text(`pwd=${pw}`)).not.toContain("d@1");
  });
});

describe("rtspOptions when the peer closes without a reply", () => {
  async function check(onConn: (s: import("node:net").Socket) => void) {
    const { createServer } = await import("node:net");
    const { rtspOptions } = await import("../src/commands/offline-check.js");
    const server = createServer(onConn);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as import("node:net").AddressInfo).port;
    try {
      return await Promise.race([
        rtspOptions("127.0.0.1", port, 5000),
        new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 2000)),
      ]);
    } finally {
      server.close();
    }
  }

  it("reports a clean close with no data", async () => {
    const r = await check((s) => s.end());
    expect(r).toMatchObject({ ok: false, error: "closed without RTSP reply" });
  });

  it("reports a close after a partial line", async () => {
    const r = await check((s) => s.end("RTSP/1.0 20"));
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toMatch(/partial/);
  });
});

describe("tailLines redacts before truncating", () => {
  it("does not leave a password suffix when the cut falls inside the secret", async () => {
    const { tailLines } = await import("../src/proc.js");
    const secret = "correct-horse-battery-staple";
    const scrub = makeScrubber([secret]).text;
    const line = `[rtsp] 401 Unauthorized for rtsp://admin:${secret}@192.0.2.1/stream1\n`;
    const text = line.repeat(200);
    // Try every cut offset so one of them lands inside the password.
    for (let max = 3000; max < 3000 + line.length; max++) {
      const out = tailLines(text, max, scrub);
      expect(out).not.toContain("battery");
      expect(out).not.toContain("staple");
      expect(out).not.toContain("horse");
    }
    // Chunked arrival with a secret split across two chunks.
    let acc = "";
    for (const chunk of [text.slice(0, 40), text.slice(40, 70), text.slice(70)]) {
      acc = tailLines(acc + chunk, 4096, scrub);
    }
    expect(acc).not.toContain("staple");
  });
});

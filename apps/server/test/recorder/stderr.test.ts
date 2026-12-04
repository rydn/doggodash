import { describe, expect, it } from "vitest";
import { classifyFfmpegLine, LineLimiter, lineKey } from "../../src/recorder/stderr.js";

describe("classifyFfmpegLine", () => {
  it("spots a lost input and the timestamp flood of a resumed session", () => {
    expect(
      classifyFfmpegLine("[rtsp @ 0x7f9c1] Failed reading RTSP data: Operation timed out"),
    ).toBe("input-lost");
    expect(
      classifyFfmpegLine(
        "[aist#0:1/pcm_alaw @ 0x6000] DTS 908160, next:1037760 st:1 invalid dropping",
      ),
    ).toBe("timestamp-jump");
    expect(
      classifyFfmpegLine(
        "[mp4 @ 0x1] Non-monotonic DTS; previous: 10, current: 5; changing to 11.",
      ),
    ).toBe("timestamp-jump");
    expect(classifyFfmpegLine("[segment @ 0x1] Opening 'x.mp4' for writing")).toBeNull();
  });
});

describe("LineLimiter", () => {
  it("logs the first lines of a kind per window and then one count", () => {
    let now = 0;
    const out: [string, number | undefined][] = [];
    const limiter = new LineLimiter({
      maxPerWindow: 2,
      windowMs: 1000,
      now: () => now,
      emit: (line, n) => out.push([line, n]),
    });
    for (let i = 0; i < 50; i++) limiter.push(`[aist @ 0x${i}] DTS ${i * 7} invalid dropping`);
    limiter.push("something else");
    expect(out).toEqual([
      ["[aist @ 0x0] DTS 0 invalid dropping", undefined],
      ["[aist @ 0x1] DTS 7 invalid dropping", undefined],
      ["something else", undefined],
    ]);
    now = 1500;
    limiter.push("[aist @ 0x99] DTS 1 invalid dropping");
    expect(out.slice(3)).toEqual([
      ["[aist @ 0x49] DTS 343 invalid dropping", 48],
      ["[aist @ 0x99] DTS 1 invalid dropping", undefined],
    ]);
    for (let i = 0; i < 4; i++) limiter.push("[aist @ 0x1] DTS 2 invalid dropping");
    limiter.flush();
    expect(out.at(-1)).toEqual(["[aist @ 0x1] DTS 2 invalid dropping", 3]);
    expect(lineKey("[a @ 0xff] x 12")).toBe(lineKey("[a @ 0x1] x 9"));
  });
});

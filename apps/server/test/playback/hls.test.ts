import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildVodPlaylist,
  type FragmentedLayout,
  LayoutCache,
  scanFragmentedMp4,
} from "../../src/playback/hls.js";
import { tempDir } from "../helpers.js";
import { FIXTURES, fixturePath } from "./helpers.js";

function box(type: string, payload = 0): Buffer {
  const b = Buffer.alloc(8 + payload);
  b.writeUInt32BE(8 + payload, 0);
  b.write(type, 4, "latin1");
  return b;
}

describe("scanFragmentedMp4", () => {
  let dir: string;
  let cleanup: () => void;
  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-hls-"));
  });
  afterEach(() => cleanup());

  it("finds the end of moov in the recorder-style fixtures", async () => {
    for (const fx of FIXTURES) {
      expect(await scanFragmentedMp4(fixturePath(fx.name))).toEqual({
        initEnd: fx.initEnd,
        size: fx.size,
      });
    }
  });

  it("handles 64-bit box sizes", async () => {
    const large = Buffer.alloc(16 + 4);
    large.writeUInt32BE(1, 0);
    large.write("moov", 4, "latin1");
    large.writeBigUInt64BE(20n, 8);
    const file = join(dir, "large.mp4");
    writeFileSync(file, Buffer.concat([box("ftyp", 8), large, box("moof", 4), box("mdat", 4)]));
    expect(await scanFragmentedMp4(file)).toEqual({ initEnd: 36, size: 60 });
  });

  it("rejects files that are not fragmented MP4 with media", async () => {
    const cases: Record<string, Buffer> = {
      "no-ftyp": Buffer.concat([box("moov", 8), box("moof")]),
      "no-moov": Buffer.concat([box("ftyp", 8), box("free", 8)]),
      "mdat-first": Buffer.concat([box("ftyp", 8), box("mdat", 8), box("moov", 8)]),
      "init-only": Buffer.concat([box("ftyp", 8), box("moov", 8)]),
      "bad-size": Buffer.concat([
        box("ftyp", 8),
        Buffer.from([0, 0, 0, 4, 0x6d, 0x6f, 0x6f, 0x76]),
      ]),
      overrun: Buffer.concat([box("ftyp", 8), Buffer.from([0, 0, 1, 0, 0x6d, 0x6f, 0x6f, 0x76])]),
      empty: Buffer.alloc(0),
    };
    for (const [name, bytes] of Object.entries(cases)) {
      const file = join(dir, `${name}.mp4`);
      writeFileSync(file, bytes);
      await expect(scanFragmentedMp4(file), name).rejects.toThrow();
    }
    await expect(scanFragmentedMp4(join(dir, "missing.mp4"))).rejects.toThrow(/ENOENT/);
  });
});

describe("LayoutCache", () => {
  it("scans each segment once, evicts the least recently used, does not cache failures", async () => {
    const layout: FragmentedLayout = { initEnd: 10, size: 100 };
    const scan = vi.fn(async (file: string) => {
      if (file === "bad") throw new Error("nope");
      return layout;
    });
    const cache = new LayoutCache({ max: 2, scan, size: async () => 100 });
    await cache.get(1, "a");
    await cache.get(1, "a");
    expect(scan).toHaveBeenCalledTimes(1);
    await cache.get(2, "b");
    await cache.get(1, "a"); // 1 is now the most recent
    await cache.get(3, "c"); // evicts 2
    expect(cache.size).toBe(2);
    await cache.get(1, "a");
    expect(scan).toHaveBeenCalledTimes(3);
    await cache.get(2, "b");
    expect(scan).toHaveBeenCalledTimes(4);
    await expect(cache.get(4, "bad")).rejects.toThrow();
    await expect(cache.get(4, "bad")).rejects.toThrow();
    expect(scan).toHaveBeenCalledTimes(6);
  });

  it("rescans when the file changed size or disappeared", async () => {
    let size: number | null = 100;
    const scan = vi.fn(async () => {
      if (size === null) throw new Error("ENOENT");
      return { initEnd: 10, size };
    });
    const cache = new LayoutCache({
      scan,
      size: async () => {
        if (size === null) throw new Error("ENOENT");
        return size;
      },
    });
    await cache.get(1, "a");
    size = 120;
    expect(await cache.get(1, "a")).toEqual({ initEnd: 10, size: 120 });
    size = null;
    await expect(cache.get(1, "a")).rejects.toThrow();
    expect(cache.size).toBe(0);
  });
});

describe("buildVodPlaylist", () => {
  it("matches the golden playlist (byte-range init maps, discontinuity per file)", () => {
    const t0 = Date.UTC(2026, 11, 1, 10, 0, 0);
    const playlist = buildVodPlaylist([
      {
        url: "/api/recordings/segments/7/file",
        startMs: t0,
        durationMs: 60_000,
        layout: { initEnd: 1214, size: 85531 },
      },
      {
        url: "/api/recordings/segments/8/file",
        startMs: t0 + 60_000,
        durationMs: 61_480,
        layout: { initEnd: 1214, size: 68061 },
      },
      {
        // after a 5 min gap
        url: "/api/recordings/segments/9/file",
        startMs: t0 + 421_480,
        durationMs: 3000,
        layout: { initEnd: 1300, size: 48607 },
      },
    ]);
    expect(playlist).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-PLAYLIST-TYPE:VOD",
        "#EXT-X-TARGETDURATION:63",
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-INDEPENDENT-SEGMENTS",
        '#EXT-X-MAP:URI="/api/recordings/segments/7/file",BYTERANGE="1214@0"',
        "#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:00:00.000Z",
        "#EXTINF:60.000,",
        "#EXT-X-BYTERANGE:84317@1214",
        "/api/recordings/segments/7/file",
        "#EXT-X-DISCONTINUITY",
        '#EXT-X-MAP:URI="/api/recordings/segments/8/file",BYTERANGE="1214@0"',
        "#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:01:00.000Z",
        "#EXTINF:61.480,",
        "#EXT-X-BYTERANGE:66847@1214",
        "/api/recordings/segments/8/file",
        "#EXT-X-DISCONTINUITY",
        '#EXT-X-MAP:URI="/api/recordings/segments/9/file",BYTERANGE="1300@0"',
        "#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:07:01.480Z",
        "#EXTINF:3.000,",
        "#EXT-X-BYTERANGE:47307@1300",
        "/api/recordings/segments/9/file",
        "#EXT-X-ENDLIST",
        "",
      ].join("\n"),
    );
  });

  it("raises the target duration for an overlong segment", () => {
    const playlist = buildVodPlaylist([
      { url: "/u", startMs: 0, durationMs: 70_100, layout: { initEnd: 1, size: 2 } },
    ]);
    expect(playlist).toContain("#EXT-X-TARGETDURATION:71\n");
  });
});

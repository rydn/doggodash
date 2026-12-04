import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { fakeCameras } from "../src/cameras.js";
import { DOG_PHOTO, ensureDogPhoto, ensureFixture } from "../src/fixtures.js";
import { filterGraph } from "../src/go2rtc-config.js";
import {
  DOG_WALK,
  DOG_WALK_SCENES,
  dogHeight,
  dogWalkAt,
  dogWalkFilters,
  dogWalkLayout,
  dogWalkPhase,
  filterPath,
  GARDEN_COLOUR,
  isDogWalkScene,
} from "../src/scenes.js";

const run = promisify(execFile);
const FFMPEG = existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg";
const tmp = mkdtempSync(join(tmpdir(), "dd-scene-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("dog-walk timeline", () => {
  const cycleMs = DOG_WALK.cycleS * 1000;
  const base = Math.ceil(1_800_000_000_000 / cycleMs) * cycleMs;

  it("is aligned to wall-clock time and walks in, rests, drops out, leaves and stays away", () => {
    const at = (s: number) => dogWalkPhase(base + s * 1000);
    expect(at(0)).toEqual({ phase: "entering", cycleStartMs: base, secondsIn: 0 });
    expect(at(7.9).phase).toBe("entering");
    expect(at(8).phase).toBe("resting");
    expect(at(DOG_WALK.dropoutS).phase).toBe("dropout");
    expect(at(DOG_WALK.backS - 0.1).phase).toBe("dropout");
    expect(at(DOG_WALK.backS).phase).toBe("resting");
    expect(at(DOG_WALK.leaveS).phase).toBe("leaving");
    expect(at(DOG_WALK.absentS).phase).toBe("absent");
    expect(at(DOG_WALK.cycleS)).toMatchObject({ phase: "entering", cycleStartMs: base + cycleMs });
    expect(dogWalkAt(base, DOG_WALK.leaveS)).toBe(base + DOG_WALK.leaveS * 1000);
  });

  it("rests long enough to become stationary (10 s) before the dropout, which outlasts 3 s", () => {
    expect(DOG_WALK.dropoutS - DOG_WALK.restS).toBeGreaterThanOrEqual(12);
    expect(DOG_WALK.backS - DOG_WALK.dropoutS).toBeGreaterThan(3);
    // Absent long enough for a moving track to end (3 s) before the dog walks in again.
    expect(DOG_WALK.cycleS - DOG_WALK.absentS).toBeGreaterThanOrEqual(10);
  });

  it("sizes the dog to about a third of the frame height", () => {
    expect(dogHeight(360)).toBe(126);
    expect(dogHeight(720)).toBe(252);
  });

  it("sizes the small dog to 12% of the frame height (even, at least 16 px)", () => {
    expect(dogHeight(720, 0.12)).toBe(86);
    expect(dogHeight(360, 0.12)).toBe(44);
    expect(dogHeight(1620, 0.12)).toBe(194);
    expect(dogHeight(100, 0.01)).toBe(16);
  });
});

describe("dog-walk scenes and layouts", () => {
  it("knows dog-walk (35%, resting on the lawn) and dog-walk-small (12%, at the centre)", () => {
    expect(dogWalkLayout()).toEqual({ heightFraction: DOG_WALK.heightFraction, rest: "lawn" });
    expect(dogWalkLayout({ scene: "dog-walk-small" })).toEqual({
      heightFraction: 0.12,
      rest: "centre",
    });
    expect(Object.keys(DOG_WALK_SCENES)).toEqual(["dog-walk", "dog-walk-small"]);
    expect(isDogWalkScene("dog-walk-small")).toBe(true);
    expect(isDogWalkScene("toString")).toBe(false);
  });

  it("lets heightFraction resize the dog of either scene", () => {
    expect(dogWalkLayout({ heightFraction: 0.2 })).toEqual({ heightFraction: 0.2, rest: "lawn" });
    expect(dogWalkLayout({ scene: "dog-walk-small", heightFraction: 0.08 })).toEqual({
      heightFraction: 0.08,
      rest: "centre",
    });
    expect(dogWalkLayout({ heightFraction: 1 }).heightFraction).toBe(1);
  });

  it.each([0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses heightFraction %s",
    (heightFraction) => {
      expect(() => dogWalkLayout({ heightFraction })).toThrow(/heightFraction must be in \(0, 1\]/);
    },
  );

  it("refuses an unknown scene", () => {
    expect(() => dogWalkLayout({ scene: "cat-walk" })).toThrow(/unknown dog-walk scene cat-walk/);
  });

  it("keeps the dog-walk graph as it was and moves the small dog to the frame centre", () => {
    const lawn = dogWalkFilters("/d.jpg", 360, "bg", "out");
    expect(lawn).toBe(dogWalkFilters("/d.jpg", 360, "bg", "out", DOG_WALK_SCENES["dog-walk"]));
    expect(lawn).toContain("scale=-2:126,");
    expect(lawn).toContain(":y='H-h-H/10':");
    const small = dogWalkFilters(
      "/d.jpg",
      720,
      "bg",
      "out",
      dogWalkLayout({ scene: "dog-walk-small" }),
    );
    expect(small).toContain("scale=-2:86,");
    expect(small).toContain(":y='(H-h)/2':");
    // Same timeline, same x: rests at (W-w)/2, so the box centre is the frame centre.
    expect(small.replace("(H-h)/2", "H-h-H/10").replace("scale=-2:86", "scale=-2:252")).toBe(
      dogWalkFilters("/d.jpg", 720, "bg", "out"),
    );
  });
});

describe("dog-walk filter graph", () => {
  const cameras = fakeCameras({ light: true, dogWalk: { image: "/data/fixtures/dog.jpg" } });
  const [fake1, fake2] = cameras;
  if (!fake1 || !fake2) throw new Error("two fake cameras expected");

  it("puts the scene on fake-1 only by default, on both of its streams", () => {
    expect(fake1.dogImage).toBe("/data/fixtures/dog.jpg");
    expect(fake2.dogImage).toBeUndefined();
    for (const stream of [fake1.main, fake1.sub]) {
      const graph = filterGraph(fake1, stream);
      expect(graph).toContain("movie='/data/fixtures/dog.jpg'");
      expect(graph).toMatch(new RegExp(`^color=c=${GARDEN_COLOUR}:size=${stream.width}x`));
      expect(graph).toContain(`scale=-2:${dogHeight(stream.height)}`);
      expect(graph).toContain(`mod(t,${DOG_WALK.cycleS})`);
      // The overlay sees Unix-time timestamps: it sits between the two setpts.
      const shift = graph.indexOf("RTCSTART");
      const overlay = graph.indexOf("overlay=");
      const back = graph.indexOf("setpts=PTS-STARTPTS");
      expect(shift).toBeLessThan(overlay);
      expect(overlay).toBeLessThan(back);
    }
    expect(filterGraph(fake2, fake2.sub)).not.toContain("movie=");
    expect(filterGraph(fake2, fake2.sub)).toMatch(/^testsrc=size=640x360/);
  });

  it("can put the scene on other cameras", () => {
    const both = fakeCameras({ dogWalk: { image: "/x/dog.jpg", cameras: ["fake-2"] } });
    expect(both.map((c) => c.dogImage)).toEqual([undefined, "/x/dog.jpg"]);
    expect(both.map((c) => c.dogLayout)).toEqual([undefined, dogWalkLayout()]);
  });

  it("puts the small scene on both streams of its cameras, sized per stream", () => {
    const cams = fakeCameras({
      light: true,
      dogWalk: { image: "/x/dog.jpg", scene: "dog-walk-small", cameras: ["fake-1", "fake-2"] },
    });
    for (const camera of cams) {
      expect(camera.dogLayout).toEqual({ heightFraction: 0.12, rest: "centre" });
      expect(filterGraph(camera, camera.main)).toContain("scale=-2:86,");
      expect(filterGraph(camera, camera.sub)).toContain("scale=-2:44,");
      expect(filterGraph(camera, camera.sub)).toContain(":y='(H-h)/2':");
    }
    const custom = fakeCameras({
      dogWalk: { image: "/x/dog.jpg", scene: "dog-walk-small", heightFraction: 0.1 },
    });
    // The full-size main stream (2880x1620): 10% is 162 lines.
    expect(filterGraph(custom[0] ?? fake1, custom[0]?.main ?? fake1.main)).toContain(
      "scale=-2:162,",
    );
    expect(() =>
      fakeCameras({ dogWalk: { image: "/x/dog.jpg", scene: "dog-walk-small", heightFraction: 2 } }),
    ).toThrow(/heightFraction/);
  });

  it("refuses image paths the filter syntax cannot carry", () => {
    expect(filterPath("/a b/dog.jpg")).toBe("'/a b/dog.jpg'");
    expect(() => filterPath("/a:b/dog.jpg")).toThrow(/unsupported/);
    expect(() => filterPath("/a'b/dog.jpg")).toThrow(/unsupported/);
  });
});

describe("pinned fixtures", () => {
  const body = Buffer.from("not really a dog");
  const hash = createHash("sha256").update(body).digest("hex");
  const fixture = { url: "https://example.invalid/dog.jpg", sha256: hash, name: "dog.jpg" };
  const fakeFetch = (res: Response | Error) =>
    (async () => {
      if (res instanceof Error) throw res;
      return res;
    }) as unknown as typeof fetch;

  it("downloads, verifies and keeps the file, then reuses it without fetching", async () => {
    const dir = join(tmp, "ok");
    const got = await ensureFixture(fixture, { dir, fetch: fakeFetch(new Response(body)) });
    expect(got).toEqual({ path: join(dir, "dog.jpg") });
    expect(readFileSync(join(dir, "dog.jpg"))).toEqual(body);
    const again = await ensureFixture(fixture, { dir, fetch: fakeFetch(new Error("no network")) });
    expect(again.path).toBe(join(dir, "dog.jpg"));
  });

  it("skips, without writing, on a hash mismatch, an HTTP error or no network", async () => {
    const dir = join(tmp, "bad");
    const wrong = await ensureFixture(fixture, {
      dir,
      fetch: fakeFetch(new Response("something else")),
    });
    expect(wrong.skip).toMatch(/sha256 .* expected/);
    expect(existsSync(join(dir, "dog.jpg"))).toBe(false);
    const http = await ensureFixture(fixture, {
      dir,
      fetch: fakeFetch(new Response("gone", { status: 404 })),
    });
    expect(http.skip).toMatch(/HTTP 404/);
    const offline = await ensureFixture(fixture, {
      dir,
      fetch: fakeFetch(new TypeError("fetch failed")),
    });
    expect(offline.skip).toMatch(/offline/);
  });

  it("replaces a local copy whose hash does not match", async () => {
    const dir = join(tmp, "stale");
    await ensureFixture(fixture, { dir, fetch: fakeFetch(new Response(body)) });
    writeFileSync(join(dir, "dog.jpg"), "tampered");
    const got = await ensureFixture(fixture, { dir, fetch: fakeFetch(new Response(body)) });
    expect(got.path).toBeDefined();
    expect(readFileSync(join(dir, "dog.jpg"))).toEqual(body);
  });

  it("pins the public-domain Commons photo", () => {
    expect(DOG_PHOTO.url).toMatch(/^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\//);
    expect(DOG_PHOTO.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

// Renders the real graph with ffmpeg: needs ffmpeg and the photo (fetched once; offline skips).
const photo = await ensureDogPhoto({ timeoutMs: 10_000 });
let ffmpegOk = true;
try {
  await run(FFMPEG, ["-hide_banner", "-version"]);
} catch {
  ffmpegOk = false;
}
if (!photo.path) console.warn(`scene render test skipped: ${photo.skip}`);
if (!ffmpegOk) console.warn("scene render test skipped: no ffmpeg");

describe.skipIf(!photo.path || !ffmpegOk)("dog-walk scene rendered by ffmpeg", () => {
  it("shows the photo exactly in the phases the timeline says, over a whole cycle", async () => {
    const [fake1] = fakeCameras({ light: true, dogWalk: { image: photo.path ?? "" } });
    if (!fake1) throw new Error("no camera");
    const SIZE = 640 * 360;
    const FRAMES = DOG_WALK.cycleS * 2;
    // Renders one frame per 0.5 s of one cycle as fast as ffmpeg can (no realtime filter);
    // `t` still starts at the wall clock (RTCSTART), so the timeline applies.
    const render = async (camera: typeof fake1, name: string) => {
      const file = join(tmp, `${name}.lavfi`);
      writeFileSync(file, filterGraph(camera, camera.sub).replace(",realtime", ",fps=2"));
      const startedMs = Date.now();
      const { stdout } = await run(
        FFMPEG,
        [
          ...["-hide_banner", "-loglevel", "error", "-/filter_complex", file],
          ...["-map", "[v]", "-frames:v", String(FRAMES), "-f", "rawvideo", "-pix_fmt", "gray"],
          ...["-", "-map", "[a]", "-t", "0.1", "-f", "null", "-"],
        ],
        { encoding: "buffer", maxBuffer: FRAMES * SIZE + 1024 },
      );
      return { startedMs, frames: stdout };
    };
    const dog = await render(fake1, "dog");
    expect(dog.frames.length).toBe(FRAMES * SIZE);
    const seen: Record<string, { min: number; max: number }> = {};
    for (let k = 0; k < FRAMES; k++) {
      // Frame k shows t = RTCSTART + k/2; RTCSTART is within a few 100 ms after startedMs.
      const at = (ms: number) => dogWalkPhase(dog.startedMs + k * 500 + ms).phase;
      const phase = at(0);
      if (at(1000) !== phase) continue; // too close to a phase boundary to judge
      // Pixels below the clock that are not lawn: the bottom-left pixel is always lawn.
      const lawn = dog.frames[(k + 1) * SIZE - 640] ?? 0;
      let changed = 0;
      for (let i = k * SIZE + 80 * 640; i < (k + 1) * SIZE; i++) {
        if (Math.abs((dog.frames[i] ?? 0) - lawn) > 24) changed++;
      }
      const prev = seen[phase] ?? { min: Number.POSITIVE_INFINITY, max: 0 };
      seen[phase] = { min: Math.min(prev.min, changed), max: Math.max(prev.max, changed) };
    }
    // The resting dog is ~160x126 = 20k pixels, much of it unlike the lawn.
    expect(seen["resting"]?.min).toBeGreaterThan(8000);
    expect(seen["dropout"]?.max).toBe(0);
    expect(seen["absent"]?.max).toBe(0);
    expect(seen["entering"]?.max).toBeGreaterThan(3000);
  }, 60_000);

  it("walks the small dog along the middle and rests it on the frame centre (the tile seams)", async () => {
    const [fake1] = fakeCameras({
      light: true,
      dogWalk: { image: photo.path ?? "", scene: "dog-walk-small" },
    });
    if (!fake1) throw new Error("no camera");
    const [W, H] = [640, 360];
    const SIZE = W * H;
    const FRAMES = DOG_WALK.cycleS * 2;
    const file = join(tmp, "small.lavfi");
    writeFileSync(file, filterGraph(fake1, fake1.sub).replace(",realtime", ",fps=2"));
    const startedMs = Date.now();
    const { stdout: frames } = await run(
      FFMPEG,
      [
        ...["-hide_banner", "-loglevel", "error", "-/filter_complex", file],
        ...["-map", "[v]", "-frames:v", String(FRAMES), "-f", "rawvideo", "-pix_fmt", "gray"],
        ...["-", "-map", "[a]", "-t", "0.1", "-f", "null", "-"],
      ],
      { encoding: "buffer", maxBuffer: FRAMES * SIZE + 1024 },
    );
    expect(frames.length).toBe(FRAMES * SIZE);
    /** Bounding box of the pixels below the clock (row 80 on) that are not lawn. */
    const box = (k: number) => {
      const lawn = frames[(k + 1) * SIZE - W] ?? 0;
      let [x0, y0, x1, y1] = [W, H, -1, -1];
      for (let y = 80; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (Math.abs((frames[k * SIZE + y * W + x] ?? 0) - lawn) <= 24) continue;
          [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
        }
      }
      return x1 < 0
        ? null
        : { cx: (x0 + x1 + 1) / 2, cy: (y0 + y1 + 1) / 2, w: x1 - x0 + 1, h: y1 - y0 + 1 };
    };
    const byPhase: Record<string, Array<ReturnType<typeof box>>> = {};
    for (let k = 0; k < FRAMES; k++) {
      const at = (ms: number) => dogWalkPhase(startedMs + k * 500 + ms).phase;
      const phase = at(0);
      if (at(1000) !== phase) continue; // too close to a phase boundary to judge
      byPhase[phase] = [...(byPhase[phase] ?? []), box(k)];
    }
    const resting = byPhase["resting"] ?? [];
    expect(resting.length).toBeGreaterThan(10);
    for (const b of resting) {
      // 44 lines high (12% of 360), centred on the frame centre: across both tile seams.
      expect(b).not.toBeNull();
      expect(Math.abs((b?.cx ?? 0) - W / 2)).toBeLessThanOrEqual(3);
      expect(Math.abs((b?.cy ?? 0) - H / 2)).toBeLessThanOrEqual(3);
      expect(b?.h).toBeGreaterThanOrEqual(36);
      expect(b?.h).toBeLessThanOrEqual(dogHeight(H, 0.12));
    }
    const entering = (byPhase["entering"] ?? []).filter((b) => b !== null);
    expect(entering.length).toBeGreaterThan(5);
    for (const b of entering) expect(Math.abs((b?.cy ?? 0) - H / 2)).toBeLessThanOrEqual(3);
    expect(byPhase["dropout"]?.every((b) => b === null)).toBe(true);
    expect(byPhase["absent"]?.every((b) => b === null)).toBe(true);
  }, 60_000);
});

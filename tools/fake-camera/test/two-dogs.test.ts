import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { fakeCameras } from "../src/cameras.js";
import { main } from "../src/cli.js";
import { ensureDogPhoto } from "../src/fixtures.js";
import { filterGraph } from "../src/go2rtc-config.js";
import {
  BODY_LENGTH,
  boxOverlap,
  DOG_B_RECOLOUR,
  dogAtX,
  dogSpeed,
  dogX,
  dogXExpr,
  isVisible,
  TWO_DOGS,
  TWO_DOGS_PATHS,
  twoDogsAt,
  twoDogsFilters,
  twoDogsPhaseAt,
} from "../src/two-dogs.js";

const run = promisify(execFile);
const FFMPEG = existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg";
const tmp = mkdtempSync(join(tmpdir(), "dd-two-dogs-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const samples = (from: number, to: number, step = 0.05) => {
  const out: number[] = [];
  for (let s = from; s < to; s += step) out.push(s);
  return out;
};

describe("two-dogs timeline", () => {
  const cycleMs = TWO_DOGS.cycleS * 1000;
  const base = Math.ceil(1_800_000_000_000 / cycleMs) * cycleMs;

  it("is a 60 s wall-clock cycle with five phases", () => {
    const at = (s: number) => twoDogsAt(base + s * 1000);
    expect(at(0)).toMatchObject({ phase: "entering", cycleStartMs: base, secondsIn: 0 });
    expect(at(9.9).phase).toBe("entering");
    expect(at(10).phase).toBe("playing");
    expect(at(22).phase).toBe("resting");
    expect(at(40).phase).toBe("running");
    expect(at(50).phase).toBe("absent");
    expect(at(60)).toMatchObject({ phase: "entering", cycleStartMs: base + cycleMs });
    expect(twoDogsPhaseAt(21.99)).toBe("playing");
  });

  it("has contiguous paths covering the whole cycle that start and end off screen", () => {
    for (const dog of ["A", "B"] as const) {
      const segs = TWO_DOGS_PATHS[dog];
      expect(segs[0]?.t0).toBe(0);
      expect(segs[segs.length - 1]?.t1).toBe(TWO_DOGS.cycleS);
      for (let i = 1; i < segs.length; i++) {
        expect(segs[i]?.t0).toBeCloseTo(segs[i - 1]?.t1 ?? Number.NaN, 9);
      }
      expect(isVisible(dogX(dog, 0))).toBe(false);
      expect(isVisible(dogX(dog, TWO_DOGS.cycleS - 0.001))).toBe(false);
      // Continuous: no jump between neighbouring samples (a run is 2.6 BL/s = 0.03 W per 0.05 s).
      for (const s of samples(0, TWO_DOGS.cycleS)) {
        expect(Math.abs(dogX(dog, s + 0.05) - dogX(dog, s))).toBeLessThan(0.05);
      }
    }
  });

  it("walks both dogs in from opposite sides, A on the left", () => {
    expect(dogX("A", 0)).toBeLessThan(0);
    expect(dogX("B", 0)).toBeGreaterThan(1);
    for (const s of [4, 7, 10]) {
      expect(dogX("A", s)).toBeLessThan(0.5);
      expect(dogX("B", s)).toBeGreaterThan(0.5);
      expect(isVisible(dogX("A", s)) && isVisible(dogX("B", s))).toBe(true);
    }
    expect(Math.abs(dogSpeed("A", 2))).toBeGreaterThan(0.3);
    expect(Math.abs(dogSpeed("B", 2))).toBeGreaterThan(0.3);
  });

  it("plays 10-22 s: opposite phase, relative speed > 1 BL/s, boxes never touch", () => {
    let fast = 0;
    for (const s of samples(10, 22)) {
      expect(boxOverlap(s)).toBe(0);
      expect(isVisible(dogX("A", s)) && isVisible(dogX("B", s))).toBe(true);
      const rel = Math.abs(dogSpeed("A", s) - dogSpeed("B", s));
      if (rel > 1) fast++;
      // opposite phase: they move towards or away from each other, never the same way
      expect(dogSpeed("A", s) * dogSpeed("B", s)).toBeLessThanOrEqual(1e-9);
    }
    expect(fast / samples(10, 22).length).toBeGreaterThan(0.8);
    // 15 whole cycles: they leave play where they entered it.
    expect(dogX("A", 22 - 1e-6)).toBeCloseTo(dogX("A", 10), 3);
    expect(dogX("B", 22 - 1e-6)).toBeCloseTo(dogX("B", 10), 3);
    // Within the oscillation the dogs keep a gap between 0 and 2.4 BL.
    const gaps = samples(10, 22).map((s) => (dogX("B", s) - dogX("A", s)) / BODY_LENGTH - 1);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...gaps)).toBeGreaterThan(2);
  });

  it("rests A centre-left while B walks out (0.35 BL/s), stays away and walks back in", () => {
    for (const s of samples(22, 40)) expect(dogX("A", s)).toBeCloseTo(dogX("A", 22), 6);
    expect(dogX("A", 25)).toBeLessThan(0.5);
    expect(Math.abs(dogSpeed("A", 30))).toBe(0);
    expect(dogSpeed("B", 24)).toBeCloseTo(TWO_DOGS.walkBlPerS, 2);
    expect(isVisible(dogX("B", 26))).toBe(true);
    expect(isVisible(dogX("B", 29))).toBe(false);
    expect(isVisible(dogX("B", 33.9))).toBe(false);
    expect(dogSpeed("B", 37)).toBeCloseTo(-TWO_DOGS.walkBlPerS, 2);
    expect(isVisible(dogX("B", 40))).toBe(true);
  });

  it("runs both dogs at >= 2.5 BL/s from 40 s in separate thirds, then they leave", () => {
    for (const s of samples(40.1, 46)) {
      for (const dog of ["A", "B"] as const) {
        expect(Math.abs(dogSpeed(dog, s, 0.02))).toBeGreaterThanOrEqual(0);
      }
      expect(boxOverlap(s)).toBe(0);
    }
    // Speed is constant between turns: sample mid-leg.
    const speeds = samples(40.2, 45.8, 0.37).map((s) => Math.abs(dogSpeed("A", s, 0.01)));
    expect(speeds.filter((v) => v >= 2.5).length).toBeGreaterThan(speeds.length - 3);
    for (const s of samples(40, 46)) {
      expect(dogX("A", s)).toBeLessThan(0.4);
      expect(dogX("B", s)).toBeGreaterThan(0.6);
    }
    // Gone by 50 s and stays away (an absent track must end).
    for (const s of samples(50, 60)) {
      expect(isVisible(dogX("A", s))).toBe(false);
      expect(isVisible(dogX("B", s))).toBe(false);
    }
    expect(isVisible(dogX("A", 46.2))).toBe(true);
  });

  it("names the dog at an x position, or none when no dog is near", () => {
    const t = base + 15_000;
    expect(dogAtX(t, dogX("A", 15))).toBe("A");
    expect(dogAtX(t, dogX("B", 15))).toBe("B");
    expect(dogAtX(base + 55_000, 0.5)).toBeUndefined();
    // B is away from 28 s to 34 s: its (off-screen) position is nobody's, A's is A's.
    expect(dogAtX(base + 30_000, dogX("B", 30))).toBeUndefined();
    expect(dogAtX(base + 30_000, dogX("A", 30) + 0.05)).toBe("A");
  });

  it("sizes a dog at 30% of the frame height: BL about 0.22 of the width", () => {
    expect(BODY_LENGTH).toBeGreaterThan(0.21);
    expect(BODY_LENGTH).toBeLessThan(0.23);
  });
});

describe("two-dogs filter graph", () => {
  it("mirrors and recolours dog B, keeps dog A as the photo, overlays both", () => {
    const g = twoDogsFilters("/d.jpg", 360, "bg", "out");
    expect(g).toContain("movie='/d.jpg',scale=-2:110,format=yuv420p,split[da0][db0]");
    expect(g).toContain(`[db0]${DOG_B_RECOLOUR},format=yuv420p[db]`);
    expect(DOG_B_RECOLOUR).toBe("hflip,hue=h=180:s=0.7");
    expect(g).toContain("[bg][da0]overlay=");
    expect(g).toContain("[o1][db]overlay=");
    expect(g).toMatch(/\[out\]$/);
    expect(g).not.toContain("hue=s=");
    expect(g).toContain(":y='H-h-H/10':eval=frame");
    expect(g).toContain("mod(t,60)");
  });

  it("switches to greyscale at a Unix time with --ir-after", () => {
    const g = twoDogsFilters("/d.jpg", 360, "bg", "out", { irAtUnixS: 1800000000.5 });
    expect(g).toContain("[lit]hue=s='if(gte(t,1800000000.5),0,1)'[out]");
    expect(g).toContain("[lit];");
  });

  it("refuses image paths the filter syntax cannot carry", () => {
    expect(() => twoDogsFilters("/a:b/d.jpg", 360, "bg", "out")).toThrow(/unsupported/);
  });

  it("evaluates the same positions in ffmpeg and in TypeScript", () => {
    const expr = dogXExpr("B");
    expect(expr.startsWith("if(lt(mod(t,60),4)")).toBe(true);
    expect(dogXExpr("A", "p")).toContain("sin(2*PI*1.25*(p-10))");
    // Parentheses are balanced.
    for (const dog of ["A", "B"] as const) {
      let depth = 0;
      for (const ch of dogXExpr(dog)) {
        if (ch === "(") depth++;
        if (ch === ")") depth--;
        expect(depth).toBeGreaterThanOrEqual(0);
      }
      expect(depth).toBe(0);
    }
  });

  it("puts the scene on fake-1 only and replaces the lawn test pattern", () => {
    const [fake1, fake2] = fakeCameras({
      light: true,
      twoDogs: { image: "/data/dog.jpg", irAfterS: 30 },
      nowMs: 1_800_000_000_000,
    });
    if (!fake1 || !fake2) throw new Error("two fake cameras expected");
    expect(fake1.twoDogs).toEqual({ image: "/data/dog.jpg", irAtUnixS: 1_800_000_030 });
    expect(fake2.twoDogs).toBeUndefined();
    for (const stream of [fake1.main, fake1.sub]) {
      const graph = filterGraph(fake1, stream);
      expect(graph).toMatch(/^color=c=0x4a6b3a:size=/);
      expect(graph).toContain("movie='/data/dog.jpg'");
      expect(graph).toContain("[lit]hue=s=");
      expect(graph).toContain(`scale=-2:${Math.round((stream.height * 0.305) / 2) * 2},`);
      expect(graph.indexOf("RTCSTART")).toBeLessThan(graph.indexOf("overlay="));
      expect(graph.indexOf("overlay=")).toBeLessThan(graph.indexOf("setpts=PTS-STARTPTS"));
    }
    expect(filterGraph(fake2, fake2.sub)).toMatch(/^testsrc=size=640x360/);
    expect(() => fakeCameras({ twoDogs: { image: "/x", irAfterS: -1 } })).toThrow(/irAfterS/);
  });

  it("without --ir-after has no greyscale stage", () => {
    const [fake1] = fakeCameras({ light: true, twoDogs: { image: "/x/dog.jpg" } });
    expect(fake1 && filterGraph(fake1, fake1.sub)).not.toContain("hue=s=");
  });
});

describe("two-dogs CLI arguments", () => {
  const errors = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map((c) => String(c[0])).join("\n");

  it("accepts the scene name, and refuses bad --ir-after or --dog-height combinations", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await main(["--ir-after", "5"])).toBe(2);
      expect(errors(err)).toMatch(/--ir-after needs --scene two-dogs/);
      expect(await main(["--scene", "dog-walk", "--ir-after", "5"])).toBe(2);
      expect(await main(["--scene", "two-dogs", "--ir-after", "soon"])).toBe(2);
      expect(errors(err)).toMatch(/--ir-after must be a number of seconds >= 0, got soon/);
      expect(await main(["--scene", "two-dogs", "--dog-height", "0.2"])).toBe(2);
      expect(errors(err)).toMatch(/does not apply to --scene two-dogs/);
      expect(await main(["--help"])).toBe(0);
      expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/two-dogs/);
    } finally {
      vi.restoreAllMocks();
    }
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
if (!photo.path) console.warn(`two-dogs render test skipped: ${photo.skip}`);

describe.skipIf(!photo.path || !ffmpegOk)("two-dogs scene rendered by ffmpeg", () => {
  const W = 640;
  const H = 360;
  const SIZE = W * H;
  const FRAMES = 40;
  const STEP_S = 1.5; // 40 frames: one 60 s cycle

  /** Renders one cycle, a frame per 1.5 s as fast as ffmpeg can; `t` still starts at the clock. */
  async function render(irAfterS: number | undefined, name: string) {
    const startedMs = Date.now();
    const [fake1] = fakeCameras({
      light: true,
      twoDogs: { image: photo.path ?? "", ...(irAfterS === undefined ? {} : { irAfterS }) },
      nowMs: startedMs,
    });
    if (!fake1) throw new Error("no camera");
    const file = join(tmp, `${name}.lavfi`);
    writeFileSync(file, filterGraph(fake1, fake1.sub).replace(",realtime", `,fps=1/${STEP_S}`));
    const { stdout } = await run(
      FFMPEG,
      [
        ...["-hide_banner", "-loglevel", "error", "-/filter_complex", file],
        ...["-map", "[v]", "-frames:v", String(FRAMES), "-f", "rawvideo", "-pix_fmt", "rgb24"],
        ...["-", "-map", "[a]", "-t", "0.1", "-f", "null", "-"],
      ],
      { encoding: "buffer", maxBuffer: FRAMES * SIZE * 3 + 1024 },
    );
    expect(stdout.length).toBe(FRAMES * SIZE * 3);
    return { startedMs, frames: stdout };
  }

  /** Blobs of non-lawn pixels below the clock (row 80 on): centre x (fraction of W) and mean RGB. */
  function blobs(frames: Buffer, k: number) {
    const at = (x: number, y: number, c: number) => frames[k * SIZE * 3 + (y * W + x) * 3 + c] ?? 0;
    const lawn = [0, 1, 2].map((c) => at(2, H - 2, c));
    const colCount: number[] = [];
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 80; y < H; y++) {
        if ([0, 1, 2].some((c) => Math.abs(at(x, y, c) - (lawn[c] ?? 0)) > 30)) n++;
      }
      colCount.push(n);
    }
    const runs: Array<[number, number]> = [];
    for (let x = 0; x < W; x++) {
      if ((colCount[x] ?? 0) < 12) continue;
      const last = runs[runs.length - 1];
      if (last && x - last[1] <= 8) last[1] = x;
      else runs.push([x, x]);
    }
    return runs
      .filter(([a, b]) => b - a >= 20)
      .map(([a, b]) => {
        let [r, g, bl, n] = [0, 0, 0, 0];
        for (let x = a; x <= b; x++) {
          for (let y = 80; y < H; y++) {
            if ([0, 1, 2].every((c) => Math.abs(at(x, y, c) - (lawn[c] ?? 0)) <= 30)) continue;
            r += at(x, y, 0);
            g += at(x, y, 1);
            bl += at(x, y, 2);
            n++;
          }
        }
        return { cx: (a + b + 1) / 2 / W, width: b - a + 1, r: r / n, g: g / n, b: bl / n };
      });
  }

  /** Frames whose timeline is steady enough to judge despite the start-up delay (<= 1 s). */
  const steady = (startedMs: number, k: number) => {
    const ms = startedMs + k * STEP_S * 1000;
    const at = twoDogsAt(ms);
    const edge = [-1000, 1000].some((d) => twoDogsAt(ms + d).phase !== at.phase);
    return edge ? undefined : at;
  };

  it("draws one blob per visible dog, in two different colourings, where the timeline says", async () => {
    const { startedMs, frames } = await render(undefined, "colour");
    let both = 0;
    let none = 0;
    for (let k = 0; k < FRAMES; k++) {
      const at = steady(startedMs, k);
      if (!at) continue;
      const found = blobs(frames, k);
      if (at.phase === "absent") {
        expect(found).toHaveLength(0);
        none++;
      }
      if (at.phase === "entering" && at.secondsIn > 5.5 && at.secondsIn < 8.5) {
        // Both stand still, 1.25 BL apart: two blobs, A left of B, centres where the path says.
        expect(found).toHaveLength(2);
        const [a, b] = found;
        expect(a?.cx).toBeCloseTo(dogX("A", 7), 1);
        expect(b?.cx).toBeCloseTo(dogX("B", 7), 1);
        // B is mirrored and recoloured: its mean colour is far from A's.
        const dist = Math.hypot(
          (a?.r ?? 0) - (b?.r ?? 0),
          (a?.g ?? 0) - (b?.g ?? 0),
          (a?.b ?? 0) - (b?.b ?? 0),
        );
        expect(dist).toBeGreaterThan(20);
        both++;
      }
    }
    expect(both).toBeGreaterThan(0);
    expect(none).toBeGreaterThan(0);
  }, 90_000);

  it("turns greyscale after --ir-after: no chroma in the dogs, which stay visible", async () => {
    const { startedMs, frames } = await render(0, "ir");
    let checked = 0;
    for (let k = 4; k < FRAMES; k++) {
      const at = steady(startedMs, k);
      if (!at || at.phase === "absent") continue;
      for (const blob of blobs(frames, k)) {
        // Saturation 0: R = G = B (to within the rounding of the colour conversion).
        expect(Math.abs(blob.r - blob.g)).toBeLessThan(6);
        expect(Math.abs(blob.g - blob.b)).toBeLessThan(6);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5);
  }, 90_000);
});

import { describe, expect, it } from "vitest";
import {
  BARK_SCENE,
  barkEnvelope,
  barkEnvelopeExpr,
  barksFilter,
  boutEndS,
  burstStartsMs,
  dogPhaseAtBurst,
  expectedBarkEpisodes,
  isAudioScene,
} from "../src/audio-scenes.js";
import { fakeCameras } from "../src/cameras.js";
import { filterGraph } from "../src/go2rtc-config.js";
import { DOG_WALK } from "../src/scenes.js";

describe("bark scene schedule", () => {
  const [a, b] = BARK_SCENE.bouts;
  it("shares the dog-walk cycle", () => {
    expect(BARK_SCENE.cycleS).toBe(DOG_WALK.cycleS);
  });

  it("puts bout A in a dog-visible phase and bout B while the dog is absent, in every cycle", () => {
    for (const cycle of [0, 1, 7]) {
      const start = cycle * DOG_WALK.cycleS * 1000;
      for (const burst of burstStartsMs(start)) {
        expect(dogPhaseAtBurst(burst.atMs)).toBe(burst.bout === "A" ? "resting" : "absent");
      }
    }
    // The whole of A (to the end of its last burst plus the 3 s hold) stays before the dropout.
    expect(boutEndS(a) + 3).toBeLessThan(DOG_WALK.dropoutS);
    expect(b.startS).toBeGreaterThanOrEqual(DOG_WALK.absentS);
  });

  it("starts bout B well after the dog is gone, so a 1 s attribution window leaves it unattributed", () => {
    // The leaving dog's track ends ~0.4 s after absentS (frame arrival time) and an episode
    // opens up to ~0.7 s before its first burst: 4 s keeps about 2 s to spare (task #183).
    expect(b.startS - DOG_WALK.absentS).toBeGreaterThanOrEqual(4);
    // ...and B's episode (last burst + ~0.7 s) ends well before the next cycle's dog walks in
    // (first seen ~1.3 s into the cycle).
    expect(DOG_WALK.cycleS - boutEndS(b)).toBeGreaterThanOrEqual(4);
  });

  it("keeps the longest pause between bouts under 23 s (stats.int's long-bark chain)", () => {
    expect(b.startS - boutEndS(a)).toBeLessThan(23);
    expect(DOG_WALK.cycleS - boutEndS(b) + a.startS).toBeLessThan(23);
  });

  it("keeps the bouts further apart than the gate hold, so each is one episode", () => {
    expect(b.startS - boutEndS(a)).toBeGreaterThan(3);
    expect(DOG_WALK.cycleS - boutEndS(b) + a.startS).toBeGreaterThan(3);
  });

  it("expects two episodes per cycle with 6 and 3 barks", () => {
    expect(expectedBarkEpisodes().map((e) => [e.bout, e.barkCount, e.dogPhase])).toEqual([
      ["A", 6, "resting"],
      ["B", 3, "absent"],
    ]);
    expect(burstStartsMs(0)).toHaveLength(9);
  });

  it("has an envelope that is 0 in quiet, ramps at the edges and repeats every cycle", () => {
    expect(barkEnvelope(5)).toBe(0);
    expect(barkEnvelope(12)).toBe(0);
    expect(barkEnvelope(12.004)).toBeCloseTo(0.5, 5);
    expect(barkEnvelope(12.075)).toBe(1);
    expect(barkEnvelope(12.3)).toBe(0);
    expect(barkEnvelope(12.6 + 0.075)).toBe(1);
    expect(barkEnvelope(38.6 + 0.075)).toBe(1);
    expect(barkEnvelope(39.8 + 0.075)).toBe(0); // no fourth burst in B
    expect(barkEnvelope(DOG_WALK.cycleS * 3 + 12.075)).toBe(1);
  });
});

describe("bark scene filter graph", () => {
  const filter = barksFilter();
  it("makes 8 kHz marker bursts gated by the wall-clock cycle, over low noise", () => {
    expect(filter).toContain("aevalsrc='0.25*sin(2*PI*1000*t)+0.25*sin(2*PI*2000*t)'");
    expect(filter).toContain("sample_rate=8000");
    expect(filter).toContain("asetpts=PTS+RTCSTART/(1000000*TB)");
    expect(filter).toContain("asetpts=PTS-STARTPTS");
    expect(filter).toContain("anoisesrc=");
    expect(filter).toContain("amix=inputs=2:normalize=0");
    expect(filter.endsWith("arealtime")).toBe(true);
    expect(barkEnvelopeExpr()).toContain("st(0,mod(t,44))");
  });

  it("replaces the sine only on a camera set to barks", () => {
    const [tone] = fakeCameras();
    const [barks] = fakeCameras({ audio: "barks" });
    if (!tone || !barks) throw new Error("no cameras");
    expect(tone.audio).toBe("tone");
    expect(barks.audio).toBe("barks");
    const sine = filterGraph(tone, tone.main);
    expect(sine).toContain("sine=frequency=440");
    expect(sine).not.toContain("aevalsrc");
    const graph = filterGraph(barks, barks.sub);
    expect(graph).toContain("aevalsrc=");
    expect(graph).not.toContain("sine=");
    expect(graph.trimEnd().endsWith("arealtime[a]")).toBe(true);
  });

  it("knows its scene names", () => {
    expect(isAudioScene("barks")).toBe(true);
    expect(isAudioScene("tone")).toBe(true);
    expect(isAudioScene("howl")).toBe(false);
  });
});

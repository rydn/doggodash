// Audio scenes of the fake camera. "tone" is the default sine per camera (cameras.ts). "barks" is
// the bark scene: marker bursts (1 kHz + 2 kHz, 150 ms, 8 ms ramps; the daemon's ToneTagger
// signal) on a wall-clock schedule over -60 dBFS noise, synthetic only. The schedule shares the
// dog-walk cycle (DOG_WALK.cycleS), so a test can tell from the clock which dog phase a bout
// falls in: bout A while the dog rests in view, bout B while it is absent.

import { DOG_WALK, type DogWalkPhase, dogWalkPhase } from "./scenes.js";

export const AUDIO_SCENES = ["tone", "barks"] as const;
export type AudioScene = (typeof AUDIO_SCENES)[number];

export function isAudioScene(name: string): name is AudioScene {
  return (AUDIO_SCENES as readonly string[]).includes(name);
}

export interface BarkBout {
  /** Test-facing name. */
  name: "A" | "B";
  /** Seconds into the cycle at which the first burst starts. */
  startS: number;
  /** Bursts in the bout. */
  count: number;
  /** Seconds from one burst start to the next. */
  gapS: number;
  /** The dog phase the whole bout is meant to fall in. */
  dogPhase: DogWalkPhase;
}

export const BARK_SCENE = {
  /** Same cycle as the dog-walk scene, so bouts line up with its phases. */
  cycleS: DOG_WALK.cycleS,
  /** Burst length and edge ramp, seconds. */
  burstS: 0.15,
  rampS: 0.008,
  /** Marker tones, Hz. */
  tonesHz: [1000, 2000],
  /** Amplitude of each tone (full scale 1), and of the uniform noise peak (0.00173: -60 dBFS rms). */
  toneAmp: 0.25,
  noiseAmp: 0.00173,
  sampleRate: 8000,
  bouts: [
    // Dog resting in view (8-21 s): 12.0, 12.6 ... 15.0 s.
    { name: "A", startS: 12, count: 6, gapS: 0.6, dogPhase: "resting" },
    // Dog gone (34-44 s): 38.0, 38.6, 39.2 s. Not earlier: the leaving dog's track ends ~34.4 s
    // (frame arrival time), an episode opens up to ~0.7 s before its first burst, and the bark
    // suite attributes within 1 s, so at 36 s bout B was "visible" in some cycles (task #183).
    // A and B moved together, so the gaps between bouts (22.85 s, 16.65 s) did not change.
    { name: "B", startS: 38, count: 3, gapS: 0.6, dogPhase: "absent" },
  ],
} as const satisfies { bouts: readonly BarkBout[] } & Record<string, unknown>;

/** End of the last burst of a bout, seconds into the cycle. */
export function boutEndS(bout: BarkBout): number {
  return bout.startS + (bout.count - 1) * bout.gapS + BARK_SCENE.burstS;
}

/**
 * What a correct pipeline reports per cycle with a gate hold of `holdS`: one episode per bout
 * (the bouts are more than a hold apart), spanning first burst start to last burst end plus the
 * hold, with `count` bursts (marker bursts count as barks).
 */
export function expectedBarkEpisodes(holdS = 3): Array<{
  bout: "A" | "B";
  startS: number;
  endS: number;
  barkCount: number;
  dogPhase: DogWalkPhase;
}> {
  return BARK_SCENE.bouts.map((b) => ({
    bout: b.name,
    startS: b.startS,
    endS: boutEndS(b) + holdS,
    barkCount: b.count,
    dogPhase: b.dogPhase,
  }));
}

/** Burst envelope (0..1) at `secondsIn` the cycle: the numeric twin of barkEnvelopeExpr. */
export function barkEnvelope(secondsIn: number): number {
  const { cycleS, burstS, rampS } = BARK_SCENE;
  const u = ((secondsIn % cycleS) + cycleS) % cycleS;
  for (const b of BARK_SCENE.bouts) {
    if (u < b.startS || u >= boutEndS(b)) continue;
    const x = (u - b.startS) % b.gapS;
    if (x < burstS) return Math.max(0, Math.min(1, x / rampS, (burstS - x) / rampS));
  }
  return 0;
}

/** Start (Unix ms) of every burst in the cycle that starts at `cycleStartMs`. */
export function burstStartsMs(cycleStartMs: number): Array<{ bout: "A" | "B"; atMs: number }> {
  return BARK_SCENE.bouts.flatMap((b) =>
    Array.from({ length: b.count }, (_, i) => ({
      bout: b.name,
      atMs: cycleStartMs + Math.round((b.startS + i * b.gapS) * 1000),
    })),
  );
}

/** The dog phase on screen at the start of a burst; a sanity link between the two schedules. */
export function dogPhaseAtBurst(atMs: number): DogWalkPhase {
  return dogWalkPhase(atMs).phase;
}

function num(x: number): string {
  return String(Number(x.toFixed(6)));
}

/** ffmpeg volume expression (per frame, `t` = wall-clock Unix seconds) of the burst envelope. */
export function barkEnvelopeExpr(): string {
  const { cycleS, burstS, rampS } = BARK_SCENE;
  const terms = BARK_SCENE.bouts.map((b) => {
    const end = num(boutEndS(b));
    const x = `mod(ld(0)-${num(b.startS)},${num(b.gapS)})`;
    return (
      `between(ld(0),${num(b.startS)},${end})*lt(${x},${num(burstS)})` +
      `*min(1,min(${x}/${num(rampS)},(${num(burstS)}-${x})/${num(rampS)}))`
    );
  });
  return `st(0,mod(t,${num(cycleS)}));${terms.join("+")}`;
}

/**
 * lavfi audio chain for the bark scene, ending in the pad `[a]`-ready stream (no label): 8 kHz
 * mono, real time. Tones are gated by the wall-clock envelope (the pts is shifted to Unix time
 * for the gate, like the video's RTCSTART shift, then back to 0) and mixed with a quiet noise.
 */
export function barksFilter(): string {
  const { tonesHz, toneAmp, noiseAmp, sampleRate } = BARK_SCENE;
  const tones = tonesHz.map((f) => `${num(toneAmp)}*sin(2*PI*${f}*t)`).join("+");
  return (
    `aevalsrc='${tones}':sample_rate=${sampleRate}:nb_samples=40,` +
    "asetpts=PTS+RTCSTART/(1000000*TB)," +
    `volume='${barkEnvelopeExpr()}':eval=frame,` +
    "asetpts=PTS-STARTPTS[bt];\n" +
    `anoisesrc=color=white:amplitude=${num(noiseAmp)}:sample_rate=${sampleRate}:nb_samples=320[bn];\n` +
    "[bt][bn]amix=inputs=2:normalize=0:duration=longest,arealtime"
  );
}

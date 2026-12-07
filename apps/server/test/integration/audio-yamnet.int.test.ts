// Phase 3 (T13): real YAMNet on the fake cameras' synthetic bark scene, with the REAL dd-daemon.
// Only when models/yamnet.onnx (or DD_YAMNET_MODEL) exists, besides what audio.int.test.ts needs.
// YAMNet scores the marker bursts (they open the energy/flux gate) and raises no episode: it does
// not hear synthetic sounds as a dog. A plain sine would not even open the gate (the floor follows
// it). RUN_INT=full also measures the CPU the audio path costs (daemon delta audio on/off plus the
// readers, four whole scene cycles); RUN_INT=1 only checks that switching audio off and on stops
// and starts the readers. Its own ports: it runs beside audio.int.test.ts.
import { join } from "node:path";
import { type FakeCamera, type FakePorts, startFakeCamera } from "@doggodash/fake-camera";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAreas } from "../../src/services.js";
import { tempDir } from "../helpers.js";
import {
  AUDIO_GATE_HOLD_MS,
  CAMERAS,
  CYCLE_MS,
  camerasYaml,
  cpuSeconds,
  DAEMON_BIN,
  MAX_SESSIONS,
  probes,
  RTSP_PASS,
  RTSP_USER,
  run,
  serverYaml,
  sha256Of,
  sleep,
  YAMNET,
  yamnetMissing,
} from "./audio-scene.js";
import {
  FFMPEG,
  GO2RTC,
  RUN_INT_FULL,
  type Stack,
  startStack,
  waitFor,
  writeConfigs,
} from "./helpers.js";

// Own ports: not those of the other integration suites, the fake camera's own test,
// test/real/fake-perf.ts's (19254.., 19354.., 36984, 22196) or `pnpm dev`'s.
const FAKE_PORTS: FakePorts = {
  rtsp: 19554,
  go2rtcRtsp: 19555,
  go2rtcApi: 12984,
  control: 12985,
  onvifBase: 13020,
};
const SERVER_GO2RTC = { api: 38984, rtsp: 40154, webrtc: 40155 };
const ANALYTICS_PORT = 22396;

/** Children of this process running the daemon, and the daemon's audio ffmpeg readers. */
async function daemonProcesses(): Promise<{ daemon: number | null; audioReaders: number[] }> {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,command="]);
  const rows = stdout
    .split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] ?? "" }));
  const daemon = rows.find((r) => r.ppid === process.pid && r.command.startsWith(DAEMON_BIN));
  if (!daemon) return { daemon: null, audioReaders: [] };
  const audioReaders = rows
    .filter((r) => r.ppid === daemon.pid && r.command.includes("?audio"))
    .map((r) => r.pid);
  return { daemon: daemon.pid, audioReaders };
}

describe.skipIf(yamnetMissing.length > 0)("real YAMNet on the synthetic bark scene", () => {
  let tmp: ReturnType<typeof tempDir>;
  let fake: FakeCamera;
  let stack: Stack | null = null;
  const started = Date.now();
  const { services, audio, episodes } = probes(() => ({ stack, fake }));

  beforeAll(async () => {
    tmp = tempDir("dd-audio-yamnet-int-");
    fake = await startFakeCamera({
      light: true,
      ports: FAKE_PORTS,
      go2rtcBin: GO2RTC,
      ffmpegBin: FFMPEG,
      runDir: join(tmp.dir, "fake"),
      credentials: { username: RTSP_USER, password: RTSP_PASS },
      maxSessionsPerCamera: MAX_SESSIONS,
      audio: "barks",
    });
    const paths = writeConfigs(
      tmp.dir,
      serverYaml({
        dir: tmp.dir,
        go2rtc: SERVER_GO2RTC,
        analyticsPort: ANALYTICS_PORT,
        analytics: [
          "audio_tagger: yamnet",
          `audio_model: ${YAMNET}`,
          `audio_model_sha256: "${sha256Of(YAMNET)}"`,
        ],
        // Vision at its lowest rate, so its CPU varies less around the audio measurement.
        fps: { idle: 2, active: 2 },
      }),
      camerasYaml(FAKE_PORTS),
    );
    stack = await startStack(paths, (core) =>
      createAreas(core, { analytics: { audioGateHoldMs: AUDIO_GATE_HOLD_MS } }),
    );
  }, 60_000);

  afterAll(async () => {
    await stack?.stop().catch(() => {});
    await fake?.stop();
    if (process.env["KEEP_INT_TMP"] !== "1") tmp?.cleanup();
    console.log(`YAMNet integration runtime ${Math.round((Date.now() - started) / 1000)} s`);
  }, 60_000);

  // Two cycles with RUN_INT=full; one (both bouts, 9 bursts) proves the point.
  const cycles = RUN_INT_FULL ? 2 : 1;

  it(`scores the marker bursts and raises no episode over ${cycles} cycle(s)`, async () => {
    const s = services();
    await waitFor(() => s.analytics.analyticsStatus().state === "running", 45_000, "daemon");
    for (const camera of CAMERAS) {
      await waitFor(() => audio(camera)?.state === "listening", 60_000, `${camera} listening`);
    }
    expect(s.analytics.analyticsStatus().audioModel?.name).toBe("yamnet");
    const from = Date.now();
    await sleep(cycles * CYCLE_MS + 5000);
    const health = CAMERAS.map((c) => audio(c));
    console.log("YAMNet audio health:", JSON.stringify(health));
    for (const h of health) {
      expect(h?.state).toBe("listening");
      // The bursts open the gate (the -60 dBFS noise between them does not), so YAMNet scored
      // windows: it does not hear the synthetic marker bursts as a dog (models/MODELS.md).
      expect(h?.gateOpenRatio ?? 0).toBeGreaterThan(0.05);
      expect(h?.inferMsP95 ?? Number.POSITIVE_INFINITY).toBeLessThan(50);
      expect(h?.chunksDropped).toBe(0);
    }
    expect(CAMERAS.flatMap((c) => episodes(c))).toEqual([]);
    expect(Date.now() - from).toBeGreaterThan(cycles * CYCLE_MS);
  }, 240_000);

  it("switches the audio readers off and on (RUN_INT=full: measures the CPU of the audio path, one scene cycle each way)", async () => {
    const s = services();
    // RUN_INT=full: one whole cycle per sample, so both see the same bursts. Otherwise a short
    // sample only shows the readers stop and start (its CPU figures are rough).
    const windowMs = RUN_INT_FULL ? CYCLE_MS : 3000;
    const sample = async () => {
      const procs = await daemonProcesses();
      if (procs.daemon === null) throw new Error("no dd-daemon child process");
      const pids = [procs.daemon, ...procs.audioReaders];
      const before = await Promise.all(pids.map(cpuSeconds));
      await sleep(windowMs);
      const after = await Promise.all(pids.map(cpuSeconds));
      const pct = (i: number) => (((after[i] ?? 0) - (before[i] ?? 0)) / (windowMs / 1000)) * 100;
      return {
        daemonPct: pct(0),
        readersPct: procs.audioReaders.reduce((sum, _, i) => sum + pct(i + 1), 0),
        readers: procs.audioReaders.length,
      };
    };
    const setAudio = async (enabled: boolean) => {
      s.settings.patch({ analytics: { audio: { enabled } } });
      for (const camera of CAMERAS) {
        await waitFor(
          () => (audio(camera)?.state === "listening") === enabled,
          30_000,
          `${camera} audio ${enabled ? "listening" : "off"}`,
        );
      }
      await sleep(2000);
    };
    // Alternate (twice with RUN_INT=full), so drift in the vision load does not count as audio.
    const on = [await sample()];
    const health = Object.fromEntries(CAMERAS.map((c) => [c, audio(c)]));
    await setAudio(false);
    const off = [await sample()];
    await setAudio(true);
    if (RUN_INT_FULL) {
      on.push(await sample());
      await setAudio(false);
      off.push(await sample());
      await setAudio(true);
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const daemonOn = mean(on.map((x) => x.daemonPct));
    const daemonOff = mean(off.map((x) => x.daemonPct));
    const readers = mean(on.map((x) => x.readersPct));
    const audioPct = daemonOn - daemonOff + readers;
    // Upper bound if every window passed the gate: 2 cameras x 1/0.48 s windows x p95.
    const p95 = Math.max(...CAMERAS.map((c) => health[c]?.inferMsP95 ?? 0));
    const worstPct = ((CAMERAS.length / 0.48) * p95) / 10;
    console.log(
      `audio CPU${RUN_INT_FULL ? "" : ` (rough: ${windowMs / 1000} s samples; RUN_INT=full measures)`}, ` +
        `2 cameras, YAMNet, bark scene, vision at 2 fps: daemon ` +
        `${on.map((x) => x.daemonPct.toFixed(1))}% with audio, ` +
        `${off.map((x) => x.daemonPct.toFixed(1))}% without; audio readers (ffmpeg) ` +
        `${readers.toFixed(1)}%; audio path ≈ ${audioPct.toFixed(1)}% of one core; ` +
        `inference p95 ${p95} ms, gate open ${CAMERAS.map((c) => health[c]?.gateOpenRatio)}; ` +
        `every window scored would cost ≤ ${worstPct.toFixed(1)}% for inference`,
    );
    for (const x of on) expect(x.readers).toBe(CAMERAS.length);
    for (const x of off) expect(x.readers).toBe(0);
  }, 420_000);
});

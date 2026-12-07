// Phase 4 (T15): the real DINOv2-S embedder on the fake camera's two-dogs scene, with the REAL
// dd-daemon. Only when models/dinov2-s.onnx (or DD_DINOV2_MODEL) exists, besides what
// identity.int.test.ts needs. Checks that the real embedder separates the two synthetic dogs and
// measures its latency; RUN_INT=full also measures the daemon CPU with the embedder switched off
// (one more scene cycle). Its own ports: it runs beside identity.int.test.ts.
import { join } from "node:path";
import { type FakeCamera, type FakePorts, startFakeCamera } from "@doggodash/fake-camera";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAreas } from "../../src/services.js";
import { tempDir } from "../helpers.js";
import {
  ApiClient,
  FFMPEG,
  GO2RTC,
  RUN_INT_FULL,
  type Stack,
  startStack,
  waitFor,
  writeConfigs,
} from "./helpers.js";
import {
  CAMERA,
  CYCLE_MS,
  camerasYaml,
  cycleAtOrAfter,
  DINOV2,
  type DogName,
  daemonCpuUntil,
  dinoMissing,
  leaveOneOutAccuracy,
  MAX_SESSIONS,
  pre,
  RTSP_PASS,
  RTSP_USER,
  serverYaml,
  sha256Of,
  sleep,
  suite,
  truthOfX,
  vectorOf,
} from "./identity-scene.js";

// Own ports: not those of the other integration suites, the fake camera's own test,
// test/real/fake-perf.ts or `pnpm dev`.
const FAKE_PORTS: FakePorts = {
  rtsp: 19754,
  go2rtcRtsp: 19755,
  go2rtcApi: 13184,
  control: 13185,
  onvifBase: 13220,
};
const SERVER_GO2RTC = { api: 42984, rtsp: 41154, webrtc: 41155 };
const ANALYTICS_PORT = 22596;

describe.skipIf(dinoMissing.length > 0)("real DINOv2-S on the synthetic two-dogs scene", () => {
  let tmp: ReturnType<typeof tempDir>;
  let fake: FakeCamera | null = null;
  let stack: Stack | null = null;
  let client: ApiClient | null = null;
  const started = Date.now();
  const s = suite(() => ({ stack, fake, api: client }));
  const dogs: Record<DogName, number> = { A: 0, B: 0 };
  let r1 = 0;

  beforeAll(async () => {
    tmp = tempDir("dd-identity-dino-int-");
    fake = await startFakeCamera({
      light: true,
      ports: FAKE_PORTS,
      go2rtcBin: GO2RTC,
      ffmpegBin: FFMPEG,
      runDir: join(tmp.dir, "fake"),
      credentials: { username: RTSP_USER, password: RTSP_PASS },
      maxSessionsPerCamera: MAX_SESSIONS,
      twoDogs: { image: pre.photo ?? "", cameras: [CAMERA] },
    });
    const paths = writeConfigs(
      tmp.dir,
      serverYaml({
        dir: tmp.dir,
        go2rtc: SERVER_GO2RTC,
        analyticsPort: ANALYTICS_PORT,
        analytics: [
          "embedder: dinov2",
          `embed_model: ${DINOV2}`,
          `embed_model_sha256: "${sha256Of(DINOV2)}"`,
          "embed_ep: cpu",
        ],
      }),
      camerasYaml(FAKE_PORTS),
    );
    stack = await startStack(paths, (core) =>
      createAreas(core, { analytics: { identity: { rebuildDebounceMs: 300 } } }),
    );
    client = new ApiClient(stack.origin);
    await s.signIn(join(tmp.dir, "data", "run"));
  }, 60_000);

  afterAll(async () => {
    await stack?.stop().catch(() => {});
    await fake?.stop();
    if (process.env["KEEP_INT_TMP"] !== "1") tmp?.cleanup();
    console.log(`DINOv2 integration runtime ${Math.round((Date.now() - started) / 1000)} s`);
  }, 60_000);

  it("separates the two synthetic dogs (crops of one cycle, nearest centroid)", async () => {
    const svc = s.services();
    await waitFor(() => svc.analytics.analyticsStatus().state === "running", 45_000, "daemon");
    const embed = await waitFor(
      () => (s.embed()?.state === "ready" ? s.embed() : null),
      60_000,
      "DINOv2 ready",
    );
    expect(embed?.model).toMatch(/^dinov2-s:[0-9a-f]{12}$/);
    for (const name of ["A", "B"] as const) {
      const res = await s.api().post<{ id: number }>("/api/dogs", { name: `Dog ${name}` });
      dogs[name] = res.body.id;
    }
    r1 = cycleAtOrAfter(Date.now());
    const ts = await s.cycleDone(r1);
    const items = ts.flatMap((t) =>
      s.embeddingsOf(t.id).map((e) => ({ v: vectorOf(e), dog: truthOfX(e.x + e.w / 2) })),
    );
    expect(items.length).toBeGreaterThan(6);
    expect(items[0]?.v.length).toBe(384);
    const cosine = (a: Float32Array, b: Float32Array) =>
      a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
    const pairs = { same: [] as number[], other: [] as number[] };
    items.forEach((x, i) => {
      for (const y of items.slice(i + 1))
        (x.dog === y.dog ? pairs.same : pairs.other).push(cosine(x.v, y.v));
    });
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    const loo = leaveOneOutAccuracy(items);
    const e = s.embed();
    console.log(
      `DINOv2 on the two-dogs scene: ${items.length} crops (A ${items.filter((i) => i.dog === "A").length}, ` +
        `B ${items.filter((i) => i.dog === "B").length}); mean cosine same dog ` +
        `${mean(pairs.same).toFixed(3)}, other dog ${mean(pairs.other).toFixed(3)}; leave-one-out ` +
        `nearest-centroid accuracy ${loo.toFixed(3)}; infer p50 ${e?.inferP50Ms} ms, p95 ` +
        `${e?.inferP95Ms} ms; dropped ${e?.dropped}`,
    );
    expect(mean(pairs.same)).toBeGreaterThan(mean(pairs.other));
    expect(loo).toBeGreaterThanOrEqual(0.9);
  }, 240_000);

  it("identifies the next cycle from labelled crops (informative) and measures the embed CPU", async () => {
    const crops = await s.crops({ from: r1, to: r1 + CYCLE_MS });
    await s.labelCrops(crops, dogs);
    await waitFor(async () => (await s.gallery()).decisive.day, 10_000, "decisive gallery");
    // Cycle 2 with the embedder on (and identification), with RUN_INT=full cycle 3 with it off.
    const r2 = r1 + CYCLE_MS;
    await sleep(r2 - Date.now());
    const on = await daemonCpuUntil(r2 + CYCLE_MS);
    const ts = s.cycleTracks(r2);
    const voting = s.voting(ts);
    const right = voting.filter((t) => {
      const id = s.identityOf(t.id);
      return id?.effectiveStatus === "dog" && id.effectiveDogId === dogs[t.truth];
    });
    const e = s.embed();
    // The CPU without the embedder costs one more whole cycle: a measurement, RUN_INT=full only.
    let off: { pct: number; rssMiB: number } | null = null;
    if (RUN_INT_FULL) {
      s.services().settings.patch({ analytics: { identity: { embed: { enabled: false } } } });
      await waitFor(() => s.embed()?.state === "off", 30_000, "embedder off");
      const r3 = cycleAtOrAfter(Date.now());
      await sleep(r3 - Date.now());
      off = await daemonCpuUntil(r3 + CYCLE_MS);
      s.services().settings.patch({ analytics: { identity: { embed: { enabled: true } } } });
    }
    console.log(
      `DINOv2 (CPU EP, 1 intra thread), one fake camera, vision 5/10 fps: ${right.length}/` +
        `${voting.length} voting tracks of the next cycle identified correctly (${ts.length} ` +
        `tracks); infer p50 ${e?.inferP50Ms} ms, p95 ${e?.inferP95Ms} ms, embedded ` +
        `${e?.embedded}, dropped ${e?.dropped}; dd-daemon ${on.pct.toFixed(1)}% of one core ` +
        `with the embedder, RSS ${on.rssMiB.toFixed(0)} MiB` +
        (off
          ? `; ${off.pct.toFixed(1)}% without (delta ${(on.pct - off.pct).toFixed(1)}%), RSS ` +
            `${off.rssMiB.toFixed(0)} MiB after switching it off`
          : " (RUN_INT=full also measures it with the embedder off)"),
    );
    expect(e?.inferP95Ms ?? Number.POSITIVE_INFINITY).toBeLessThan(500);
    expect(e?.cropWriteErrors).toBe(0);
  }, 300_000);
});

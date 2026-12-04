// Phase 2b T9: performance of the main-stream tiles and crops on the FAKE cameras. Never the real
// cameras; nothing leaves the machine.
//
//   FAKE_PERF_MINUTES=10 pnpm --filter @doggodash/server exec tsx test/real/fake-perf.ts
//
// Needs target/release/dd-daemon (or DD_DAEMON_BIN), models/rfdetr-n.onnx (or DD_MODEL_PATH),
// go2rtc and ffmpeg (as the integration tests), and the dog photo (fetched once, sha256-pinned).
// It starts two fake cameras in their own processes, so the Node CPU below is the server's alone:
// - fake-1: the "dog-walk-small" scene (a 12% dog only the main-stream tiles and crops find);
// - fake-2: the "dog-walk" scene (a large dog the sub stream finds);
// both full size (2880x1620 main, 640x360 sub, 20 fps, like the C530WS), 2 RTSP sessions each.
// Then it boots the whole server (bootServer, production timings) with CoreML (execution_provider
// auto, a cold compile into the temp data dir), main_on_cpu false, tile_fps 1, crop_fps 5,
// main_hwaccel videotoolbox, idle 5 / active 10 fps, and:
// 1. waits for CoreML, both recorders on main and both main passes analysing, plus a warm-up;
// 2. "tiles": FAKE_PERF_MINUTES of measurement (default 10);
// 3. "tilesOff": FAKE_PERF_OFF_S (default 180) with tileFps 0 on both cameras (the phase 2 load);
// 4. "bench": standalone ffmpeg decodes of fake-1's main through the server go2rtc's loopback
//    (a go2rtc consumer, no camera session), FAKE_PERF_BENCH_S (default 60) each: the daemon's
//    main command in software, with -hwaccel videotoolbox, and with scale_vt on the GPU;
// 5. ffprobes the fake main/sub aspect, stops the stack and checks the daemon's shutdown log.
// Throughout: CPU (cputime deltas) and RSS per process group every 5 s, VideoToolbox decoder
// XPC services included; daemon health per report; recorder states every second; the fake
// cameras' RTSP sessions every 2 s; and, from the daemon's WebSocket messages, frame-to-emit
// track.end hits by source. With DD_DAEMON_BIN pointing at a build that logs the target "perf"
// lines (perf_sub_wait: a sub frame's ts and the time the pipeline took it; perf_main_pass: a main
// frame's pass interval; see results-phase2b.md, not in the tree), it also reports how long sub
// frames waited in the mailbox, split by whether a main pass ran meanwhile (design risk 8).
// Writes perf.json into a kept temp dir and prints a summary.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { tracks } from "@doggodash/db";
import {
  type DogWalkScene,
  ensureDogPhoto,
  type FakePorts,
  startFakeCamera,
} from "@doggodash/fake-camera";
import { asc } from "drizzle-orm";
import { WebSocket } from "ws";
import { patchDetection } from "../../src/analytics/queries.js";
import { tempDir } from "../helpers.js";
import {
  executable,
  FFMPEG,
  FFPROBE,
  GO2RTC,
  REPO_ROOT,
  type Stack,
  startStack,
  waitFor,
  writeConfigs,
} from "../integration/helpers.js";

const run = promisify(execFile);
const MINUTES = Number(process.env["FAKE_PERF_MINUTES"] ?? "10");
const OFF_S = Number(process.env["FAKE_PERF_OFF_S"] ?? "180");
const BENCH_S = Number(process.env["FAKE_PERF_BENCH_S"] ?? "60");
const WARMUP_S = Number(process.env["FAKE_PERF_WARMUP_S"] ?? "60");
const DAEMON_BIN =
  process.env["DD_DAEMON_BIN"] ?? join(REPO_ROOT, "target", "release", "dd-daemon");
const MODEL = process.env["DD_MODEL_PATH"] ?? join(REPO_ROOT, "models", "rfdetr-n.onnx");
const TSX = join(REPO_ROOT, "apps", "server", "node_modules", ".bin", "tsx");
const RTSP_USER = "devuser";
const RTSP_PASS = "devpass-perf";
const MAX_SESSIONS = 2;

// Own ports: none of the integration suites' (see analytics.int.test.ts and the others).
const FAKES: { camera: string; scene: DogWalkScene; ports: FakePorts }[] = [
  {
    camera: "fake-1",
    scene: "dog-walk-small",
    ports: { rtsp: 19254, go2rtcRtsp: 19255, go2rtcApi: 12684, control: 12685, onvifBase: 12720 },
  },
  {
    camera: "fake-2",
    scene: "dog-walk",
    ports: { rtsp: 19354, go2rtcRtsp: 19355, go2rtcApi: 12784, control: 12785, onvifBase: 12820 },
  },
];
const SERVER_GO2RTC = { api: 36984, rtsp: 39954, webrtc: 39955 };
const ANALYTICS_PORT = 22196;
const HTTP_PORT = 19390;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (msg: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${msg}`);

/** Child mode: one fake camera instance, until SIGTERM. */
async function fakeMain(index: number): Promise<void> {
  const spec = FAKES[index];
  if (!spec) throw new Error(`no fake ${index}`);
  const photo = await ensureDogPhoto();
  if (!photo.path) throw new Error(`no dog photo: ${photo.skip}`);
  const runDir = process.env["FAKE_PERF_RUN_DIR"];
  if (!runDir) throw new Error("FAKE_PERF_RUN_DIR not set");
  const fake = await startFakeCamera({
    light: false,
    ports: spec.ports,
    go2rtcBin: GO2RTC,
    ffmpegBin: FFMPEG,
    runDir,
    credentials: { username: RTSP_USER, password: RTSP_PASS },
    maxSessionsPerCamera: MAX_SESSIONS,
    dogWalk: { image: photo.path, cameras: [spec.camera], scene: spec.scene },
    log: (line) => {
      if (/session limit|fault|error/i.test(line)) console.log(`fake: ${line}`);
    },
  });
  console.log("FAKE_READY");
  const stop = async () => {
    await fake.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  await fake.exited;
}

async function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

interface Proc {
  pid: number;
  ppid: number;
  rssKb: number;
  cpuS: number;
  comm: string;
  isMain: boolean;
}

/** ps cputime "[[H:]M]M:SS.ss" -> seconds. */
function cpuSeconds(text: string): number {
  return text.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}

async function processes(): Promise<Map<number, Proc>> {
  const { stdout } = await run("ps", ["-axww", "-o", "pid=,ppid=,rss=,time=,args="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const out = new Map<number, Proc>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(.*)$/.exec(line);
    if (!m) continue;
    out.set(Number(m[1]), {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      rssKb: Number(m[3]),
      cpuS: cpuSeconds(m[4] ?? "0"),
      comm: (m[5] ?? "").split("/").pop() ?? "",
      // The daemon's main reader reads <cam>_main from the server go2rtc; the sub reader _sub.
      isMain: /_main\?video/.test(m[6] ?? ""),
    });
  }
  return out;
}

function stats(values: number[]) {
  const n = values.length;
  if (n === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const q = (p: number) => sorted[Math.min(n - 1, Math.floor(p * n))] ?? 0;
  const r = (v: number) => Number(v.toFixed(2));
  return {
    n,
    min: r(sorted[0] ?? 0),
    p50: r(q(0.5)),
    p95: r(q(0.95)),
    max: r(sorted[n - 1] ?? 0),
    mean: r(mean),
  };
}

type Phase = "startup" | "warmup" | "tiles" | "tilesOff" | "bench" | "stopping";

async function main(): Promise<void> {
  if (!executable(DAEMON_BIN)) throw new Error(`no dd-daemon at ${DAEMON_BIN}`);
  const ports = [
    ...FAKES.flatMap((f) => [
      f.ports.rtsp,
      f.ports.go2rtcRtsp,
      f.ports.go2rtcApi,
      f.ports.control,
      f.ports.onvifBase,
      f.ports.onvifBase + 1,
    ]),
    SERVER_GO2RTC.api,
    SERVER_GO2RTC.rtsp,
    SERVER_GO2RTC.webrtc,
    ANALYTICS_PORT,
    HTTP_PORT,
  ];
  for (const port of ports) {
    if (!(await portFree(port))) throw new Error(`port ${port} is in use`);
  }
  const tmp = tempDir("dd-fake-perf-");
  const dataDir = join(tmp.dir, "data");
  const recordingsDir = join(tmp.dir, "recordings");
  mkdirSync(recordingsDir, { recursive: true });
  say(`temp dir ${tmp.dir}`);

  let phase: Phase = "startup";
  const phaseAt: Partial<Record<Phase, number>> = { startup: Date.now() };
  const setPhase = (p: Phase) => {
    phase = p;
    phaseAt[p] = Date.now();
    say(`phase ${p}`);
  };

  // ---- the daemon's messages, seen on the Node side of the WebSocket -------------------------
  const trackCamera = new Map<string, string>();
  const ends: unknown[] = [];
  const origEmit = WebSocket.prototype.emit;
  WebSocket.prototype.emit = function patched(this: WebSocket, event: string | symbol, ...args) {
    if (event === "message" && args[1] === false) {
      try {
        const raw = args[0] as Buffer | Buffer[] | ArrayBuffer;
        const text = (
          Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer)
        ).toString("utf8");
        const json = JSON.parse(text) as unknown;
        for (const env of Array.isArray(json) ? json : []) {
          const e = env as { tsMs?: number; body?: Record<string, unknown> };
          const body = e.body ?? {};
          if (body["type"] === "track.start") {
            trackCamera.set(String(body["trackId"]), String(body["cameraId"]));
          } else if (body["type"] === "track.end") {
            ends.push({ phase, cameraId: trackCamera.get(String(body["trackId"])), body });
          }
        }
      } catch {
        // not ours to judge
      }
    }
    return origEmit.call(this, event, ...args);
  } as typeof WebSocket.prototype.emit;

  // ---- fake cameras, each in its own process --------------------------------------------------
  const fakeProcs: ChildProcess[] = [];
  const stopFakes = async () => {
    await Promise.all(
      fakeProcs.map(
        (c) =>
          new Promise<void>((resolve) => {
            if (c.exitCode !== null) return resolve();
            c.once("exit", () => resolve());
            c.kill("SIGTERM");
            setTimeout(() => c.kill("SIGKILL"), 8000).unref();
          }),
      ),
    );
  };
  const fakeLog: string[] = [];
  for (const [i, f] of FAKES.entries()) {
    const child = spawn(TSX, [import.meta.filename, "--fake", String(i)], {
      env: { ...process.env, FAKE_PERF_RUN_DIR: join(tmp.dir, `fake-${i}`) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    fakeProcs.push(child);
    const ready = new Promise<void>((resolve, reject) => {
      child.once("exit", (code) => reject(new Error(`fake ${f.camera} exited ${code}`)));
      for (const s of [child.stdout, child.stderr]) {
        createInterface({ input: s }).on("line", (l) => {
          if (l === "FAKE_READY") resolve();
          else fakeLog.push(`${f.camera}: ${l}`);
        });
      }
    });
    await ready;
    say(`fake ${f.camera} (${f.scene}) ready`);
  }

  const modelSha = createHash("sha256").update(readFileSync(MODEL)).digest("hex");
  const paths = writeConfigs(
    tmp.dir,
    `version: 1
data_dir: ${dataDir}
recordings:
  dir: ${recordingsDir}
  segment_seconds: 60
  min_free_gib: 0
  min_free_percent: 0
http: { host: 127.0.0.1, port: ${HTTP_PORT}, allowed_clients: [loopback] }
go2rtc:
  binary: ${GO2RTC}
  api_port: ${SERVER_GO2RTC.api}
  rtsp_port: ${SERVER_GO2RTC.rtsp}
  webrtc_listen: "127.0.0.1:${SERVER_GO2RTC.webrtc}"
ffmpeg: { ffmpeg: ${FFMPEG}, ffprobe: ${FFPROBE} }
analytics:
  enabled: true
  binary: ${DAEMON_BIN}
  port: ${ANALYTICS_PORT}
  model: ${MODEL}
  model_sha256: "${modelSha}"
  execution_provider: auto
  hwaccel: none
  idle_fps: 5
  active_fps: 10
  tile_fps: 1
  crop_fps: 5
  main_hwaccel: videotoolbox
  main_on_cpu: false
log_level: info
`,
    `version: 1
cameras:
${FAKES.map(
  (f, i) => `  - id: ${f.camera}
    name: Fake ${i + 1}
    host: 127.0.0.1
    rtsp: { port: ${f.ports.rtsp}, username: ${RTSP_USER}, password: ${RTSP_PASS}, main_path: ${f.camera}-main, sub_path: ${f.camera}-sub }
    onvif: { port: ${f.ports.onvifBase + i} }
`,
).join("")}`,
  );

  const result: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    minutes: MINUTES,
    offS: OFF_S,
    benchS: BENCH_S,
    host: {
      cpus: (await run("sysctl", ["-n", "machdep.cpu.brand_string"])).stdout.trim(),
      memGiB: Number((await run("sysctl", ["-n", "hw.memsize"])).stdout.trim()) / 2 ** 30,
    },
    daemonSha256: createHash("sha256").update(readFileSync(DAEMON_BIN)).digest("hex"),
  };
  const timers: NodeJS.Timeout[] = [];
  let stack: Stack | null = null;
  const vtBefore = new Set(
    [...(await processes()).values()]
      .filter((p) => p.comm === "VTDecoderXPCService")
      .map((p) => p.pid),
  );
  const benchPids = new Set<number>();
  const benchVt = new Set<number>();
  const transitions: { tMs: number; phase: Phase; what: string; value: unknown }[] = [];
  const healthSeries: { tMs: number; phase: Phase; cameras: unknown[] }[] = [];
  const procSeries: {
    tMs: number;
    phase: Phase;
    cpuPct: Record<string, number>;
    rssMb: Record<string, number>;
  }[] = [];
  const sessionMax: Record<string, Partial<Record<Phase, number>>> = {};
  const consumerMax: Record<string, Partial<Record<Phase, number>>> = {};

  try {
    stack = await startStack(paths);
    const s = stack;
    const services = s.server.services;
    const bootAt = Date.now();
    const rel = () => Date.now() - bootAt;

    const last = new Map<string, string>();
    const note = (what: string, value: unknown) => {
      const key = JSON.stringify(value);
      if (last.get(what) === key) return;
      last.set(what, key);
      transitions.push({ tMs: rel(), phase, what, value });
      say(`${what} -> ${key}`);
    };
    let lastHealthAt = 0;
    const pollStatus = () => {
      const st = services.analytics.analyticsStatus();
      note("analytics.state", st.state);
      note("ep", st.ep ? `${st.ep.active}/${st.ep.coreml}` : null);
      for (const f of FAKES) {
        const r = services.recorder.state(f.camera);
        note(`recorder.${f.camera}`, `${r.state}/${r.stream}`);
        const c = st.cameras.find((x) => x.cameraId === f.camera);
        note(`camera.${f.camera}`, c?.state ?? null);
        note(`main.${f.camera}`, c?.health?.main ? `${c.health.main.state}` : null);
      }
      if (st.lastHealthMs && st.lastHealthMs !== lastHealthAt) {
        lastHealthAt = st.lastHealthMs;
        healthSeries.push({
          tMs: rel(),
          phase,
          cameras: st.cameras.map((c) => ({ id: c.cameraId, state: c.state, ...c.health })),
        });
      }
    };
    timers.push(setInterval(pollStatus, 1000));

    // Fake cameras' RTSP sessions (through their proxies) and the server go2rtc's consumers.
    const sessionTick = async () => {
      for (const f of FAKES) {
        try {
          const res = await fetch(`http://127.0.0.1:${f.ports.control}/status`, {
            signal: AbortSignal.timeout(1500),
          });
          const body = (await res.json()) as { cameras: { id: string; sessions: number }[] };
          const n = body.cameras.find((c) => c.id === f.camera)?.sessions ?? 0;
          const rec = sessionMax[f.camera] ?? {};
          sessionMax[f.camera] = rec;
          rec[phase] = Math.max(rec[phase] ?? 0, n);
        } catch {
          // transient
        }
      }
      try {
        const res = await fetch(services.go2rtc.apiUrl("/api/streams"), {
          headers: services.go2rtc.apiHeaders(),
          signal: AbortSignal.timeout(1500),
        });
        const body = (await res.json()) as Record<string, { consumers?: unknown[] | null }>;
        for (const [name, v] of Object.entries(body)) {
          const rec = consumerMax[name] ?? {};
          consumerMax[name] = rec;
          rec[phase] = Math.max(rec[phase] ?? 0, v.consumers?.length ?? 0);
        }
      } catch {
        // transient
      }
    };
    timers.push(setInterval(() => void sessionTick(), 2000));

    // CPU/RSS by process group every 5 s.
    let prev: { at: number; procs: Map<number, Proc> } | null = null;
    const fakePids = new Set(fakeProcs.map((c) => c.pid ?? -1));
    const procTick = async () => {
      const at = Date.now();
      const procs = await processes();
      const daemonPid = services.analytics.processStatus()?.pid;
      const go2rtcPid = services.go2rtc.processStatus().pid;
      const recorderPids = new Set(services.recorder.processes().map((p) => p.pid ?? -1));
      const descendsFrom = (p: Proc, roots: Set<number>): boolean => {
        let cur: Proc | undefined = p;
        for (let i = 0; cur && i < 10; i++) {
          if (roots.has(cur.pid)) return true;
          cur = procs.get(cur.ppid);
        }
        return false;
      };
      const group = (p: Proc): string | null => {
        if (p.pid === process.pid) return "node";
        if (p.pid === daemonPid) return "daemon";
        if (p.pid === go2rtcPid) return "go2rtc";
        if (recorderPids.has(p.pid)) return "recorderFfmpeg";
        if (benchPids.has(p.pid)) return "bench";
        if (daemonPid && p.ppid === daemonPid && p.comm === "ffmpeg") {
          return p.isMain ? "daemonMainFfmpeg" : "daemonSubFfmpeg";
        }
        if (p.comm === "VTDecoderXPCService" && !vtBefore.has(p.pid)) {
          if (phase === "bench" && !last.has(`vt${p.pid}`)) benchVt.add(p.pid);
          last.set(`vt${p.pid}`, "seen");
          return benchVt.has(p.pid) ? "benchVt" : "vtDecoder";
        }
        // The fake cameras' launchers are this process's children too: test them first.
        if (descendsFrom(p, fakePids)) return "fakeCameras";
        if (p.ppid === process.pid) return "serverOther";
        return null;
      };
      const cpuPct: Record<string, number> = {};
      const rssMb: Record<string, number> = {};
      for (const p of procs.values()) {
        const g = group(p);
        if (!g) continue;
        rssMb[g] = (rssMb[g] ?? 0) + p.rssKb / 1024;
        const before = prev?.procs.get(p.pid);
        const dt = prev ? (at - prev.at) / 1000 : 0;
        if (prev && dt > 0) {
          const d = before ? p.cpuS - before.cpuS : p.cpuS; // a new process: all of its cputime
          cpuPct[g] = (cpuPct[g] ?? 0) + (d / dt) * 100;
        }
      }
      if (prev) {
        procSeries.push({
          tMs: rel(),
          phase,
          cpuPct: Object.fromEntries(
            Object.entries(cpuPct).map(([k, v]) => [k, Number(v.toFixed(2))]),
          ),
          rssMb: Object.fromEntries(Object.entries(rssMb).map(([k, v]) => [k, Math.round(v)])),
        });
      }
      prev = { at, procs };
    };
    timers.push(setInterval(() => void procTick().catch(() => {}), 5000));

    // ---- startup ------------------------------------------------------------------------------
    const startup: Record<string, number | null> = {};
    await waitFor(
      () => FAKES.every((f) => services.recorder.state(f.camera).state === "recording"),
      90_000,
      "recorders",
    );
    startup["recordingMs"] = rel();
    await waitFor(
      () => services.analytics.analyticsStatus().cameras.every((c) => c.state === "analysing"),
      120_000,
      "cameras analysing",
    );
    startup["analysingMs"] = rel();
    const ep = await waitFor(
      () => {
        const e = services.analytics.analyticsStatus().ep;
        return e && (e.active === "coreml" || e.coreml === "failed") ? e : null;
      },
      300_000,
      "CoreML",
    );
    startup["coremlMs"] = ep.active === "coreml" ? rel() : null;
    if (ep.active !== "coreml") throw new Error(`CoreML did not come up: ${JSON.stringify(ep)}`);
    await waitFor(
      () =>
        services.analytics
          .analyticsStatus()
          .cameras.every((c) => c.health?.main?.state === "analysing"),
      180_000,
      "both main passes analysing",
      500,
    );
    startup["mainAnalysingMs"] = rel();
    result["startup"] = startup;
    say(`startup ${JSON.stringify(startup)}`);

    setPhase("warmup");
    await sleep(WARMUP_S * 1000);
    setPhase("tiles");
    await sleep(MINUTES * 60_000);

    // ---- tiles off on both cameras (the phase 2 load) -----------------------------------------
    setPhase("tilesOff");
    for (const f of FAKES) {
      patchDetection(services.db.db, f.camera, { overrides: { tileFps: 0 } }, Date.now());
    }
    services.analytics.reloadConfig();
    await sleep(OFF_S * 1000);
    for (const f of FAKES) patchDetection(services.db.db, f.camera, { overrides: {} }, Date.now());
    services.analytics.reloadConfig();

    // ---- decode bench on fake-1's main through the server go2rtc's loopback -------------------
    setPhase("bench");
    const mainUrl = `${services.go2rtc.rtspUrl("fake-1", "main")}?video`;
    const variants: Record<string, { pre: string[]; vf: string }> = {
      software: { pre: [], vf: "fps=5,scale=1280:720:flags=bilinear,format=rgb24" },
      videotoolbox: {
        pre: ["-hwaccel", "videotoolbox"],
        vf: "fps=5,scale=1280:720:flags=bilinear,format=rgb24",
      },
      videotoolboxScaleVt: {
        pre: ["-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld"],
        vf: "fps=5,scale_vt=w=1280:h=720,hwdownload,format=nv12,format=rgb24",
      },
    };
    const bench: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(variants)) {
      const args = [
        ...["-hide_banner", "-nostdin", "-nostats", "-loglevel", "warning"],
        ...["-rtsp_transport", "tcp", "-timeout", "5000000", "-use_wallclock_as_timestamps", "1"],
        ...v.pre,
        ...["-i", mainUrl, "-an", "-sn", "-dn", "-vf", v.vf],
        ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-progress", "pipe:2", "-y", "/dev/null"],
      ];
      const vtSeen = new Set(
        [...(await processes()).values()]
          .filter((p) => p.comm === "VTDecoderXPCService")
          .map((p) => p.pid),
      );
      const child = spawn(FFMPEG, args, { stdio: ["ignore", "ignore", "pipe"] });
      if (child.pid) benchPids.add(child.pid);
      let frames = 0;
      const errs: string[] = [];
      createInterface({ input: child.stderr }).on("line", (l) => {
        const m = /^frame=(\d+)/.exec(l);
        if (m) frames = Number(m[1]);
        else if (!/^[a-z_]+=/.test(l)) errs.push(l);
      });
      await sleep(10_000);
      const snap = async () => {
        const procs = await processes();
        const ff = child.pid ? procs.get(child.pid) : undefined;
        const vt = [...procs.values()].filter(
          (p) => p.comm === "VTDecoderXPCService" && !vtSeen.has(p.pid),
        );
        return {
          at: Date.now(),
          frames,
          ffCpu: ff?.cpuS ?? 0,
          ffRss: (ff?.rssKb ?? 0) / 1024,
          vtCpu: vt.reduce((a, p) => a + p.cpuS, 0),
          vtRss: vt.reduce((a, p) => a + p.rssKb, 0) / 1024,
        };
      };
      const a = await snap();
      await sleep(BENCH_S * 1000);
      const b = await snap();
      child.kill("SIGTERM");
      await new Promise((r) => child.once("exit", r));
      const dt = (b.at - a.at) / 1000;
      bench[name] = {
        ffmpegCpuPct: Number((((b.ffCpu - a.ffCpu) / dt) * 100).toFixed(2)),
        vtServiceCpuPct: Number((((b.vtCpu - a.vtCpu) / dt) * 100).toFixed(2)),
        ffmpegRssMb: Math.round(b.ffRss),
        vtServiceRssMb: Math.round(b.vtRss),
        outFps: Number(((b.frames - a.frames) / dt).toFixed(2)),
        errors: errs.slice(0, 5),
      };
      say(`bench ${name}: ${JSON.stringify(bench[name])}`);
    }
    result["decodeBench"] = bench;

    // ---- main/sub aspect from the fake streams -------------------------------------------------
    const probe = async (target: string) => {
      const { stdout } = await run(FFPROBE, [
        ...["-v", "error", "-select_streams", "v:0", "-rtsp_transport", "tcp"],
        ...[
          "-show_entries",
          "stream=codec_name,width,height,sample_aspect_ratio,display_aspect_ratio",
        ],
        ...["-of", "json", target],
      ]);
      return (JSON.parse(stdout) as { streams: unknown[] }).streams[0];
    };
    const segDir = join(recordingsDir, "fake-1");
    const findSeg = (dir: string): string | null => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          const r = findSeg(p);
          if (r) return r;
        } else if (/\.(mp4|m4s|mkv)$/.test(e.name)) return p;
      }
      return null;
    };
    const seg = findSeg(segDir);
    result["aspect"] = {
      mainSegment: seg ? await probe(seg) : null,
      sub: await probe(`${services.go2rtc.rtspUrl("fake-1", "sub")}?video`),
    };
    say(`aspect ${JSON.stringify(result["aspect"])}`);

    setPhase("stopping");
    pollStatus();
    for (const t of timers) clearInterval(t);
    timers.length = 0;

    result["tracks"] = services.db.db
      .select({
        cameraId: tracks.cameraId,
        class: tracks.class,
        startMs: tracks.startMs,
        endMs: tracks.endMs,
        endReason: tracks.endReason,
        maxScore: tracks.maxScore,
        sampleCount: tracks.sampleCount,
        bestH: tracks.bestH,
      })
      .from(tracks)
      .orderBy(asc(tracks.startMs))
      .all();
    result["analyticsStatusEnd"] = services.analytics.analyticsStatus();
  } finally {
    for (const t of timers) clearInterval(t);
    if (stack) {
      const stopAt = Date.now();
      await stack.stop().catch((err: unknown) => console.error("shutdown failed", err));
      result["stackStopS"] = (Date.now() - stopAt) / 1000;
    }
    await stopFakes();
  }

  // ---- summaries -------------------------------------------------------------------------------
  result["phaseAt"] = phaseAt;
  result["transitions"] = transitions;
  result["fakeSessionsMax"] = sessionMax;
  result["go2rtcConsumersMax"] = consumerMax;
  result["fakeLog"] = fakeLog.slice(0, 50);
  const groups = [
    ...new Set(procSeries.flatMap((p) => [...Object.keys(p.cpuPct), ...Object.keys(p.rssMb)])),
  ];
  const stackGroups = [
    "node",
    "go2rtc",
    "recorderFfmpeg",
    "daemon",
    "daemonSubFfmpeg",
    "daemonMainFfmpeg",
    "vtDecoder",
    "serverOther",
  ];
  const byPhase: Record<string, unknown> = {};
  for (const ph of ["tiles", "tilesOff", "bench"] as Phase[]) {
    const rows = procSeries.filter((p) => p.phase === ph);
    byPhase[ph] = {
      groups: Object.fromEntries(
        groups.map((g) => [
          g,
          {
            cpuPct: stats(rows.map((p) => p.cpuPct[g] ?? 0)),
            rssMb: stats(rows.map((p) => p.rssMb[g]).filter((v): v is number => v !== undefined)),
          },
        ]),
      ),
      stack: {
        cpuPct: stats(rows.map((p) => stackGroups.reduce((a, g) => a + (p.cpuPct[g] ?? 0), 0))),
        rssMb: stats(rows.map((p) => stackGroups.reduce((a, g) => a + (p.rssMb[g] ?? 0), 0))),
      },
    };
  }
  result["proc"] = byPhase;
  result["procSeries"] = procSeries;
  const health: Record<string, unknown> = {};
  for (const ph of ["tiles", "tilesOff"] as Phase[]) {
    const rows = healthSeries.filter((h) => h.phase === ph);
    const perCam: Record<string, unknown> = {};
    for (const f of FAKES) {
      type H = {
        id: string;
        fpsIn: number;
        fpsInferred: number;
        framesDropped: number;
        inferMsP50: number | null;
        inferMsP95: number | null;
        main: {
          state: string;
          fpsIn: number;
          tilePassesPerS: number;
          cropsPerS: number;
          inferPerS: number;
          tilePassesSkipped: number;
          staleFrames: number;
          staticMasked: number;
        } | null;
      };
      const hs = rows
        .map((r) => (r.cameras as H[]).find((c) => c.id === f.camera))
        .filter((c): c is H => c !== undefined);
      const first = hs[0];
      const lastH = hs[hs.length - 1];
      perCam[f.camera] = {
        reports: hs.length,
        subFpsIn: stats(hs.map((h) => h.fpsIn)),
        subFpsInferred: stats(hs.map((h) => h.fpsInferred)),
        inferMsP50: stats(hs.map((h) => h.inferMsP50 ?? 0)),
        inferMsP95: stats(hs.map((h) => h.inferMsP95 ?? 0)),
        framesDroppedDelta: first && lastH ? lastH.framesDropped - first.framesDropped : null,
        mainStates: [...new Set(hs.map((h) => h.main?.state ?? "null"))],
        mainFpsIn: stats(hs.map((h) => h.main?.fpsIn ?? 0)),
        tilePassesPerS: stats(hs.map((h) => h.main?.tilePassesPerS ?? 0)),
        cropsPerS: stats(hs.map((h) => h.main?.cropsPerS ?? 0)),
        mainInferPerS: stats(hs.map((h) => h.main?.inferPerS ?? 0)),
        totalInferPerS: stats(hs.map((h) => h.fpsInferred + (h.main?.inferPerS ?? 0))),
        tilePassesSkippedDelta:
          first && lastH
            ? (lastH.main?.tilePassesSkipped ?? 0) - (first.main?.tilePassesSkipped ?? 0)
            : null,
        tilePassesSkippedEnd: lastH?.main?.tilePassesSkipped ?? null,
        staleFramesEnd: lastH?.main?.staleFrames ?? null,
        staticMaskedMax: Math.max(0, ...hs.map((h) => h.main?.staticMasked ?? 0)),
      };
    }
    health[ph] = perCam;
  }
  result["health"] = health;
  result["healthSeries"] = healthSeries;
  result["trackEnds"] = ends;

  const log = readFileSync(paths.logFile, "utf8");
  // Sub frame waits from the perf build's lines (none with the tree's daemon).
  const subWaits: { cam: string; ts: number; now: number }[] = [];
  const passes: { cam: string; ts: number; start: number; end: number }[] = [];
  for (const line of log.split("\n")) {
    if (!line.includes("perf_")) continue;
    try {
      const outer = JSON.parse(line) as { msg?: string };
      const f = (JSON.parse(outer.msg ?? "") as { fields?: Record<string, unknown> }).fields ?? {};
      const cam = String(f["cam"]);
      if (f["message"] === "perf_sub_wait") {
        subWaits.push({ cam, ts: Number(f["ts"]), now: Number(f["now"]) });
      } else if (f["message"] === "perf_main_pass") {
        passes.push({
          cam,
          ts: Number(f["ts"]),
          start: Number(f["start"]),
          end: Number(f["end"]),
        });
      }
    } catch {
      // not a perf line
    }
  }
  if (subWaits.length > 0) {
    const within = (t: number, ph: Phase) => {
      const order: Phase[] = ["startup", "warmup", "tiles", "tilesOff", "bench", "stopping"];
      const from = phaseAt[ph];
      const next = order.slice(order.indexOf(ph) + 1).find((p) => phaseAt[p] !== undefined);
      const to = next ? (phaseAt[next] ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
      return from !== undefined && t >= from && t < to;
    };
    // A tile pass is 4 inferences; crops are 1-2. Passes of TILE_PASS_MS or more count as tiles.
    const TILE_PASS_MS = 60;
    const wait: Record<string, unknown> = {};
    for (const ph of ["tiles", "tilesOff"] as Phase[]) {
      const pp = passes.filter((p) => within(p.start, ph));
      for (const f of FAKES) {
        const ws = subWaits.filter((w) => w.cam === f.camera && within(w.now, ph));
        const overlaps = (w: { ts: number; now: number }, min: number) =>
          pp.some((p) => p.end - p.start >= min && p.start < w.now && p.end > w.ts);
        const behindTile = ws.filter((w) => overlaps(w, TILE_PASS_MS));
        const behindAny = ws.filter((w) => overlaps(w, 0));
        const clear = ws.filter((w) => !overlaps(w, 0));
        wait[`${ph}.${f.camera}`] = {
          all: stats(ws.map((w) => w.now - w.ts)),
          behindTilePass: stats(behindTile.map((w) => w.now - w.ts)),
          behindAnyMainPass: stats(behindAny.map((w) => w.now - w.ts)),
          noMainPass: stats(clear.map((w) => w.now - w.ts)),
        };
      }
      for (const f of FAKES) {
        const mine = pp.filter((p) => p.cam === f.camera);
        wait[`${ph}.${f.camera}.mainPassMs`] = {
          tile: stats(
            mine.filter((p) => p.end - p.start >= TILE_PASS_MS).map((p) => p.end - p.start),
          ),
          short: stats(
            mine.filter((p) => p.end - p.start < TILE_PASS_MS).map((p) => p.end - p.start),
          ),
          mainFrameWait: stats(mine.map((p) => p.start - p.ts)),
        };
      }
    }
    result["subWait"] = wait;
  }
  result["log"] = {
    pipelineDidNotStop: log.split("\n").filter((l) => l.includes("pipeline did not stop in time"))
      .length,
    pipelineStopped: log.split("\n").filter((l) => l.includes("pipeline stopped")).length,
    daemonStopping: log.split("\n").filter((l) => l.includes("dd-daemon stopping")).length,
    leaksPassword: log.includes(RTSP_PASS),
    warnings: (() => {
      const counts = new Map<string, number>();
      for (const line of log.split("\n").filter((l) => /"level":(40|50|60)/.test(l))) {
        try {
          const j = JSON.parse(line) as { msg?: string; area?: string; camera?: string };
          const key = `${j.area ?? ""} ${j.camera ?? ""} ${j.msg ?? ""}`.trim().slice(0, 200);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        } catch {
          // not JSON
        }
      }
      return Object.fromEntries(counts);
    })(),
  };
  writeFileSync(join(tmp.dir, "perf.json"), JSON.stringify(result, null, 1));
  console.log(
    JSON.stringify(
      {
        startup: result["startup"],
        proc: result["proc"],
        health: result["health"],
        subWait: result["subWait"],
        trackEnds: ends.length,
        decodeBench: result["decodeBench"],
        aspect: result["aspect"],
        fakeSessionsMax: sessionMax,
        log: result["log"],
        stackStopS: result["stackStopS"],
      },
      null,
      1,
    ),
  );
  console.log(`kept ${tmp.dir} (perf.json, server.log, recordings/): delete it afterwards`);
}

if (process.argv[2] === "--fake") await fakeMain(Number(process.argv[3]));
else await main();

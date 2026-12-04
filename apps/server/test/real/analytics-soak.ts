// P16: soak the real server stack WITH the vision daemon against the REAL cameras (garden-1,
// garden-2) and write scrubbed measurements (camera ids only: never hosts, MACs, usernames or
// firmware builds).
//
// Run ALONE, only with the user's go-ahead, with nothing else connected to the cameras:
//   DOGGODASH_REAL_CAMERAS=1 REAL_MINUTES=40 \
//     pnpm --filter @doggodash/server exec tsx test/real/analytics-soak.ts
//
// Needs target/release/dd-daemon (cargo build --release -p dd-daemon; or DD_DAEMON_BIN) and
// models/rfdetr-n.onnx (or DD_MODEL_PATH). It boots bootServer with every real area (production
// go2rtc ports 1984/8554, WebRTC on loopback only, analytics on 1986, execution_provider auto so
// CoreML is compiled cold into the temp data dir) on config/cameras.local.yaml, then:
// - polls the analytics status every second (state, EP, CoreML, camera states, health);
// - samples CPU (cputime deltas) and RSS of dd-daemon, its ffmpeg decoders, go2rtc, the
//   recorders' ffmpeg and this Node process every 5 s, and camera RTSP sessions (lsof) every 15 s;
// - grabs one sub-stream frame (640x360, through go2rtc's loopback RTSP: no camera session) per
//   camera every REAL_GRAB_S seconds and whenever a new track starts, for the offline review
//   (offline-detect.py);
// - does ONE PTZ round trip on garden-1 at ~5 min (back to the preset it started on; skipped if
//   it is not on a preset, or with REAL_PTZ=0);
// - SIGTERMs dd-daemon once half way through and times the warm (cached CoreML) restart;
// - at the end writes soak.json (tracks with samples, coverage, segments, transitions, health
//   and process series) into the kept temp dir and prints a summary.
// Talk-back is never opened (no cloud password hash configured -> "not tested").
// Everything it started is stopped at the end. The temp dir (recordings, frames, soak.json) is
// KEPT for offline-detect.py; delete it afterwards (the path is printed).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { analyticsCoverage, recordingSegments, trackSamples, tracks } from "@doggodash/db";
import { parseCameraConfig } from "@doggodash/shared";
import { asc } from "drizzle-orm";
import { tempDir } from "../helpers.js";
import {
  ApiClient,
  executable,
  FFMPEG,
  FFPROBE,
  GO2RTC,
  REPO_ROOT,
  readSetupToken,
  type Stack,
  startStack,
  waitFor,
  writeConfigs,
} from "../integration/helpers.js";

const run = promisify(execFile);
const MINUTES = Number(process.env["REAL_MINUTES"] ?? "40");
const GRAB_S = Number(process.env["REAL_GRAB_S"] ?? "20");
const CAMERAS_FILE =
  process.env["DOGGODASH_CAMERAS"] ?? join(REPO_ROOT, "config", "cameras.local.yaml");
const PTZ_CAMERA = process.env["REAL_PTZ_CAMERA"] ?? "garden-1";
const PTZ_ENABLED = process.env["REAL_PTZ"] !== "0";
const DAEMON_RESTART = process.env["REAL_DAEMON_RESTART"] !== "0";
const ANALYTICS_PORT = 1986;
const DAEMON_BIN =
  process.env["DD_DAEMON_BIN"] ?? join(REPO_ROOT, "target", "release", "dd-daemon");
const MODEL = process.env["DD_MODEL_PATH"] ?? join(REPO_ROOT, "models", "rfdetr-n.onnx");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (msg: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${msg}`);

async function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

async function foreignClients(): Promise<string[]> {
  const { stdout } = await run("ps", ["-axo", "pid=,comm="]);
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) =>
      /(^|\/)(go2rtc|ffmpeg|ffprobe|dd-daemon)$/.test(l.split(/\s+/).slice(1).join(" ")),
    )
    .map((l) => l.split(/\s+/)[0] ?? "");
}

/** Established TCP connections to host:554, by process name (never prints the host). */
async function rtspSessions(host: string): Promise<Record<string, number>> {
  try {
    const { stdout } = await run("lsof", ["-nP", `-iTCP@${host}:554`, "-sTCP:ESTABLISHED"]);
    const out: Record<string, number> = {};
    for (const line of stdout.split("\n").slice(1)) {
      const name = line.split(/\s+/)[0];
      if (name) out[name] = (out[name] ?? 0) + 1;
    }
    return out;
  } catch {
    return {};
  }
}

interface Proc {
  pid: number;
  ppid: number;
  rssKb: number;
  cpuS: number;
  comm: string;
}

/** ps cputime "[[H:]M]M:SS.ss" -> seconds. */
function cpuSeconds(text: string): number {
  return text.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}

async function processes(): Promise<Map<number, Proc>> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,time=,comm="]);
  const out = new Map<number, Proc>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    out.set(Number(m[1]), {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      rssKb: Number(m[3]),
      cpuS: cpuSeconds(m[4] ?? "0"),
      comm: (m[5] ?? "").split("/").pop() ?? "",
    });
  }
  return out;
}

type Group = "daemon" | "daemonFfmpeg" | "go2rtc" | "recorderFfmpeg" | "node" | "grabber";

function stats(values: number[]) {
  const n = values.length;
  if (n === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const q = (p: number) => sorted[Math.min(n - 1, Math.floor(p * n))] ?? 0;
  const r = (v: number) => Number(v.toFixed(3));
  return {
    n,
    min: r(sorted[0] ?? 0),
    p50: r(q(0.5)),
    p95: r(q(0.95)),
    max: r(sorted[n - 1] ?? 0),
    mean: r(mean),
  };
}

async function main(): Promise<void> {
  if (process.env["DOGGODASH_REAL_CAMERAS"] !== "1") {
    console.log("skipped: set DOGGODASH_REAL_CAMERAS=1 (only with the user's go-ahead)");
    return;
  }
  if (!executable(DAEMON_BIN)) throw new Error(`no dd-daemon at ${DAEMON_BIN}`);
  if ((statSync(CAMERAS_FILE).mode & 0o077) !== 0) throw new Error("cameras file must be 0600");
  for (const port of [1984, 8554, 8555, ANALYTICS_PORT, 18090]) {
    if (!(await portFree(port))) throw new Error(`port ${port} is in use`);
  }
  const foreign = await foreignClients();
  if (foreign.length > 0) {
    throw new Error(
      `other go2rtc/ffmpeg/ffprobe/dd-daemon processes run (pids ${foreign.join(",")})`,
    );
  }
  const cameras = parseCameraConfig(readFileSync(CAMERAS_FILE, "utf8")).cameras;
  const secretsToCheck = cameras.flatMap((c) => [c.host, c.rtsp.username, c.rtsp.password]);
  for (const cam of cameras) {
    const s = await rtspSessions(cam.host);
    if (Object.keys(s).length > 0) {
      throw new Error(`${cam.id} already has RTSP sessions from: ${Object.keys(s).join(",")}`);
    }
  }
  say(`preconditions ok; cameras ${cameras.map((c) => c.id).join(", ")}; ${MINUTES} min`);

  const tmp = tempDir("dd-real-analytics-");
  const dataDir = join(tmp.dir, "data");
  const recordingsDir = join(tmp.dir, "recordings");
  const framesDir = join(tmp.dir, "frames");
  mkdirSync(framesDir, { recursive: true });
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
http: { host: 127.0.0.1, port: 18090, allowed_clients: [loopback] }
go2rtc:
  binary: ${GO2RTC}
  api_port: 1984
  rtsp_port: 8554
  webrtc_listen: "127.0.0.1:8555"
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
log_level: info
`,
    "",
  );

  const result: Record<string, unknown> = {
    minutes: MINUTES,
    startedAt: new Date().toISOString(),
    host: {
      cpus: (await run("sysctl", ["-n", "machdep.cpu.brand_string"])).stdout.trim(),
      memGiB: Number((await run("sysctl", ["-n", "hw.memsize"])).stdout.trim()) / 2 ** 30,
    },
  };
  const sessionMax: Record<
    string,
    { max: number; maxGo2rtc: number; other: number; samples: number }
  > = {};
  for (const c of cameras) sessionMax[c.id] = { max: 0, maxGo2rtc: 0, other: 0, samples: 0 };
  const transitions: { tMs: number; what: string; value: unknown }[] = [];
  const healthSeries: unknown[] = [];
  const procSeries: {
    tMs: number;
    cpuPct: Record<string, number>;
    rssMb: Record<string, number>;
  }[] = [];
  const grabs: { cameraId: string; tsMs: number; file: string; why: string; ok: boolean }[] = [];
  const events: Record<string, unknown> = {};
  const timers: NodeJS.Timeout[] = [];
  let stack: Stack | null = null;
  let ptzRestore: (() => Promise<void>) | null = null;
  let stopping = false;

  try {
    stack = await startStack({ ...paths, camerasYaml: CAMERAS_FILE });
    const s = stack;
    const services = s.server.services;
    const bootAt = Date.now();
    const rel = () => Date.now() - bootAt;
    const api = new ApiClient(s.origin);
    await api.post("/api/auth/setup", {
      setupToken: readSetupToken(join(dataDir, "run")),
      username: "tester",
      password: "real-camera-soak-pass",
    });

    // 1 s status poll: record every change.
    const last = new Map<string, string>();
    const note = (what: string, value: unknown) => {
      const key = JSON.stringify(value);
      if (last.get(what) === key) return;
      last.set(what, key);
      transitions.push({ tMs: rel(), what, value });
      say(`${what} -> ${key}`);
    };
    const pollStatus = () => {
      const st = services.analytics.analyticsStatus();
      note("analytics.state", st.state);
      note("daemon.bootId", st.daemon?.bootId ?? null);
      note(
        "ep",
        st.ep ? `${st.ep.active}/${st.ep.coreml}${st.ep.error ? ` ${st.ep.error}` : ""}` : null,
      );
      note("daemon.pid", services.analytics.processStatus()?.pid ?? null);
      for (const c of st.cameras) note(`camera.${c.cameraId}`, c.state);
    };
    timers.push(setInterval(pollStatus, 1000));
    pollStatus();

    // 15 s: health snapshot + camera sessions.
    let lastHealthAt = 0;
    const healthTick = async () => {
      const st = services.analytics.analyticsStatus();
      if (st.lastHealthMs && st.lastHealthMs !== lastHealthAt) {
        lastHealthAt = st.lastHealthMs;
        healthSeries.push({
          tMs: rel(),
          ep: st.ep?.active ?? null,
          rssMb: st.rssBytes == null ? null : Math.round(st.rssBytes / 2 ** 20),
          spool: st.spool,
          cameras: st.cameras.map((c) => ({
            id: c.cameraId,
            state: c.state,
            ...c.health,
            coverageToday: c.coverageToday,
          })),
        });
      }
      for (const c of cameras) {
        const sess = await rtspSessions(c.host);
        const total = Object.values(sess).reduce((a, b) => a + b, 0);
        const rec = sessionMax[c.id];
        if (!rec) continue;
        rec.samples++;
        rec.max = Math.max(rec.max, total);
        rec.maxGo2rtc = Math.max(rec.maxGo2rtc, sess["go2rtc"] ?? 0);
        rec.other = Math.max(rec.other, total - (sess["go2rtc"] ?? 0));
      }
    };
    timers.push(setInterval(() => void healthTick(), 15_000));

    // 5 s: CPU/RSS by process group (per-pid cputime deltas). Frame grabbers are left out.
    const grabbing = new Set<number>();
    let prev: { at: number; procs: Map<number, Proc>; node: NodeJS.CpuUsage } | null = null;
    const procTick = async () => {
      const at = Date.now();
      const procs = await processes();
      const nodeCpu = process.cpuUsage();
      const daemonPid = services.analytics.processStatus()?.pid;
      const go2rtcPid = services.go2rtc.processStatus().pid;
      const group = (p: Proc): Group | null => {
        if (p.pid === daemonPid) return "daemon";
        if (p.pid === go2rtcPid) return "go2rtc";
        if (p.comm === "ffmpeg" && daemonPid && p.ppid === daemonPid) return "daemonFfmpeg";
        if (p.comm === "ffmpeg" && p.ppid === process.pid) {
          return grabbing.has(p.pid) ? "grabber" : "recorderFfmpeg";
        }
        return null;
      };
      const cpuPct: Record<string, number> = {};
      const rssMb: Record<string, number> = {};
      for (const p of procs.values()) {
        const g = group(p);
        if (!g || g === "grabber") continue;
        rssMb[g] = (rssMb[g] ?? 0) + p.rssKb / 1024;
        const before = prev?.procs.get(p.pid);
        if (prev && before) {
          cpuPct[g] = (cpuPct[g] ?? 0) + ((p.cpuS - before.cpuS) / ((at - prev.at) / 1000)) * 100;
        }
      }
      rssMb["node"] = process.memoryUsage().rss / 2 ** 20;
      if (prev) {
        const d = nodeCpu.user + nodeCpu.system - (prev.node.user + prev.node.system);
        cpuPct["node"] = (d / 1000 / (at - prev.at)) * 100;
        procSeries.push({
          tMs: rel(),
          cpuPct: Object.fromEntries(
            Object.entries(cpuPct).map(([k, v]) => [k, Number(v.toFixed(1))]),
          ),
          rssMb: Object.fromEntries(Object.entries(rssMb).map(([k, v]) => [k, Math.round(v)])),
        });
      }
      prev = { at, procs, node: nodeCpu };
    };
    timers.push(setInterval(() => void procTick().catch(() => {}), 5000));

    // Sub-frame grabs through go2rtc's loopback RTSP (a go2rtc consumer, not a camera session).
    const grab = async (cameraId: string, why: string) => {
      if (stopping) return;
      const tsMs = Date.now();
      const file = `${cameraId}-${tsMs}-${why}.png`;
      const child = execFile(
        FFMPEG,
        [
          ...["-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp"],
          ...["-i", `${services.go2rtc.rtspUrl(cameraId, "sub")}?video`],
          ...["-frames:v", "1", "-y", join(framesDir, file)],
        ],
        { timeout: 15_000 },
      );
      if (child.pid) grabbing.add(child.pid);
      const ok = await new Promise<boolean>((resolve) =>
        child.on("exit", (code) => resolve(code === 0)),
      );
      if (child.pid) grabbing.delete(child.pid);
      grabs.push({ cameraId, tsMs, file, why, ok });
    };
    let grabIndex = 0;
    timers.push(
      setInterval(
        () => {
          const cam = cameras[grabIndex++ % cameras.length];
          if (cam) void grab(cam.id, "periodic");
        },
        (GRAB_S * 1000) / cameras.length,
      ),
    );
    // New tracks: grab the moment they appear (once at start, once 3 s later).
    const seenTracks = new Set<number>();
    timers.push(
      setInterval(() => {
        const rows = services.db.db
          .select({ id: tracks.id, cameraId: tracks.cameraId, cls: tracks.class })
          .from(tracks)
          .all();
        for (const r of rows) {
          if (seenTracks.has(r.id)) continue;
          seenTracks.add(r.id);
          say(`new track ${r.id} ${r.cameraId} ${r.cls}`);
          void grab(r.cameraId, `track${r.id}`);
          setTimeout(() => void grab(r.cameraId, `track${r.id}b`), 3000);
        }
      }, 1000),
    );

    // Startup: daemon running, cameras analysing, CoreML swapped in (cold compile).
    const startup: Record<string, number | null> = {};
    await waitFor(
      () => cameras.every((c) => services.recorder.state(c.id).state === "recording"),
      60_000,
      "recorders",
    );
    startup["recordingMs"] = rel();
    await waitFor(
      () => services.analytics.analyticsStatus().state === "running",
      120_000,
      "daemon running",
    );
    startup["daemonRunningMs"] = rel();
    await waitFor(
      () => services.analytics.analyticsStatus().cameras.every((c) => c.state === "analysing"),
      120_000,
      "cameras analysing",
    );
    startup["analysingMs"] = rel();
    const coldEp = await waitFor(
      () => {
        const ep = services.analytics.analyticsStatus().ep;
        return ep && (ep.active === "coreml" || ep.coreml === "failed") ? ep : null;
      },
      300_000,
      "CoreML swap",
      250,
    ).catch(() => null);
    startup["coremlActiveMs"] = coldEp?.active === "coreml" ? rel() : null;
    events["coldStart"] = { ...startup, ep: coldEp };
    say(`cold start: ${JSON.stringify(events["coldStart"])}`);

    // ~5 min: one PTZ round trip on garden-1, back to the preset it started on.
    const ptzAt = bootAt + 5 * 60_000;
    if (Date.now() < ptzAt) await sleep(ptzAt - Date.now());
    type PtzState = {
      position: { pan: number; tilt: number; zoom: number } | null;
      moving: boolean;
      presets: { id: number; name: string; position?: { pan: number; tilt: number } }[];
    };
    const ptzGet = async () => (await api.get<PtzState>(`/api/cameras/${PTZ_CAMERA}/ptz`)).body;
    const ptz: Record<string, unknown> = {};
    try {
      if (!PTZ_ENABLED) throw new Error("disabled with REAL_PTZ=0");
      const st = await waitFor(
        async () => {
          const b = await ptzGet();
          return b.position && b.presets.length > 0 ? b : null;
        },
        30_000,
        "PTZ state",
        1000,
      );
      const startPos = st.position as { pan: number; tilt: number };
      const near = (
        a: { pan: number; tilt: number },
        b: { pan: number; tilt: number },
        tol: number,
      ) => Math.abs(a.pan - b.pan) <= tol && Math.abs(a.tilt - b.tilt) <= tol;
      const home = st.presets.find((p) => p.position && near(p.position, startPos, 0.01));
      ptz["startedOnPreset"] = home ? home.name : null;
      if (!home) {
        ptz["result"] = "skipped: not on a preset";
      } else {
        ptzRestore = async () => {
          await api.post(`/api/cameras/${PTZ_CAMERA}/ptz/presets/${home.id}/goto`);
        };
        const moveAt = rel();
        ptz["moveAtMs"] = moveAt;
        await api.post(`/api/cameras/${PTZ_CAMERA}/ptz/move`, { pan: 0.5, tilt: 0 });
        await sleep(300);
        await api.post(`/api/cameras/${PTZ_CAMERA}/ptz/stop`);
        await waitFor(
          async () => {
            const b = await ptzGet();
            return !b.moving && b.position ? b.position : null;
          },
          15_000,
          "stopped after move",
          250,
        );
        ptz["stoppedMs"] = rel() - moveAt;
        await ptzRestore();
        const back = await waitFor(
          async () => {
            const b = await ptzGet();
            return !b.moving && b.position && near(b.position, startPos, 0.01) ? b.position : null;
          },
          30_000,
          "back on the starting preset",
          250,
        );
        ptzRestore = null;
        ptz["backMs"] = rel() - moveAt;
        ptz["returnError"] = {
          pan: Number((back.pan - startPos.pan).toFixed(4)),
          tilt: Number((back.tilt - startPos.tilt).toFixed(4)),
        };
        const analysing = await waitFor(
          () =>
            services.analytics.analyticsStatus().cameras.find((c) => c.cameraId === PTZ_CAMERA)
              ?.state === "analysing",
          60_000,
          "analysing after PTZ",
          250,
        ).then(
          () => rel() - moveAt,
          () => null,
        );
        ptz["analysingAgainMs"] = analysing;
        ptz["result"] = "ok";
      }
    } catch (err) {
      ptz["result"] = `failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    events["ptz"] = ptz;
    say(`ptz: ${JSON.stringify(ptz)}`);

    // Half way: SIGTERM dd-daemon once; the supervisor restarts it (warm CoreML cache).
    const restartAt = bootAt + (MINUTES * 60_000) / 2;
    if (Date.now() < restartAt) await sleep(restartAt - Date.now());
    if (DAEMON_RESTART) {
      const before = services.analytics.processStatus();
      const oldBoot = services.analytics.analyticsStatus().daemon?.bootId;
      const killAt = rel();
      if (before?.pid) process.kill(before.pid, "SIGTERM");
      const r: Record<string, unknown> = { killAtMs: killAt };
      await waitFor(
        () => {
          const st = services.analytics.analyticsStatus();
          return st.state === "running" && st.daemon && st.daemon.bootId !== oldBoot;
        },
        120_000,
        "daemon back",
        250,
      );
      r["runningMs"] = rel() - killAt;
      await waitFor(
        () => services.analytics.analyticsStatus().cameras.every((c) => c.state === "analysing"),
        120_000,
        "analysing after restart",
        250,
      );
      r["analysingMs"] = rel() - killAt;
      const ep = await waitFor(
        () => {
          const e = services.analytics.analyticsStatus().ep;
          return e && (e.active === "coreml" || e.coreml === "failed") ? e : null;
        },
        300_000,
        "CoreML after restart",
        250,
      ).catch(() => null);
      r["coremlActiveMs"] = ep?.active === "coreml" ? rel() - killAt : null;
      r["ep"] = ep;
      events["warmRestart"] = r;
      say(`warm restart: ${JSON.stringify(r)}`);
    }

    const endAt = bootAt + MINUTES * 60_000;
    while (Date.now() < endAt) await sleep(Math.min(30_000, endAt - Date.now()));
    stopping = true;
    await healthTick();
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    await sleep(3000); // let grabs finish

    // Export.
    const db = services.db.db;
    const trackRows = db.select().from(tracks).orderBy(asc(tracks.startMs)).all();
    const sampleRows = db.select().from(trackSamples).orderBy(asc(trackSamples.tsMs)).all();
    result["tracks"] = trackRows.map((t) => {
      const ss = sampleRows.filter((x) => x.trackId === t.id);
      return {
        id: t.id,
        cameraId: t.cameraId,
        class: t.class,
        startMs: t.startMs,
        endMs: t.endMs,
        durationS: t.endMs == null ? null : (t.endMs - t.startMs) / 1000,
        endReason: t.endReason,
        maxScore: t.maxScore,
        medianScore: t.medianScore,
        sampleCount: t.sampleCount,
        stationaryMs: t.stationaryMs,
        movingMs: t.movingMs,
        best: { tsMs: t.bestTsMs, x: t.bestX, y: t.bestY, w: t.bestW, h: t.bestH },
        thumbState: t.thumbState,
        thumbPath: t.thumbPath,
        scores: stats(ss.map((x) => x.score)),
        boxH: stats(ss.map((x) => x.h)),
        samples: ss.map((x) => ({
          tsMs: x.tsMs,
          score: x.score,
          x: x.x,
          y: x.y,
          w: x.w,
          h: x.h,
          st: x.stationary,
        })),
      };
    });
    result["coverage"] = db
      .select()
      .from(analyticsCoverage)
      .orderBy(asc(analyticsCoverage.startMs))
      .all();
    result["segments"] = db
      .select({
        cameraId: recordingSegments.cameraId,
        path: recordingSegments.path,
        startMs: recordingSegments.startMs,
        endMs: recordingSegments.endMs,
        hasGap: recordingSegments.hasGap,
      })
      .from(recordingSegments)
      .orderBy(asc(recordingSegments.startMs))
      .all();
    result["bootAtMs"] = bootAt;
    result["events"] = events;
    result["transitions"] = transitions;
    result["health"] = healthSeries;
    result["proc"] = procSeries;
    const groups = ["daemon", "daemonFfmpeg", "go2rtc", "recorderFfmpeg", "node"];
    result["procSummary"] = Object.fromEntries(
      groups.map((g) => [
        g,
        {
          cpuPct: stats(
            procSeries.map((p) => p.cpuPct[g]).filter((v): v is number => v !== undefined),
          ),
          rssMb: stats(
            procSeries.map((p) => p.rssMb[g]).filter((v): v is number => v !== undefined),
          ),
        },
      ]),
    );
    result["procTotal"] = {
      cpuPct: stats(procSeries.map((p) => Object.values(p.cpuPct).reduce((a, b) => a + b, 0))),
      rssMb: stats(procSeries.map((p) => Object.values(p.rssMb).reduce((a, b) => a + b, 0))),
    };
    result["rtspSessions"] = sessionMax;
    result["grabs"] = grabs;
    result["analyticsStatusEnd"] = services.analytics.analyticsStatus();
    result["processes"] = [
      services.go2rtc.processStatus(),
      services.analytics.processStatus(),
      ...services.recorder.processes(),
    ].map((p) => (p ? { name: p.name, state: p.state, restarts24h: p.restarts24h } : null));
    const log = readFileSync(paths.logFile, "utf8");
    result["logLeaksSecrets"] = secretsToCheck.some((v) => v.length >= 4 && log.includes(v));
    const scrub = (text: string) => {
      let out = text.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>");
      for (const v of secretsToCheck) if (v.length >= 4) out = out.split(v).join("<secret>");
      return out;
    };
    const counts = new Map<string, number>();
    for (const line of log.split("\n").filter((l) => /"level":(40|50|60)/.test(l))) {
      try {
        const j = JSON.parse(line) as { msg?: string; area?: string; camera?: string };
        const key = scrub(`${j.area ?? ""} ${j.camera ?? ""} ${j.msg ?? ""}`.trim()).slice(0, 200);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      } catch {
        // not JSON
      }
    }
    result["logWarnings"] = Object.fromEntries(counts);
    result["talkback"] = "not tested (no cloud password hash configured)";
  } finally {
    stopping = true;
    for (const t of timers) clearInterval(t);
    if (ptzRestore) await ptzRestore().catch(() => {});
    if (stack) await stack.stop().catch((err: unknown) => console.error("shutdown failed", err));
  }
  const text = JSON.stringify(result, null, 1);
  for (const v of secretsToCheck) if (v.length >= 4 && text.includes(v)) throw new Error("leak");
  writeFileSync(join(tmp.dir, "soak.json"), text);
  const tr =
    (result["tracks"] as {
      cameraId: string;
      class: string;
      maxScore: number;
      durationS: number | null;
      endReason: string | null;
    }[]) ?? [];
  console.log(
    JSON.stringify(
      {
        events: result["events"],
        procSummary: result["procSummary"],
        procTotal: result["procTotal"],
        rtspSessions: result["rtspSessions"],
        tracks: tr.map(
          (t) =>
            `${t.cameraId} ${t.class} max ${t.maxScore.toFixed(2)} ${t.durationS ?? "open"} s ${t.endReason}`,
        ),
        grabs: (result["grabs"] as unknown[]).length,
        logLeaksSecrets: result["logLeaksSecrets"],
        logWarnings: result["logWarnings"],
      },
      null,
      1,
    ),
  );
  console.log(
    `kept ${tmp.dir} (soak.json, frames/, recordings/): delete it after offline-detect.py`,
  );
}

await main();

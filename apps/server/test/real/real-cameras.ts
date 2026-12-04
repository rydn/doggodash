// T15 part B: soak the real server stack against the REAL cameras (garden-1, garden-2) and print
// scrubbed measurements (camera ids only: never hosts, MACs, usernames or firmware builds).
//
// Run ALONE, only with the user's go-ahead, with nothing else connected to the cameras:
//   DOGGODASH_REAL_CAMERAS=1 REAL_MINUTES=16 \
//     pnpm --filter @doggodash/server exec tsx test/real/real-cameras.ts [out.json]
//
// It boots bootServer with every real area (production go2rtc ports 1984/8554, WebRTC on loopback
// only) on config/cameras.local.yaml, a temp data dir and a temp recordings dir, then:
// records for REAL_MINUTES; checks the live WS proxy (MSE main+sub, WebRTC answer) per camera;
// samples camera TCP sessions (lsof) and go2rtc producers; does ONE PTZ round trip on garden-1
// (brief move, then back to the preset it started on; skipped if it is not on a preset);
// SIGTERMs go2rtc once and times the recovery; reads each camera's ONVIF clock at start and end.
// Talk-back is never opened (no cloud password hash configured -> "not tested").
// Everything it started is stopped at the end; the temp dirs are removed unless REAL_KEEP=1.
import { execFile } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { recordingSegments } from "@doggodash/db";
import { parseCameraConfig } from "@doggodash/shared";
import { asc } from "drizzle-orm";
import { Onvif } from "onvif";
import { WebSocket } from "ws";
import { tempDir } from "../helpers.js";
import {
  ApiClient,
  FFMPEG,
  FFPROBE,
  ffprobe,
  GO2RTC,
  REPO_ROOT,
  readSetupToken,
  type Stack,
  startStack,
  waitFor,
  webrtcOffer,
  writeConfigs,
} from "../integration/helpers.js";

const run = promisify(execFile);
const MINUTES = Number(process.env["REAL_MINUTES"] ?? "16");
const CAMERAS_FILE =
  process.env["DOGGODASH_CAMERAS"] ?? join(REPO_ROOT, "config", "cameras.local.yaml");
const PTZ_CAMERA = process.env["REAL_PTZ_CAMERA"] ?? "garden-1";
/** REAL_PTZ=0 skips the PTZ round trip (e.g. on a second soak the same day). */
const PTZ_ENABLED = process.env["REAL_PTZ"] !== "0";
const OUT = process.argv[2] ?? null;

type Segment = typeof recordingSegments.$inferSelect;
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

/** Other processes that could hold camera sessions (go2rtc/ffmpeg/ffprobe), ours excluded. */
async function foreignCameraClients(): Promise<string[]> {
  const { stdout } = await run("ps", ["-axo", "pid=,comm="]);
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /(^|\/)(go2rtc|ffmpeg|ffprobe)$/.test(l.split(/\s+/).slice(1).join(" ")))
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
    return {}; // lsof exits 1 when nothing matches
  }
}

async function onvifClockOffsetMs(cam: {
  host: string;
  onvif: { port: number };
  rtsp: { username: string; password: string };
}): Promise<number | null> {
  const device = new Onvif({
    hostname: cam.host,
    port: cam.onvif.port,
    username: cam.rtsp.username,
    password: cam.rtsp.password,
    timeout: 5000,
  });
  try {
    const before = Date.now();
    const dt = await device.getSystemDateAndTime();
    const after = Date.now();
    return dt.dateTime.getTime() - (before + after) / 2;
  } catch {
    return null;
  } finally {
    await device.close().catch(() => {});
  }
}

async function mseCheck(
  origin: string,
  cookie: string,
  cameraId: string,
  kind: "main" | "sub",
  seconds: number,
): Promise<{ codecs: string; bytes: number; firstByteMs: number | null }> {
  const ws = new WebSocket(`${origin.replace("http", "ws")}/api/live/${cameraId}/${kind}/ws`, {
    headers: { origin, cookie },
  });
  let codecs = "";
  let bytes = 0;
  let firstByteMs: number | null = null;
  const opened = Date.now();
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      ws.send(
        JSON.stringify({
          type: "mse",
          value: "avc1.640029,avc1.64002A,avc1.640033,mp4a.40.2,mp4a.40.5,opus",
        }),
      );
      resolve();
    });
    ws.once("error", reject);
    ws.once("unexpected-response", (_q, res) => reject(new Error(`refused ${res.statusCode}`)));
  });
  ws.on("message", (data: Buffer, isBinary) => {
    if (!isBinary) {
      const msg = JSON.parse(data.toString()) as { type: string; value: string };
      if (msg.type === "mse") codecs = msg.value;
    } else {
      firstByteMs ??= Date.now() - opened;
      bytes += data.length;
    }
  });
  await sleep(seconds * 1000);
  ws.close();
  return { codecs, bytes, firstByteMs };
}

async function webrtcAnswer(origin: string, cookie: string, cameraId: string): Promise<boolean> {
  const ws = new WebSocket(`${origin.replace("http", "ws")}/api/live/${cameraId}/sub/ws`, {
    headers: { origin, cookie },
  });
  try {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 15_000);
      ws.on("message", (data: Buffer, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString()) as { type: string; value: string };
        if (msg.type === "webrtc/answer") {
          clearTimeout(timer);
          resolve(/^v=0/.test(msg.value));
        }
      });
      ws.once("open", () =>
        ws.send(JSON.stringify({ type: "webrtc/offer", value: webrtcOffer() })),
      );
      ws.once("error", () => resolve(false));
    });
  } finally {
    ws.close();
  }
}

function union(segs: Segment[]): number {
  const sorted = [...segs].sort((a, b) => a.startMs - b.startMs);
  let covered = 0;
  let curStart = -1;
  let curEnd = -1;
  for (const s of sorted) {
    if (s.startMs > curEnd) {
      if (curEnd > curStart) covered += curEnd - curStart;
      curStart = s.startMs;
      curEnd = s.endMs;
    } else curEnd = Math.max(curEnd, s.endMs);
  }
  if (curEnd > curStart) covered += curEnd - curStart;
  return covered;
}

function stats(values: number[]) {
  const n = values.length;
  if (n === 0) return null;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return { n, min: Math.min(...values), max: Math.max(...values), mean, sd };
}

async function main(): Promise<void> {
  if (process.env["DOGGODASH_REAL_CAMERAS"] !== "1") {
    console.log("skipped: set DOGGODASH_REAL_CAMERAS=1 (only with the user's go-ahead)");
    return;
  }
  // Preconditions.
  if ((statSync(CAMERAS_FILE).mode & 0o077) !== 0) throw new Error("cameras file must be 0600");
  for (const port of [1984, 8554, 8555]) {
    if (!(await portFree(port))) throw new Error(`port ${port} is in use: another go2rtc?`);
  }
  const foreign = await foreignCameraClients();
  if (foreign.length > 0) {
    throw new Error(
      `other go2rtc/ffmpeg/ffprobe processes are running (pids ${foreign.join(",")})`,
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

  const tmp = tempDir("dd-real-");
  const dataDir = join(tmp.dir, "data");
  const recordingsDir = join(tmp.dir, "recordings");
  const paths = writeConfigs(
    tmp.dir,
    `version: 1
data_dir: ${dataDir}
recordings:
  dir: ${recordingsDir}
  segment_seconds: 60
  # The temp dir sits on the internal disk: no free-space guard (it would delete the footage).
  min_free_gib: 0
  min_free_percent: 0
http: { host: 127.0.0.1, port: 18090, allowed_clients: [loopback] }
go2rtc:
  binary: ${GO2RTC}
  api_port: 1984
  rtsp_port: 8554
  webrtc_listen: "127.0.0.1:8555"
ffmpeg: { ffmpeg: ${FFMPEG}, ffprobe: ${FFPROBE} }
log_level: info
`,
    "",
  );
  const result: Record<string, unknown> = { minutes: MINUTES, startedAt: new Date().toISOString() };
  const sessionSamples: Record<string, { max: number; maxGo2rtc: number; other: number }> = {};
  for (const c of cameras) sessionSamples[c.id] = { max: 0, maxGo2rtc: 0, other: 0 };
  let stack: Stack | null = null;
  let ptzRestore: (() => Promise<void>) | null = null;
  let sampler: NodeJS.Timeout | null = null;

  const sample = async () => {
    for (const c of cameras) {
      const s = await rtspSessions(c.host);
      const total = Object.values(s).reduce((a, b) => a + b, 0);
      const rec = sessionSamples[c.id];
      if (!rec) continue;
      rec.max = Math.max(rec.max, total);
      rec.maxGo2rtc = Math.max(rec.maxGo2rtc, s["go2rtc"] ?? 0);
      rec.other = Math.max(rec.other, total - (s["go2rtc"] ?? 0));
    }
  };

  try {
    const clockStart: Record<string, number | null> = {};
    for (const c of cameras) clockStart[c.id] = await onvifClockOffsetMs(c);

    // The camera config is used in place (never copied): point the stack at it.
    stack = await startStack({ ...paths, camerasYaml: CAMERAS_FILE });
    const s = stack;
    const services = s.server.services;
    const api = new ApiClient(s.origin);
    await api.post("/api/auth/setup", {
      setupToken: readSetupToken(join(dataDir, "run")),
      username: "tester",
      password: "real-camera-soak-pass",
    });
    const cookie = api.cookie ?? "";
    const bootAt = Date.now();
    sampler = setInterval(() => void sample(), 15_000);

    const firstRecording: Record<string, number> = {};
    await waitFor(
      () => {
        for (const c of cameras) {
          if (
            firstRecording[c.id] === undefined &&
            services.recorder.state(c.id).state === "recording"
          ) {
            firstRecording[c.id] = Date.now() - bootAt;
          }
        }
        return cameras.every((c) => firstRecording[c.id] !== undefined);
      },
      60_000,
      "both recorders recording",
    );
    say(`recording: ${JSON.stringify(firstRecording)} ms after boot`);
    result["recordingAfterBootMs"] = firstRecording;

    const rows = (): Segment[] =>
      services.db.db.select().from(recordingSegments).orderBy(asc(recordingSegments.startMs)).all();

    // ~2 min in: live checks.
    await sleep(90_000);
    const live: Record<string, unknown> = {};
    for (const c of cameras) {
      const sub = await mseCheck(s.origin, cookie, c.id, "sub", 10);
      const mainAndSub = await Promise.all([
        mseCheck(s.origin, cookie, c.id, "main", 10),
        mseCheck(s.origin, cookie, c.id, "sub", 10),
        (async () => {
          await sleep(6000);
          return rtspSessions(c.host);
        })(),
      ]);
      const answered = await webrtcAnswer(s.origin, cookie, c.id);
      live[c.id] = {
        sub: { codecs: sub.codecs, kB: Math.round(sub.bytes / 1000), firstByteMs: sub.firstByteMs },
        main: {
          codecs: mainAndSub[0].codecs,
          kB: Math.round(mainAndSub[0].bytes / 1000),
          firstByteMs: mainAndSub[0].firstByteMs,
        },
        sessionsWhileMainAndSubViewed: Object.values(mainAndSub[2]).reduce((a, b) => a + b, 0),
        webrtcAnswer: answered,
      };
      say(`live ${c.id}: ${JSON.stringify(live[c.id])}`);
    }
    result["live"] = live;
    const streams = (await (
      await fetch(services.go2rtc.apiUrl("/api/streams"), { headers: services.go2rtc.apiHeaders() })
    ).json()) as Record<string, { producers?: unknown[] | null; consumers?: unknown[] | null }>;
    result["go2rtcStreams"] = Object.fromEntries(
      Object.entries(streams).map(([name, st]) => [
        name,
        { producers: st.producers?.length ?? 0, consumers: st.consumers?.length ?? 0 },
      ]),
    );

    // ~3 min in: one PTZ round trip on garden-1, back to the preset it started on.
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
      ptz["presets"] = st.presets.length;
      ptz["startedOnPreset"] = home ? home.name : null;
      if (!home) {
        ptz["result"] = "skipped: camera is not on a preset, so it could not be returned exactly";
      } else {
        ptzRestore = async () => {
          await api.post(`/api/cameras/${PTZ_CAMERA}/ptz/presets/${home.id}/goto`);
        };
        const moveAt = Date.now();
        await api.post(`/api/cameras/${PTZ_CAMERA}/ptz/move`, { pan: 0.5, tilt: 0 });
        await sleep(300);
        await api.post(`/api/cameras/${PTZ_CAMERA}/ptz/stop`);
        const moved = await waitFor(
          async () => {
            const b = await ptzGet();
            return !b.moving && b.position ? b.position : null;
          },
          15_000,
          "stopped after move",
          250,
        );
        ptz["stoppedAfterMoveMs"] = Date.now() - moveAt;
        ptz["movedPan"] = Number((moved.pan - startPos.pan).toFixed(4));
        const gotoAt = Date.now();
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
        ptz["returnMs"] = Date.now() - gotoAt;
        ptz["returnError"] = {
          pan: Number((back.pan - startPos.pan).toFixed(4)),
          tilt: Number((back.tilt - startPos.tilt).toFixed(4)),
        };
        const log = (
          await api.get<{ event: string; source: string }[]>(
            `/api/cameras/${PTZ_CAMERA}/pose-log?limit=20`,
          )
        ).body;
        ptz["poseEvents"] = log.map((e) => `${e.event}/${e.source}`).reverse();
        ptz["result"] = "ok";
      }
    } catch (err) {
      ptz["result"] = `failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    say(`ptz: ${JSON.stringify(ptz)}`);
    result["ptz"] = ptz;

    // Halfway: restart go2rtc once (SIGTERM; the supervisor brings it back).
    const restartAt = t0 + (MINUTES * 60_000) / 2;
    if (Date.now() < restartAt) await sleep(restartAt - Date.now());
    const before = services.go2rtc.processStatus();
    const killAt = Date.now();
    if (before.pid) process.kill(before.pid, "SIGTERM");
    const restart: Record<string, unknown> = {};
    await waitFor(
      () => {
        const st = services.go2rtc.processStatus();
        return st.state === "running" && st.pid !== before.pid;
      },
      60_000,
      "go2rtc back",
    );
    restart["go2rtcBackMs"] = Date.now() - killAt;
    await waitFor(
      () => {
        for (const c of cameras) {
          if (
            restart[`${c.id}.firstSegmentAfterMs`] === undefined &&
            rows().some(
              (r) => r.cameraId === c.id && r.createdMs > killAt && r.startMs > killAt - 5000,
            )
          ) {
            restart[`${c.id}.firstSegmentAfterMs`] = Date.now() - killAt;
          }
        }
        return cameras.every((c) => restart[`${c.id}.firstSegmentAfterMs`] !== undefined);
      },
      240_000,
      "segments after the go2rtc restart",
      1000,
    );
    say(`go2rtc restart: ${JSON.stringify(restart)}`);

    // Run out the clock, then let the last segment close.
    const endAt = bootAt + MINUTES * 60_000;
    while (Date.now() < endAt) await sleep(Math.min(30_000, endAt - Date.now()));
    clearInterval(sampler);
    sampler = null;
    await sample();

    const clockEnd: Record<string, number | null> = {};
    for (const c of cameras) clockEnd[c.id] = await onvifClockOffsetMs(c);

    const all = rows();
    const perCamera: Record<string, unknown> = {};
    for (const c of cameras) {
      const segs = all.filter((r) => r.cameraId === c.id);
      const main = segs.filter((r) => r.streamKind === "main");
      const runs = new Map<string, Segment[]>();
      for (const r of segs) runs.set(r.runId, [...(runs.get(r.runId) ?? []), r]);
      // Interior segments: not the first or last of an ffmpeg run (those are cut short).
      const interior = [...runs.values()].flatMap((rs) => rs.slice(1, -1));
      const span = segs.length ? (segs.at(-1)?.endMs ?? 0) - (segs[0]?.startMs ?? 0) : 0;
      const covered = union(segs);
      const bytes = segs.reduce((a, r) => a + r.bytes, 0);
      const durS = segs.reduce((a, r) => a + r.durationMs, 0) / 1000;
      const mid = segs[Math.floor(segs.length / 2)];
      const probe = mid ? await ffprobe(join(recordingsDir, mid.path)) : null;
      const gaps = segs.filter((r) => r.hasGap).map((r) => r.gapBeforeMs);
      perCamera[c.id] = {
        segments: segs.length,
        mainSegments: main.length,
        runs: runs.size,
        spanMin: Number((span / 60_000).toFixed(2)),
        gapPercent: span ? Number((100 * (1 - covered / span)).toFixed(3)) : null,
        gapsMs: gaps,
        durationMsAll: stats(segs.map((r) => r.durationMs)),
        durationMsInterior: stats(interior.map((r) => r.durationMs)),
        video: [...new Set(segs.map((r) => `${r.videoCodec} ${r.width}x${r.height}`))],
        fps: stats(segs.map((r) => r.fps ?? 0)),
        audio: [...new Set(segs.map((r) => r.audioCodec ?? "none"))],
        probeOfMiddleSegment: probe?.streams.map((st) =>
          st.codec_type === "audio"
            ? `${st.codec_name} ${st.sample_rate} Hz`
            : `${st.codec_name} ${st.width}x${st.height} ${st.avg_frame_rate}`,
        ),
        mbitPerS: durS ? Number(((bytes * 8) / durS / 1e6).toFixed(3)) : null,
        gbPerDay: durS ? Number((((bytes / durS) * 86_400) / 1e9).toFixed(2)) : null,
        rtspSessions: sessionSamples[c.id],
        onvifClockOffsetS: {
          start:
            clockStart[c.id] == null
              ? null
              : Number(((clockStart[c.id] as number) / 1000).toFixed(1)),
          end:
            clockEnd[c.id] == null ? null : Number(((clockEnd[c.id] as number) / 1000).toFixed(1)),
          driftMsOverRun:
            clockStart[c.id] == null || clockEnd[c.id] == null
              ? null
              : Math.round((clockEnd[c.id] as number) - (clockStart[c.id] as number)),
        },
      };
    }
    result["perCamera"] = perCamera;
    result["restart"] = restart;
    result["processes"] = services.recorder
      .processes()
      .map((p) => ({ name: p.name, state: p.state, restarts24h: p.restarts24h }));
    result["go2rtcVersion"] = services.go2rtc.version();
    const log = readFileSync(paths.logFile, "utf8");
    result["logLeaksSecrets"] = secretsToCheck.some((v) => v.length >= 4 && log.includes(v));
    const warnLines = log.split("\n").filter((l) => /"level":(40|50|60)/.test(l));
    result["logWarnOrError"] = warnLines.length;
    // Distinct warning messages, scrubbed of anything address- or credential-like.
    const scrub = (text: string) => {
      let out = text.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>");
      for (const v of secretsToCheck) if (v.length >= 4) out = out.split(v).join("<secret>");
      return out;
    };
    const counts = new Map<string, number>();
    for (const line of warnLines) {
      try {
        const j = JSON.parse(line) as { msg?: string; area?: string; camera?: string };
        const key = scrub(`${j.area ?? ""} ${j.camera ?? ""} ${j.msg ?? ""}`.trim()).slice(0, 160);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      } catch {
        // not JSON
      }
    }
    result["logWarnings"] = Object.fromEntries(counts);
    result["retentionLastRun"] = services.retention.lastRun();
    result["talkback"] = "not tested (no cloud password hash configured)";
  } finally {
    if (sampler) clearInterval(sampler);
    if (ptzRestore) await ptzRestore().catch(() => {});
    if (stack) await stack.stop().catch((err: unknown) => console.error("shutdown failed", err));
    if (process.env["REAL_KEEP"] === "1") console.log(`kept ${tmp.dir}`);
    else tmp.cleanup();
  }
  const text = JSON.stringify(result, null, 2);
  // Belt and braces: never print a host, username or password.
  for (const v of secretsToCheck) if (v.length >= 4 && text.includes(v)) throw new Error("leak");
  console.log(text);
  if (OUT) writeFileSync(OUT, text);
}

await main();

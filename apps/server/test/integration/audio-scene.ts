// Shared by audio.int.test.ts (bark scene, tone tagger) and audio-yamnet.int.test.ts (real
// YAMNet): the two fake cameras with the BARK_SCENE audio, the server config and the probes. Each
// suite file has its own ports, so the two can run side by side.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { audioCoverage, barkEpisodes, tracks } from "@doggodash/db";
import {
  BARK_SCENE,
  dogWalkPhase,
  ensureDogPhoto,
  type FakeCamera,
  type FakePorts,
} from "@doggodash/fake-camera";
import type { AudioCameraHealth } from "@doggodash/shared";
import { and, asc, eq, gte } from "drizzle-orm";
import type { AreaOptions, Services } from "../../src/services.js";
import { executable, FFMPEG, FFPROBE, GO2RTC, REPO_ROOT, RUN_INT, type Stack } from "./helpers.js";

export const run = promisify(execFile);

export const RTSP_USER = "devuser";
export const RTSP_PASS = "devpass-audio";
export const SEGMENT_SECONDS = 10;
export const CAMERAS = ["fake-1", "fake-2"] as const;
/** fake-1 shows the dog; fake-2 only hears the same bursts. */
export const DOG_CAMERA = "fake-1";
export const OTHER_CAMERA = "fake-2";
export const MAX_SESSIONS = 2;
export const CYCLE_MS = BARK_SCENE.cycleS * 1000;
/** The audio gate opens after this long recording one stream (production: 30 s). */
export const AUDIO_GATE_HOLD_MS = 3000;
/** As the small-dog suite: degrade after 2 failed main starts over 3 s, probe main every 10 s. */
export const RECORDER_TIMINGS: NonNullable<AreaOptions["recorder"]> = {
  failedStartsToDegrade: 2,
  degradeAfterMs: 3000,
  mainProbeIntervalMs: 10_000,
  tickMs: 2000,
  backoff: { initialMs: 500, maxMs: 2000, resetAfterMs: 30_000 },
};

export const DAEMON_BIN =
  process.env["DD_DAEMON_BIN"] ??
  [
    join(REPO_ROOT, "target", "release", "dd-daemon"),
    join(REPO_ROOT, "target", "debug", "dd-daemon"),
  ].find(executable) ??
  join(REPO_ROOT, "target", "release", "dd-daemon");
export const MODEL = process.env["DD_MODEL_PATH"] ?? join(REPO_ROOT, "models", "rfdetr-n.onnx");
export const YAMNET = process.env["DD_YAMNET_MODEL"] ?? join(REPO_ROOT, "models", "yamnet.onnx");

export const sha256Of = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

/** Why the suites cannot run here (empty: they can). Only fetches the photo with RUN_INT. */
export async function preconditions(): Promise<{ missing: string[]; photo: string | null }> {
  const missing: string[] = [];
  if (!executable(GO2RTC)) missing.push(`go2rtc (${GO2RTC})`);
  if (!(existsSync(FFMPEG) || FFMPEG === "ffmpeg")) missing.push("ffmpeg");
  if (!executable(DAEMON_BIN))
    missing.push(`dd-daemon (cargo build --release -p dd-daemon, or DD_DAEMON_BIN)`);
  if (!existsSync(MODEL)) missing.push(`RF-DETR model (${MODEL}; models/MODELS.md)`);
  if (missing.length > 0) return { missing, photo: null };
  const photo = await ensureDogPhoto();
  if (!photo.path) return { missing: [`dog photo: ${photo.skip}`], photo: null };
  return { missing, photo: photo.path };
}

export const pre = RUN_INT ? await preconditions() : { missing: ["RUN_INT"], photo: null };
if (pre.missing.length > 0 && RUN_INT) {
  console.warn(`audio integration test skipped, missing: ${pre.missing.join("; ")}`);
}
export const yamnetMissing =
  pre.missing.length > 0
    ? pre.missing
    : existsSync(YAMNET)
      ? []
      : [`YAMNet model (${YAMNET}; tools/export-yamnet, models/MODELS.md)`];
if (pre.missing.length === 0 && yamnetMissing.length > 0) {
  console.warn(`audio integration test: YAMNet suite skipped, missing: ${yamnetMissing[0]}`);
}
if (pre.missing.length === 0) {
  console.log(
    `audio integration test: dd-daemon ${DAEMON_BIN} sha256 ${sha256Of(DAEMON_BIN).slice(0, 16)}`,
  );
}

export type Episode = typeof barkEpisodes.$inferSelect;

/** server.yaml of a suite; `analytics` lines are appended to the analytics section. */
export function serverYaml(o: {
  dir: string;
  go2rtc: { api: number; rtsp: number; webrtc: number };
  analyticsPort: number;
  analytics: string[];
  /** Vision frame rates (default 5 idle, 10 while a dog is tracked). */
  fps?: { idle: number; active: number };
}): string {
  const dataDir = join(o.dir, "data");
  const recordingsDir = join(o.dir, "recordings");
  mkdirSync(recordingsDir, { recursive: true });
  const extra = o.analytics.map((line) => `  ${line}\n`).join("");
  return `version: 1
data_dir: ${dataDir}
recordings:
  dir: ${recordingsDir}
  segment_seconds: ${SEGMENT_SECONDS}
  retention_days: 14
  min_free_gib: 0
  min_free_percent: 0
http: { host: 127.0.0.1, port: 18984, allowed_clients: [loopback] }
go2rtc:
  binary: ${GO2RTC}
  api_port: ${o.go2rtc.api}
  rtsp_port: ${o.go2rtc.rtsp}
  webrtc_listen: "127.0.0.1:${o.go2rtc.webrtc}"
ffmpeg: { ffmpeg: ${FFMPEG}, ffprobe: ${FFPROBE} }
analytics:
  enabled: true
  binary: ${DAEMON_BIN}
  port: ${o.analyticsPort}
  model: ${MODEL}
  model_sha256: "${sha256Of(MODEL)}"
  # CPU only: a cold CoreML compile would only slow the test down.
  execution_provider: cpu
  idle_fps: ${o.fps?.idle ?? 5}
  active_fps: ${o.fps?.active ?? 10}
${extra}log_level: info
`;
}

export function camerasYaml(ports: FakePorts): string {
  const cams = CAMERAS.map(
    (id, i) => `  - id: ${id}
    name: Fake ${i + 1}
    host: 127.0.0.1
    rtsp: { port: ${ports.rtsp}, username: ${RTSP_USER}, password: ${RTSP_PASS}, main_path: ${id}-main, sub_path: ${id}-sub }
    onvif: { port: ${ports.onvifBase + i} }
`,
  ).join("");
  return `version: 1\ncameras:\n${cams}`;
}

/** The parts of a running suite the checks below read. */
export function probes(get: () => { stack: Stack | null; fake: FakeCamera }) {
  const services = (): Services => {
    const { stack } = get();
    if (!stack) throw new Error("stack is not running");
    return stack.server.services;
  };
  const status = (camera: string) =>
    services()
      .analytics.analyticsStatus()
      .cameras.find((c) => c.cameraId === camera);
  return {
    services,
    audio: (camera: string): AudioCameraHealth | null => status(camera)?.audio ?? null,
    cameraState: (camera: string) => status(camera)?.state ?? null,
    episodes: (camera: string, fromMs = 0): Episode[] =>
      services()
        .db.db.select()
        .from(barkEpisodes)
        .where(and(eq(barkEpisodes.cameraId, camera), gte(barkEpisodes.startMs, fromMs)))
        .orderBy(asc(barkEpisodes.startMs))
        .all(),
    coverage: (camera: string) =>
      services()
        .db.db.select()
        .from(audioCoverage)
        .where(eq(audioCoverage.cameraId, camera))
        .orderBy(asc(audioCoverage.startMs))
        .all(),
    dogTracks: () =>
      services()
        .db.db.select()
        .from(tracks)
        .where(and(eq(tracks.cameraId, DOG_CAMERA), eq(tracks.class, "dog")))
        .all(),
    fakeSessions: async (camera: string) =>
      (await get().fake.status()).cameras.find((c) => c.id === camera)?.sessions ?? 0,
    /** Consumers of a camera's streams on the server's go2rtc (recorder, daemon readers). */
    go2rtcConsumers: async (camera: string): Promise<{ main: number; sub: number }> => {
      const s = services();
      const res = await fetch(s.go2rtc.apiUrl("/api/streams"), {
        headers: s.go2rtc.apiHeaders(),
        signal: AbortSignal.timeout(2000),
      });
      const body = (await res.json()) as Record<string, { consumers?: unknown[] | null }>;
      return {
        main: body[`${camera}_main`]?.consumers?.length ?? 0,
        sub: body[`${camera}_sub`]?.consumers?.length ?? 0,
      };
    },
  };
}

/** Polls every camera's open RTSP sessions every 100 ms; keeps the maximum per camera. */
export function sessionMonitor(fakeSessions: (camera: string) => Promise<number>) {
  const max = new Map<string, number>();
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void Promise.all(
      CAMERAS.map(async (c) => {
        max.set(c, Math.max(max.get(c) ?? 0, await fakeSessions(c)));
      }),
    )
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, 100);
  return { max: () => Math.max(0, ...max.values()), stop: () => clearInterval(timer) };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
/** Start (Unix ms) of the first scene cycle that begins after now. */
export const nextCycleMs = () => dogWalkPhase(Date.now()).cycleStartMs + CYCLE_MS;
export const bout = (name: "A" | "B") => {
  const b = BARK_SCENE.bouts.find((x) => x.name === name);
  if (!b) throw new Error(`no bout ${name}`);
  return {
    startMs: b.startS * 1000,
    endMs: (b.startS + (b.count - 1) * b.gapS + BARK_SCENE.burstS) * 1000,
    count: b.count,
  };
};

/** Cumulative CPU seconds of a process (ps TIME: [[dd-]hh:]mm:ss.ss), 0 when it is gone. */
export async function cpuSeconds(pid: number): Promise<number> {
  const out = await run("ps", ["-o", "time=", "-p", String(pid)]).then(
    (r) => r.stdout.trim(),
    () => "",
  );
  if (!out) return 0;
  const [days, rest] = out.includes("-") ? out.split("-") : ["0", out];
  const parts = (rest ?? "").split(":").map(Number);
  let s = 0;
  for (const part of parts) s = s * 60 + part;
  return Number(days) * 86400 + s;
}

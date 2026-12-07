// Shared by analytics.int.test.ts (dog-walk) and analytics-small.int.test.ts (dog-walk-small):
// the server config, the probes and the session monitor of the REAL dd-daemon against the fake
// camera's dog-walk scenes. Each suite file has its own ports, so the two can run side by side.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { tracks } from "@doggodash/db";
import { ensureDogPhoto, type FakeCamera, type FakePorts } from "@doggodash/fake-camera";
import type { AnalyticsMainHealth } from "@doggodash/shared";
import { and, asc, eq } from "drizzle-orm";
import type { AreaOptions, Services } from "../../src/services.js";
import { executable, FFMPEG, FFPROBE, GO2RTC, REPO_ROOT, RUN_INT, type Stack } from "./helpers.js";

export const run = promisify(execFile);

export const RTSP_USER = "devuser";
export const RTSP_PASS = "devpass-analytics";
export const SEGMENT_SECONDS = 10;
export const CAMERA = "fake-1";
export const MAX_SESSIONS = 2;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** The small-dog suite opens the main stream gate after this long on main (production: 30 s). */
export const GATE_HOLD_MS = 5000;
/**
 * The small-dog suite's recorder degrades after 2 failed main starts spanning 3 s and probes main
 * every 10 s while degraded (production: 5 over 60 s, every 10 min).
 */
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

/** Why these suites cannot run here (empty: they can). Only fetches the photo with RUN_INT. */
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
  console.warn(`analytics integration test skipped, missing: ${pre.missing.join("; ")}`);
}
if (pre.missing.length === 0) {
  const sha = createHash("sha256").update(readFileSync(DAEMON_BIN)).digest("hex");
  console.log(`analytics integration test: dd-daemon ${DAEMON_BIN} sha256 ${sha.slice(0, 16)}`);
}

export type Track = typeof tracks.$inferSelect;

/** server.yaml of a suite; `analytics` lines are appended to the analytics section. */
export function serverYaml(o: {
  dir: string;
  go2rtc: { api: number; rtsp: number; webrtc: number };
  analyticsPort: number;
  analytics?: string[];
}): string {
  const dataDir = join(o.dir, "data");
  const recordingsDir = join(o.dir, "recordings");
  mkdirSync(recordingsDir, { recursive: true });
  const modelSha = createHash("sha256").update(readFileSync(MODEL)).digest("hex");
  const extra = (o.analytics ?? []).map((line) => `  ${line}\n`).join("");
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
  model_sha256: "${modelSha}"
  # CPU only: a cold CoreML compile (~30 s per temp cache dir) would only slow the test down.
  execution_provider: cpu
  idle_fps: 5
  active_fps: 10
${extra}log_level: info
`;
}

export function camerasYaml(ports: FakePorts): string {
  return `version: 1
cameras:
  - id: ${CAMERA}
    name: Fake 1
    host: 127.0.0.1
    rtsp: { port: ${ports.rtsp}, username: ${RTSP_USER}, password: ${RTSP_PASS}, main_path: fake-1-main, sub_path: fake-1-sub }
    onvif: { port: ${ports.onvifBase} }
`;
}

/** The parts of a running suite the checks below read. */
export function probes(get: () => { stack: Stack | null; fake: FakeCamera }) {
  const services = (): Services => {
    const { stack } = get();
    if (!stack) throw new Error("stack is not running");
    return stack.server.services;
  };
  const camera = () =>
    services()
      .analytics.analyticsStatus()
      .cameras.find((c) => c.cameraId === CAMERA);
  return {
    services,
    dogTracks: (): Track[] =>
      services()
        .db.db.select()
        .from(tracks)
        .where(and(eq(tracks.cameraId, CAMERA), eq(tracks.class, "dog")))
        .orderBy(asc(tracks.startMs))
        .all(),
    cameraState: () => camera()?.state ?? null,
    /** The daemon's last report of the camera's main-stream pass (null before one arrived). */
    mainHealth: (): AnalyticsMainHealth | null => camera()?.health?.main ?? null,
    fakeSessions: async () =>
      (await get().fake.status()).cameras.find((c) => c.id === CAMERA)?.sessions ?? 0,
    /** Consumers of the camera's streams on the server's go2rtc (recorder, daemon readers). */
    go2rtcConsumers: async (): Promise<{ main: number; sub: number }> => {
      const s = services();
      const res = await fetch(s.go2rtc.apiUrl("/api/streams"), {
        headers: s.go2rtc.apiHeaders(),
        signal: AbortSignal.timeout(2000),
      });
      const body = (await res.json()) as Record<string, { consumers?: unknown[] | null }>;
      return {
        main: body[`${CAMERA}_main`]?.consumers?.length ?? 0,
        sub: body[`${CAMERA}_sub`]?.consumers?.length ?? 0,
      };
    },
  };
}

/** Polls the fake camera's open RTSP sessions of fake-1 every 100 ms; keeps the maximum. */
export function sessionMonitor(fakeSessions: () => Promise<number>) {
  let max = 0;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void fakeSessions()
      .then((n) => {
        max = Math.max(max, n);
      })
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, 100);
  return { max: () => max, stop: () => clearInterval(timer) };
}

export const sleepUntil = (unixMs: number) =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, unixMs - Date.now())));

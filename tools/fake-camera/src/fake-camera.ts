// Starts the synthetic cameras: a second go2rtc (the pinned binary) serving the test streams,
// the RTSP proxy in front of it, one fake ONVIF server per camera and the control API.
// Used by `pnpm fake-camera` (cli.ts) and programmatically by integration tests.

import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { AudioScene } from "./audio-scenes.js";
import {
  cameraOfStream,
  DEFAULT_PORTS,
  type DogWalkOptions,
  type FakeCameraSpec,
  type FakePorts,
  fakeCameras,
  streamKindOf,
  streamName,
  type TwoDogsOptions,
} from "./cameras.js";
import { startControlServer } from "./control.js";
import { type Fault, FaultController } from "./faults.js";
import { buildGo2rtcConfig } from "./go2rtc-config.js";
import { type OnvifServer, startOnvifServer } from "./onvif-server.js";
import { type PanTilt, PtzSimulator } from "./ptz-sim.js";
import { RtspProxy } from "./rtsp-proxy.js";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface FakeCameraOptions {
  /** 1280x720 main streams instead of 2880x1620. */
  light?: boolean;
  ports?: Partial<FakePorts>;
  /** Default: $FAKE_CAMERA_GO2RTC or <repo>/.dev-data/bin/go2rtc. */
  go2rtcBin?: string;
  /** Default: $FAKE_CAMERA_FFMPEG, /opt/homebrew/bin/ffmpeg if present, else ffmpeg on PATH. */
  ffmpegBin?: string;
  /** Where go2rtc.yaml and the filter graphs go. Default: <repo>/.dev-data/fake-camera. */
  runDir?: string;
  /** RTSP credentials the proxy demands (default dev/dev); null accepts anyone. */
  credentials?: { username: string; password: string } | null;
  /** Concurrent RTSP sessions per camera, 0 = unlimited (default). The C530WS allows about 2. */
  maxSessionsPerCamera?: number;
  /** Seconds the fake ONVIF clock is off (default 6 days, like the measured cameras). */
  clockSkewS?: number;
  go2rtcLogLevel?: "trace" | "debug" | "info" | "warn" | "error";
  /**
   * A dog-walk scene (scenes.ts: "dog-walk" by default, or "dog-walk-small") with this photo
   * (fixtures.ts), on fake-1 unless `cameras`; `heightFraction` resizes the dog.
   */
  dogWalk?: DogWalkOptions;
  /**
   * The two-dogs scene (two-dogs.ts) with this photo, on fake-1 unless `cameras`; `irAfterS`
   * turns the picture greyscale that many seconds after start. Wins over `dogWalk`.
   */
  twoDogs?: TwoDogsOptions;
  /** Audio scene of every camera: "tone" (default) or "barks" (audio-scenes.ts). */
  audio?: AudioScene;
  log?: (line: string) => void;
}

export interface FakeCameraStatus {
  ports: FakePorts;
  cameras: Array<{
    id: string;
    name: string;
    rtsp: { main: string; sub: string };
    onvif: string;
    /** Open RTSP connections through the proxy. */
    sessions: number;
    /** go2rtc consumers per stream (what /api/streams reports). */
    consumers: Record<string, number>;
    faults: Fault[];
    ptz: { position: PanTilt; moving: boolean };
  }>;
}

export interface FakeCamera {
  ports: FakePorts;
  cameras: FakeCameraSpec[];
  faults: FaultController;
  ptz: Record<string, PtzSimulator>;
  /** rtsp://user:pass@127.0.0.1:<rtsp>/<stream> */
  rtspUrl(stream: string): string;
  status(): Promise<FakeCameraStatus>;
  /** Resolves with go2rtc's exit code when it exits (after stop() or by itself). */
  exited: Promise<number | null>;
  stop(): Promise<void>;
}

function defaultFfmpeg(): string {
  const env = process.env["FAKE_CAMERA_FFMPEG"];
  if (env) return env;
  return existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg";
}

async function assertPortFree(port: number, what: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", () =>
      reject(new Error(`port ${port} (${what}) is in use; is another fake camera running?`)),
    );
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}

async function waitForApi(port: number, child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`go2rtc exited with code ${child.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`go2rtc API did not answer on 127.0.0.1:${port} within ${timeoutMs} ms`);
}

async function consumerCount(apiPort: number, stream: string): Promise<number> {
  try {
    const res = await fetch(
      `http://127.0.0.1:${apiPort}/api/streams?src=${encodeURIComponent(stream)}`,
      { signal: AbortSignal.timeout(1000) },
    );
    if (!res.ok) return 0;
    const body = (await res.json()) as { consumers?: unknown[] | null };
    return Array.isArray(body.consumers) ? body.consumers.length : 0;
  } catch {
    return 0;
  }
}

export async function startFakeCamera(options: FakeCameraOptions = {}): Promise<FakeCamera> {
  const log = options.log ?? ((line: string) => console.log(line));
  const ports: FakePorts = { ...DEFAULT_PORTS, ...options.ports };
  const cameras = fakeCameras({
    light: options.light ?? false,
    ports,
    ...(options.dogWalk ? { dogWalk: options.dogWalk } : {}),
    ...(options.twoDogs ? { twoDogs: options.twoDogs } : {}),
    ...(options.audio ? { audio: options.audio } : {}),
  });
  const go2rtcBin =
    options.go2rtcBin ??
    process.env["FAKE_CAMERA_GO2RTC"] ??
    join(REPO_ROOT, ".dev-data", "bin", "go2rtc");
  const ffmpegBin = options.ffmpegBin ?? defaultFfmpeg();
  const runDir = options.runDir ?? join(REPO_ROOT, ".dev-data", "fake-camera");
  const credentials =
    options.credentials === undefined ? { username: "dev", password: "dev" } : options.credentials;

  try {
    accessSync(go2rtcBin, constants.X_OK);
  } catch {
    throw new Error(
      `go2rtc not found at ${go2rtcBin}; install it with ` +
        "`deploy/install-go2rtc.sh --dest .dev-data/bin/go2rtc` or set FAKE_CAMERA_GO2RTC",
    );
  }
  const portList: Array<[number, string]> = [
    [ports.rtsp, "fake RTSP"],
    [ports.go2rtcRtsp, "fake go2rtc RTSP"],
    [ports.go2rtcApi, "fake go2rtc API"],
    [ports.control, "fake camera control"],
    ...cameras.map((c): [number, string] => [c.onvifPort, `${c.id} ONVIF`]),
  ];
  for (const [port, what] of portList) await assertPortFree(port, what);

  mkdirSync(runDir, { recursive: true });
  const config = buildGo2rtcConfig({
    cameras,
    ports,
    runDir,
    ffmpeg: ffmpegBin,
    logLevel: options.go2rtcLogLevel ?? "info",
  });
  for (const [path, content] of Object.entries(config.files)) writeFileSync(path, content);
  const configPath = join(runDir, "go2rtc.yaml");
  writeFileSync(configPath, config.yaml);

  // Own process group, so stop() also ends the ffmpeg sources go2rtc started.
  const child = spawn(go2rtcBin, ["-config", configPath], {
    cwd: runDir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  for (const stream of [child.stdout, child.stderr]) {
    if (stream) createInterface({ input: stream }).on("line", (l) => log(`[go2rtc] ${l}`));
  }
  const killGroup = (signal: NodeJS.Signals) => {
    if (child.pid === undefined || child.exitCode !== null) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };

  const ptz: Record<string, PtzSimulator> = {};
  for (const c of cameras) ptz[c.id] = new PtzSimulator();
  const onvifServers: OnvifServer[] = [];
  let proxy: RtspProxy | undefined;
  let control: { close(): Promise<void> } | undefined;

  const faults = new FaultController({
    cameras: cameras.map((c) => c.id),
    onChange: (camera, kind, active, stream) => {
      const what = stream === undefined ? camera : `${camera} ${stream}`;
      log(`[fault] ${what} ${kind} ${active ? "started" : "ended"}`);
      if (kind === "drop" && active) {
        const name = stream === undefined ? undefined : streamName(cameras, camera, stream);
        const n = proxy?.dropCamera(camera, name) ?? 0;
        log(`[fault] ${what}: cut ${n} RTSP session(s)`);
      }
    },
  });

  const stop = async () => {
    faults.clear();
    await control?.close();
    await Promise.all(onvifServers.map((s) => s.close()));
    await proxy?.stop();
    killGroup("SIGTERM");
    const timer = setTimeout(() => killGroup("SIGKILL"), 3000);
    await exited;
    clearTimeout(timer);
  };

  try {
    await waitForApi(ports.go2rtcApi, child, 10_000);
    proxy = new RtspProxy({
      port: ports.rtsp,
      upstreamPort: ports.go2rtcRtsp,
      cameraOf: (stream) => cameraOfStream(cameras, stream),
      admission: (camera, stream) => {
        const kind = streamKindOf(cameras, stream);
        return faults.isActive(camera, "drop", kind)
          ? "drop"
          : faults.isActive(camera, "refuse", kind)
            ? "refuse"
            : "allow";
      },
      isFrozen: (camera, stream) =>
        faults.isActive(camera, "freeze", streamKindOf(cameras, stream)),
      credentials,
      maxSessionsPerCamera: options.maxSessionsPerCamera ?? 0,
      log,
    });
    await proxy.start();
    for (const camera of cameras) {
      const sim = ptz[camera.id] ?? new PtzSimulator();
      onvifServers.push(
        await startOnvifServer({
          camera,
          rtspPort: ports.rtsp,
          ptz: sim,
          isOffline: () => faults.isActive(camera.id, "drop"),
          ...(options.clockSkewS === undefined ? {} : { clockSkewS: options.clockSkewS }),
          log,
        }),
      );
    }
  } catch (err) {
    await stop();
    throw err;
  }

  const userinfo = credentials
    ? `${encodeURIComponent(credentials.username)}:${encodeURIComponent(credentials.password)}@`
    : "";
  const rtspUrl = (stream: string) => `rtsp://${userinfo}127.0.0.1:${ports.rtsp}/${stream}`;

  const status = async (): Promise<FakeCameraStatus> => {
    const sessions = proxy?.sessionCounts() ?? {};
    return {
      ports,
      cameras: await Promise.all(
        cameras.map(async (c) => {
          const [main, sub] = await Promise.all(
            [c.main.name, c.sub.name].map((s) => consumerCount(ports.go2rtcApi, s)),
          );
          const sim = ptz[c.id];
          return {
            id: c.id,
            name: c.name,
            rtsp: { main: rtspUrl(c.main.name), sub: rtspUrl(c.sub.name) },
            onvif: `http://127.0.0.1:${c.onvifPort}/onvif/device_service`,
            sessions: sessions[c.id] ?? 0,
            consumers: { [c.main.name]: main ?? 0, [c.sub.name]: sub ?? 0 },
            faults: faults.active(c.id),
            ptz: { position: sim?.position() ?? { x: 0, y: 0 }, moving: sim?.isMoving() ?? false },
          };
        }),
      ),
    };
  };

  try {
    control = await startControlServer({
      port: ports.control,
      faults,
      status,
      externalMove: (camera, x, y, seconds) => {
        const sim = ptz[camera];
        if (!sim) return false;
        sim.continuousMove(x, y, seconds * 1000);
        return true;
      },
    });
  } catch (err) {
    await stop();
    throw err;
  }

  return { ports, cameras, faults, ptz, rtspUrl, status, exited, stop };
}

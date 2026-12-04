// go2rtc: the only client of the cameras. Writes the secret-free go2rtc.yaml, runs go2rtc under
// the ProcessSupervisor with the credentials in its env, and tells live/talkback/recorder where
// its loopback listeners are. go2rtc has no HTTP routes of its own (live and talkback proxy to it).
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cameras as camerasTable } from "@doggodash/db";
import type { Camera, ProcessStatus } from "@doggodash/shared";
import type { Component, ComponentStatus, Core } from "../services.js";
import { pidFilePath } from "../supervisor/pidfiles.js";
import { ProcessSupervisor, type SpawnFn } from "../supervisor/supervisor.js";
import {
  basicAuthHeader,
  GO2RTC_VERSION,
  type Go2rtcStreamKind,
  generateGo2rtcConfig,
  parseGo2rtcVersion,
  randomApiAuth,
  streamName,
} from "./config.js";

export {
  API_ALLOW_PATHS,
  basicAuthHeader,
  envPrefix,
  GO2RTC_VERSION,
  type Go2rtcApiAuth,
  type Go2rtcConfigOutput,
  type Go2rtcStreamKind,
  generateGo2rtcConfig,
  parseGo2rtcVersion,
  streamName,
} from "./config.js";

export type Go2rtcDeps = Core;

/** Test seams; production uses the defaults. */
export interface Go2rtcOptions {
  spawn?: SpawnFn;
  fetch?: typeof fetch;
  /** How long start() waits for GET /api (default 15 s). */
  readyTimeoutMs?: number;
  /** Watchdog: probe GET /api this often (default 10 s), restart after `failures` (3) misses. */
  watchdogIntervalMs?: number;
}

/**
 * start(): write <run>/go2rtc.yaml (0600, no secrets), start the supervised go2rtc with the
 * credentials in its env, wait for GET /api (15 s). stop(): stop the child.
 */
export interface Go2rtcService extends Component {
  /** Regenerate go2rtc.yaml from the enabled cameras and restart go2rtc. */
  reload(): Promise<void>;
  /** http://127.0.0.1:<api_port><path> */
  apiUrl(path: string): string;
  /**
   * Headers every API request and /api/ws upgrade must carry: go2rtc answers 401 without them
   * (Basic auth with a random per-start login). Secret: never log them or put them in a URL.
   */
  apiHeaders(): Record<string, string>;
  /** ws://127.0.0.1:<api_port>/api/ws?src=<stream>: only for known (camera, kind) pairs. */
  wsUrl(cameraId: string, kind: Go2rtcStreamKind): string;
  /** rtsp://127.0.0.1:<rtsp_port>/<stream> (no credentials: loopback only). */
  rtspUrl(cameraId: string, kind: "main" | "sub"): string;
  /** `go2rtc -version` once known, else null. */
  version(): string | null;
  /** Supervisor status of the go2rtc child, for /api/system/status. */
  processStatus(): ProcessStatus;
}

/**
 * Cameras listed in cameras.local.yaml that are not disabled in the cameras table (PATCH
 * /api/cameras/:cameraId). A camera without a row yet counts as enabled.
 */
export function enabledCameras(core: Pick<Core, "cameras" | "db">): Camera[] {
  const rows = core.db.db
    .select({
      id: camerasTable.id,
      enabled: camerasTable.enabled,
      archivedMs: camerasTable.archivedMs,
    })
    .from(camerasTable)
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return core.cameras.cameras.filter((cam) => {
    const row = byId.get(cam.id);
    return !row || (row.enabled && row.archivedMs === null);
  });
}

/** The configured camera, if it exists and is enabled. */
export function enabledCamera(
  core: Pick<Core, "cameras" | "db">,
  cameraId: string,
): Camera | undefined {
  return enabledCameras(core).find((cam) => cam.id === cameraId);
}

/** Run `<binary> -version` (5 s timeout); null when it cannot be run or parsed. */
function readVersion(binary: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(binary, ["-version"], { timeout: 5000 }, (err, stdout, stderr) => {
      resolve(err ? null : parseGo2rtcVersion(`${stdout}\n${stderr}`));
    });
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createGo2rtc(deps: Go2rtcDeps, options: Go2rtcOptions = {}): Go2rtcService {
  const { api_port: apiPort, rtsp_port: rtspPort, binary } = deps.config.go2rtc;
  const doFetch = options.fetch ?? fetch;
  const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
  const configFile = join(deps.paths.runDir, "go2rtc.yaml");
  const log = deps.log.child({ area: "go2rtc" });

  const apiUrl = (path: string) => `http://127.0.0.1:${apiPort}${path}`;
  // One login per server start, handed to go2rtc through its env (go2rtc.yaml only names it).
  const apiAuth = randomApiAuth();
  const authorization = basicAuthHeader(apiAuth);
  deps.secrets.add(apiAuth.password, authorization.slice("Basic ".length));
  const apiHeaders = () => ({ authorization });

  let started = false;
  let apiReady = false;
  let detail: string | null = null;
  let version: string | null = null;
  let env: Record<string, string> = {};

  async function probe(): Promise<boolean> {
    try {
      const res = await doFetch(apiUrl("/api"), {
        headers: apiHeaders(),
        signal: AbortSignal.timeout(3000),
      });
      await res.body?.cancel();
      apiReady = res.ok;
    } catch {
      apiReady = false;
    }
    return apiReady;
  }

  const supervisor = new ProcessSupervisor({
    spec: { name: "go2rtc", command: binary, args: ["-config", configFile] },
    log,
    redact: (text) => deps.secrets.redact(text),
    pidFile: pidFilePath(deps.paths.runDir, "go2rtc"),
    watchdog: { intervalMs: options.watchdogIntervalMs ?? 10_000, failures: 3, probe },
    ...(options.spawn ? { spawn: options.spawn } : {}),
  });
  supervisor.on("state", (state) => {
    if (state !== "running") apiReady = false;
  });

  /** Write go2rtc.yaml for the enabled cameras (0600, atomically) and point the spec at it. */
  function writeConfig(): void {
    const generated = generateGo2rtcConfig(enabledCameras(deps), deps.config, apiAuth);
    env = generated.env;
    // URL-encoded credentials differ from the raw ones when they hold special characters.
    deps.secrets.add(...Object.values(env));
    mkdirSync(deps.paths.runDir, { recursive: true, mode: 0o700 });
    const tmp = `${configFile}.${process.pid}.tmp`;
    writeFileSync(tmp, generated.yaml, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, configFile);
    supervisor.updateSpec({ command: binary, args: ["-config", configFile], env });
  }

  /** Poll GET /api until it answers, the child gives up, or the timeout passes. */
  async function waitReady(): Promise<boolean> {
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (supervisor.state === "failed" || supervisor.state === "stopped") return false;
      if (supervisor.state === "running" && (await probe())) return true;
      await sleep(200);
    }
    return false;
  }

  async function checkVersion(): Promise<void> {
    version = await readVersion(binary);
    if (version !== GO2RTC_VERSION) {
      log.warn({ version, expected: GO2RTC_VERSION }, "unexpected go2rtc version");
    }
  }

  async function afterLaunch(): Promise<void> {
    const ready = await waitReady();
    if (ready) {
      detail = null;
      log.info({ port: apiPort }, "go2rtc API ready");
    } else {
      detail =
        supervisor.state === "failed"
          ? (supervisor.lastError ?? "go2rtc could not be started")
          : `go2rtc API did not answer within ${Math.round(readyTimeoutMs / 1000)} s`;
      log.error({ state: supervisor.state }, detail);
    }
  }

  function status(): ComponentStatus {
    const name = "go2rtc";
    const versionNote =
      version !== null && version !== GO2RTC_VERSION
        ? `go2rtc ${version}, expected ${GO2RTC_VERSION}`
        : null;
    switch (supervisor.state) {
      case "failed":
        return { name, state: "error", detail: supervisor.lastError ?? detail };
      case "stopped":
        return { name, state: started ? "error" : "stopped", detail };
      case "stopping":
        return { name, state: "stopped", detail: null };
      case "backoff":
        return { name, state: "degraded", detail: supervisor.lastError ?? "restarting" };
      case "starting":
        return { name, state: "starting", detail: null };
      default:
        if (!apiReady) return { name, state: detail ? "error" : "starting", detail };
        return versionNote
          ? { name, state: "degraded", detail: versionNote }
          : { name, state: "running", detail: null };
    }
  }

  return {
    name: "go2rtc",
    async start() {
      if (started) return;
      started = true;
      try {
        writeConfig();
      } catch (err) {
        detail = "could not write go2rtc.yaml";
        log.error({ err }, detail);
        return;
      }
      const versionCheck = checkVersion();
      supervisor.start();
      await Promise.all([versionCheck, afterLaunch()]);
    },
    async stop() {
      started = false;
      detail = null;
      await supervisor.stop();
    },
    status,
    async reload() {
      try {
        writeConfig();
      } catch (err) {
        log.error({ err }, "could not write go2rtc.yaml");
        throw err;
      }
      if (!started) return;
      await supervisor.restart("config changed");
      await afterLaunch();
    },
    apiUrl,
    apiHeaders,
    wsUrl: (cameraId, kind) =>
      `ws://127.0.0.1:${apiPort}/api/ws?src=${encodeURIComponent(streamName(cameraId, kind))}`,
    rtspUrl: (cameraId, kind) => `rtsp://127.0.0.1:${rtspPort}/${streamName(cameraId, kind)}`,
    version: () => version,
    processStatus: () => supervisor.status(),
  };
}

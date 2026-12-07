// Shared plumbing for the full-stack integration test (test/integration, RUN_INT=1): config files
// in a temp dir, the real bootServer with every real area, and a cookie-carrying API client.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { CSRF_HEADER, CSRF_HEADER_VALUE, SESSION_COOKIE } from "@doggodash/shared";
import { bootServer, type RunningServer } from "../../src/app.js";
import { createLogger, type LoggerHandle } from "../../src/log.js";
import { Secrets } from "../../src/secrets.js";
import type { Areas, Core } from "../../src/services.js";

/**
 * Which integration tests run: RUN_INT=1 the fast set, RUN_INT=full also the measurements
 * (CPU and latency benchmarks) and the repeated scene cycles that only add confidence.
 */
export const INT_MODE: "off" | "fast" | "full" =
  process.env["RUN_INT"] === "full" ? "full" : process.env["RUN_INT"] === "1" ? "fast" : "off";
export const RUN_INT = INT_MODE !== "off";
export const RUN_INT_FULL = INT_MODE === "full";

export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
export const GO2RTC =
  process.env["DOGGODASH_TEST_GO2RTC"] ?? join(REPO_ROOT, ".dev-data", "bin", "go2rtc");
export const FFMPEG = existsSync("/opt/homebrew/bin/ffmpeg")
  ? "/opt/homebrew/bin/ffmpeg"
  : "ffmpeg";
export const FFPROBE = existsSync("/opt/homebrew/bin/ffprobe")
  ? "/opt/homebrew/bin/ffprobe"
  : "ffprobe";

export function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const run = promisify(execFile);

export interface ProbeResult {
  durationS: number;
  streams: Array<{
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    sample_rate?: string;
    avg_frame_rate?: string;
  }>;
}

export async function ffprobe(file: string): Promise<ProbeResult> {
  const { stdout } = await run(FFPROBE, [
    "-v",
    "error",
    "-show_entries",
    "format=duration:stream=codec_type,codec_name,width,height,sample_rate,avg_frame_rate",
    "-of",
    "json",
    file,
  ]);
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: ProbeResult["streams"];
  };
  return { durationS: Number(parsed.format?.duration ?? 0), streams: parsed.streams ?? [] };
}

export async function waitFor<T>(
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs: number,
  what: string,
  intervalMs = 250,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export interface StackPaths {
  dir: string;
  serverYaml: string;
  camerasYaml: string;
  logFile: string;
  recordingsDir: string;
}

/** Writes server + camera configs (cameras 0600, as bootServer demands). */
export function writeConfigs(
  dir: string,
  server: string,
  cameras: string,
): Omit<StackPaths, "recordingsDir"> {
  const serverYaml = join(dir, "server.yaml");
  const camerasYaml = join(dir, "cameras.yaml");
  writeFileSync(serverYaml, server, { mode: 0o600 });
  writeFileSync(camerasYaml, cameras, { mode: 0o600 });
  return { dir, serverYaml, camerasYaml, logFile: join(dir, "server.log") };
}

export interface Stack {
  server: RunningServer;
  logger: LoggerHandle;
  origin: string;
  stop(): Promise<void>;
}

export async function startStack(
  paths: Omit<StackPaths, "recordingsDir">,
  createAreas?: (core: Core) => Areas,
): Promise<Stack> {
  const secrets = new Secrets();
  const logger = createLogger({ secrets, file: paths.logFile });
  const server = await bootServer({
    logger,
    secrets,
    serverConfigPath: paths.serverYaml,
    cameraConfigPath: paths.camerasYaml,
    env: {},
    port: 0,
    http: { webRoot: null },
    ...(createAreas ? { createAreas } : {}),
  });
  if (!server.address) throw new Error("server is not listening");
  const origin = server.address.replace("localhost", "127.0.0.1");
  return {
    server,
    logger,
    origin,
    async stop() {
      await server.shutdown("test");
      logger.close();
    },
  };
}

export interface ApiResponse<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
  raw: Buffer;
}

/** An API client that keeps the session cookie and sends the CSRF header and Origin. */
export class ApiClient {
  cookie: string | null = null;
  origin: string;
  constructor(origin: string) {
    this.origin = origin;
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { origin: this.origin };
    if (method !== "GET") headers[CSRF_HEADER] = CSRF_HEADER_VALUE;
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.cookie) headers["cookie"] = this.cookie;
    const res = await fetch(`${this.origin}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const raw = Buffer.from(await res.arrayBuffer());
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    if (setCookie) this.cookie = setCookie.split(";", 1)[0] ?? null;
    let parsed: unknown = null;
    if ((res.headers.get("content-type") ?? "").includes("json") && raw.length > 0) {
      parsed = JSON.parse(raw.toString("utf8"));
    }
    return { status: res.status, body: parsed as T, headers: res.headers, raw };
  }

  get<T = unknown>(path: string) {
    return this.request<T>("GET", path);
  }
  post<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("POST", path, body ?? {});
  }
  patch<T = unknown>(path: string, body: unknown) {
    return this.request<T>("PATCH", path, body);
  }
}

export function readSetupToken(runDir: string): string {
  return readFileSync(join(runDir, "setup-token"), "utf8").trim();
}

/**
 * A minimal browser-like WebRTC offer (recvonly H.264 video + Opus/PCMA audio, BUNDLE, rtcp-mux).
 * The fingerprint is random: go2rtc only needs it to answer; no DTLS handshake happens here.
 */
export function webrtcOffer(): string {
  const hex = Array.from({ length: 32 }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase(),
  ).join(":");
  const ice = [
    "a=ice-ufrag:ddtest",
    "a=ice-pwd:doggodashintegrationtestpwd0",
    "a=ice-options:trickle",
  ];
  const common = [
    "c=IN IP4 0.0.0.0",
    "a=rtcp:9 IN IP4 0.0.0.0",
    ...ice,
    `a=fingerprint:sha-256 ${hex}`,
    "a=setup:actpass",
    "a=rtcp-mux",
  ];
  return [
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0 1",
    "a=msid-semantic: WMS",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    ...common,
    "a=mid:0",
    "a=recvonly",
    "a=rtpmap:96 H264/90000",
    "a=rtcp-fb:96 nack",
    "a=rtcp-fb:96 nack pli",
    "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 8",
    ...common,
    "a=mid:1",
    "a=recvonly",
    "a=rtpmap:111 opus/48000/2",
    "a=rtpmap:8 PCMA/8000",
    "",
  ].join("\r\n");
}

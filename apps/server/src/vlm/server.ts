// The supervised llama-server (docs/phase6-design.md s4.2): bound to 127.0.0.1 on a free port,
// a fresh API key per start (in the child's environment, never on its command line), offline
// (--offline, checked against b13040's --help: it forces the cache and blocks network access;
// never -hf / --mmproj-url), no web UI and no slots endpoint, one slot. The
// child gets the supervisor's minimal environment, so no LLAMA_ARG_* of the server's own
// environment (a hub repo, --connect) can reach it. Started on demand by the job queue, stopped
// by it when idle; MAX_FAILED_STARTS starts in a row that never got ready make it "failed".
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import type { ServerConfig } from "@doggodash/shared";
import type { Logger } from "../log.js";
import { pidFilePath } from "../supervisor/pidfiles.js";
import { type BackoffOptions, ProcessSupervisor, type SpawnFn } from "../supervisor/supervisor.js";
import { type FetchLike, LlamaClient } from "./client.js";

export type VlmConfig = ServerConfig["vlm"];

/** Loading a 2B model with its projector takes seconds; this bounds a hung load. */
export const STARTUP_TIMEOUT_MS = 180_000;
export const MAX_FAILED_STARTS = 3;
export const HEALTH_POLL_MS = 500;
const RSS_CACHE_MS = 30_000;
export const VLM_PROCESS_NAME = "llama-server";

export type ServerPhase = "stopped" | "starting" | "ready" | "backoff" | "failed";

export class VlmNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VlmNotReadyError";
  }
}

/** llama-server arguments: loopback only, offline, one slot, no web UI. */
export function llamaServerArgs(cfg: VlmConfig, port: number): string[] {
  return [
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--model",
    cfg.model,
    "--mmproj",
    cfg.mmproj,
    "--ctx-size",
    String(cfg.ctx_size),
    "--parallel",
    "1",
    "--threads",
    String(cfg.threads),
    "--n-gpu-layers",
    String(cfg.gpu_layers),
    "--offline",
    "--no-webui",
    "--no-slots",
  ];
}

/** The child's environment on top of the supervisor's minimal one. */
export function llamaServerEnv(key: string): Record<string, string> {
  // Not LLAMA_ARG_OFFLINE as well: b13040 warns when both are given (--offline wins anyway).
  return { LLAMA_API_KEY: key };
}

/** A port that was free on 127.0.0.1 a moment ago. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

function psRss(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 2000 }, (err, stdout) => {
      const kib = Number(String(stdout).trim());
      resolve(err || !Number.isFinite(kib) || kib <= 0 ? null : kib * 1024);
    });
  });
}

export interface LlamaServerOptions {
  cfg: VlmConfig;
  runDir: string;
  log: Logger;
  redact: (text: string) => string;
  spawn?: SpawnFn;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  freePort?: () => Promise<number>;
  newKey?: () => string;
  rssOf?: (pid: number) => Promise<number | null>;
  startupTimeoutMs?: number;
  healthPollMs?: number;
  backoff?: Partial<BackoffOptions>;
  watchdogIntervalMs?: number;
}

export class LlamaServer extends EventEmitter<{ failed: []; phase: [ServerPhase] }> {
  readonly #o: LlamaServerOptions;
  readonly #supervisor: ProcessSupervisor;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #client: LlamaClient | null = null;
  #ready = false;
  #failed = false;
  #failedStarts = 0;
  #starting: Promise<LlamaClient> | null = null;
  #rss: { value: number | null; atMs: number; pid: number } | null = null;
  #rssPending = false;
  #lastPhase: ServerPhase = "stopped";
  /** Set before a restart we asked for (already counted as a failed start). */
  #expectExit = false;

  constructor(options: LlamaServerOptions) {
    super();
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#supervisor = new ProcessSupervisor({
      spec: { name: VLM_PROCESS_NAME, command: options.cfg.server_binary, args: [] },
      log: options.log,
      redact: options.redact,
      pidFile: pidFilePath(options.runDir, VLM_PROCESS_NAME),
      // Its info output is chatty (per-request timings); keep it in the ring buffer only.
      lineLevels: { stdout: "debug", stderr: "debug" },
      backoff: { initialMs: 2000, maxMs: 60_000, ...options.backoff },
      // A respawn after a crash gets a fresh port and key too.
      beforeRespawn: () => this.#prepareSpec(),
      watchdog: {
        intervalMs: options.watchdogIntervalMs ?? 15_000,
        failures: 3,
        // Only once loaded: the start-up wait has its own deadline.
        probe: () => (this.#ready && this.#client ? this.#client.health() : true),
      },
      ...(options.spawn ? { spawn: options.spawn } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    this.#supervisor.on("exit", () => {
      const expected = this.#expectExit;
      this.#expectExit = false;
      if (this.#ready) {
        this.#ready = false;
      } else if (!expected && !this.#failed && this.#supervisor.state !== "stopping") {
        this.#startFailed("exited before it was ready");
      }
      this.#emitPhase();
    });
    this.#supervisor.on("state", () => this.#emitPhase());
  }

  get phase(): ServerPhase {
    if (this.#failed) return "failed";
    const state = this.#supervisor.state;
    if (state === "stopped" || state === "stopping") return "stopped";
    if (state === "failed") return "failed";
    if (state === "backoff") return "backoff";
    return this.#ready ? "ready" : "starting";
  }

  /** Why it is failed or backing off (redacted, no paths: the supervisor's spawn/exit text). */
  get lastError(): string | null {
    return this.#supervisor.lastError;
  }

  get pid(): number | undefined {
    return this.#supervisor.pid;
  }

  processStatus() {
    return this.#supervisor.status();
  }

  /** Clear "failed" (settings changed): the next job may start it again. */
  resetFailures(): void {
    this.#failed = false;
    this.#failedStarts = 0;
    this.#emitPhase();
  }

  /** Start it if needed and wait until the model is loaded. */
  ensureReady(): Promise<LlamaClient> {
    if (this.#ready && this.#client && this.phase === "ready") {
      return Promise.resolve(this.#client);
    }
    if (this.#failed) return Promise.reject(new VlmNotReadyError("the VLM server failed to start"));
    this.#starting ??= this.#start().finally(() => {
      this.#starting = null;
    });
    return this.#starting;
  }

  async stop(): Promise<void> {
    this.#ready = false;
    await this.#supervisor.stop();
    this.#client = null;
    this.#rss = null;
    this.#emitPhase();
  }

  /** Resident memory of the running child (sampled with ps at most every 30 s). */
  rssBytes(): number | null {
    const pid = this.#supervisor.pid;
    if (pid === undefined || this.phase === "stopped") return null;
    const now = this.#now();
    if (
      !this.#rssPending &&
      (!this.#rss || this.#rss.pid !== pid || now - this.#rss.atMs > RSS_CACHE_MS)
    ) {
      this.#rssPending = true;
      void (this.#o.rssOf ?? psRss)(pid)
        .then((value) => {
          this.#rss = { value, atMs: this.#now(), pid };
        })
        .catch(() => undefined)
        .finally(() => {
          this.#rssPending = false;
        });
    }
    return this.#rss && this.#rss.pid === pid ? this.#rss.value : null;
  }

  async #prepareSpec(): Promise<void> {
    const port = await (this.#o.freePort ?? freeLoopbackPort)();
    const key = this.#o.newKey?.() ?? randomBytes(32).toString("base64url");
    this.#client = new LlamaClient(`http://127.0.0.1:${port}`, key, this.#o.fetch);
    this.#supervisor.updateSpec({
      command: this.#o.cfg.server_binary,
      args: llamaServerArgs(this.#o.cfg, port),
      env: llamaServerEnv(key),
    });
  }

  async #start(): Promise<LlamaClient> {
    const state = this.#supervisor.state;
    if (state === "stopped" || state === "failed") {
      await this.#prepareSpec();
      this.#supervisor.start();
    }
    const timeoutMs = this.#o.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
    // Real time, not the injected clock: this bounds an actual wait.
    const deadline = Date.now() + timeoutMs;
    const failedBefore = this.#failedStarts;
    while (Date.now() < deadline) {
      if (this.#failed || this.#supervisor.state === "failed") {
        if (this.#supervisor.state === "failed" && !this.#failed) this.#giveUp();
        throw new VlmNotReadyError("the VLM server failed to start");
      }
      if (this.#supervisor.state === "stopped") {
        throw new VlmNotReadyError("the VLM server was stopped");
      }
      if (this.#failedStarts > failedBefore) {
        // It exited during this start; the supervisor respawns it after its backoff.
        throw new VlmNotReadyError("the VLM server exited while loading");
      }
      const client = this.#client;
      if (this.#supervisor.state === "running" && client && (await client.health())) {
        if (this.#client === client && this.#supervisor.state === "running") {
          this.#ready = true;
          this.#failedStarts = 0;
          this.#emitPhase();
          return client;
        }
      }
      await this.#sleep(this.#o.healthPollMs ?? HEALTH_POLL_MS);
    }
    this.#startFailed("not ready in time");
    if (!this.#failed) {
      this.#expectExit = true;
      await this.#supervisor.restart("start-up timeout");
    }
    throw new VlmNotReadyError("the VLM server did not get ready in time");
  }

  #startFailed(why: string): void {
    this.#failedStarts += 1;
    this.#o.log.warn({ failedStarts: this.#failedStarts, why }, "VLM server start failed");
    if (this.#failedStarts >= MAX_FAILED_STARTS) this.#giveUp();
  }

  #giveUp(): void {
    if (this.#failed) return;
    this.#failed = true;
    this.#ready = false;
    void this.#supervisor.stop();
    this.#o.log.error({ failedStarts: this.#failedStarts }, "VLM server failed; giving up");
    this.emit("failed");
    this.#emitPhase();
  }

  #emitPhase(): void {
    const phase = this.phase;
    if (phase !== this.#lastPhase) {
      this.#lastPhase = phase;
      this.emit("phase", phase);
    }
  }
}

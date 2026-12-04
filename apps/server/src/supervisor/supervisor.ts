import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import type { ProcessState, ProcessStatus } from "@doggodash/shared";
import type { Logger } from "../log.js";
import { LineSplitter, RingBuffer } from "./lines.js";
import { removePidFile, writePidFile } from "./pidfiles.js";

export type { ProcessState };

export interface ProcessSpec {
  /** Used in logs, status and the pidfile name. */
  name: string;
  command: string;
  args: readonly string[];
  /** Added to a minimal environment (PATH, HOME, LANG); the server's own env is not inherited. */
  env?: Readonly<Record<string, string>>;
  cwd?: string;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface BackoffOptions {
  initialMs: number;
  maxMs: number;
  factor: number;
  /** +/- fraction applied to every delay. */
  jitter: number;
  /** A run at least this long resets the backoff. */
  resetAfterMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = {
  initialMs: 1000,
  maxMs: 60_000,
  factor: 2,
  jitter: 0.2,
  resetAfterMs: 5 * 60_000,
};

export interface WatchdogOptions {
  intervalMs: number;
  /** Consecutive failed probes before the child is restarted. */
  failures: number;
  /** True when healthy. A throw counts as a failure. */
  probe: () => boolean | Promise<boolean>;
}

export type OutputStream = "stdout" | "stderr";
export type LineLogLevel = "debug" | "info" | "warn" | "error" | "silent";

export interface SupervisorOptions {
  spec: ProcessSpec;
  log: Logger;
  /** Applied to every output line before it reaches the logger, events or the ring buffer. */
  redact: (text: string) => string;
  spawn?: SpawnFn;
  now?: () => number;
  random?: () => number;
  backoff?: Partial<BackoffOptions>;
  /** Awaited after a backoff delay and before the respawn (e.g. a dependency coming back). */
  beforeRespawn?: () => Promise<void>;
  watchdog?: WatchdogOptions;
  /** SIGTERM, then SIGKILL after this long (default 5 s). */
  stopTimeoutMs?: number;
  /** Lines kept for /api/system/status (default 200). */
  ringSize?: number;
  /** Log level per output stream (default info). The recorder silences its csv stdout. */
  lineLevels?: Partial<Record<OutputStream, LineLogLevel>>;
  /** Written on spawn, removed on exit (see killStaleChildren). */
  pidFile?: string;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  uptimeMs: number;
}

export interface SupervisorEvents {
  state: [state: ProcessState, previous: ProcessState];
  line: [line: { stream: OutputStream; line: string }];
  exit: [info: ExitInfo];
}

/** Delay before restart attempt `attempt` (0-based): factor^attempt * initial, capped, jittered. */
export function backoffDelay(
  attempt: number,
  options: BackoffOptions,
  random: () => number,
): number {
  const raw = Math.min(options.maxMs, options.initialMs * options.factor ** attempt);
  const jitter = 1 + (random() * 2 - 1) * options.jitter;
  return Math.round(raw * jitter);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const PERMANENT_SPAWN_ERRORS = new Set(["ENOENT", "EACCES", "ENOEXEC", "EISDIR"]);

/**
 * Runs one child process and keeps it running: exponential backoff with jitter between restarts
 * (reset after a long healthy run), optional watchdog probe, SIGTERM then SIGKILL on stop, output
 * split into redacted lines. States: starting -> running -> (backoff -> starting ...) and
 * stopping -> stopped; failed when the command cannot be executed at all (missing binary).
 */
export class ProcessSupervisor extends EventEmitter<SupervisorEvents> {
  readonly name: string;
  #spec: ProcessSpec;
  readonly #log: Logger;
  readonly #redact: (text: string) => string;
  readonly #spawn: SpawnFn;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #backoff: BackoffOptions;
  readonly #watchdogOptions: WatchdogOptions | undefined;
  readonly #stopTimeoutMs: number;
  readonly #lineLevels: Record<OutputStream, LineLogLevel>;
  readonly #pidFile: string | undefined;
  readonly #ring: RingBuffer<string>;

  #state: ProcessState = "stopped";
  #wanted = false;
  #child: ChildProcess | null = null;
  #startedAt: number | null = null;
  #attempt = 0;
  #restartTimer: ReturnType<typeof setTimeout> | null = null;
  #killTimer: ReturnType<typeof setTimeout> | null = null;
  #watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  #probeFailures = 0;
  #healthy = true;
  #restartNow = false;
  #gateToken = 0;
  readonly #beforeRespawn: (() => Promise<void>) | undefined;
  #restarts: number[] = [];
  #lastExitCode: number | undefined;
  #lastSignal: string | undefined;
  #lastError: string | null = null;
  #exitWaiters: (() => void)[] = [];

  constructor(options: SupervisorOptions) {
    super();
    this.name = options.spec.name;
    this.#spec = options.spec;
    this.#log = options.log;
    this.#redact = options.redact;
    this.#spawn = options.spawn ?? nodeSpawn;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.#beforeRespawn = options.beforeRespawn;
    this.#watchdogOptions = options.watchdog;
    this.#stopTimeoutMs = options.stopTimeoutMs ?? 5000;
    this.#lineLevels = { stdout: "info", stderr: "info", ...options.lineLevels };
    this.#pidFile = options.pidFile;
    this.#ring = new RingBuffer(options.ringSize ?? 200);
  }

  get state(): ProcessState {
    return this.#state;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  get spec(): ProcessSpec {
    return this.#spec;
  }

  /** The last spawn error or abnormal exit, redacted. */
  get lastError(): string | null {
    return this.#lastError;
  }

  /** Result of the last watchdog probe (true without a watchdog). */
  isHealthy(): boolean {
    return this.#healthy;
  }

  recentLog(): string[] {
    return this.#ring.toArray();
  }

  /** Restarts within the last 24 h. */
  restarts24h(): number {
    const cutoff = this.#now() - DAY_MS;
    this.#restarts = this.#restarts.filter((t) => t >= cutoff);
    return this.#restarts.length;
  }

  status(): ProcessStatus {
    const status: ProcessStatus = {
      name: this.name,
      state: this.#state,
      restarts24h: this.restarts24h(),
      recentLog: this.recentLog(),
    };
    const pid = this.#child?.pid;
    if (pid !== undefined) status.pid = pid;
    if (this.#lastExitCode !== undefined) status.lastExitCode = this.#lastExitCode;
    if (this.#lastSignal !== undefined) status.lastSignal = this.#lastSignal;
    if (this.#state === "running" && this.#startedAt !== null) {
      status.uptimeMs = Math.max(0, this.#now() - this.#startedAt);
    }
    return status;
  }

  /** Replace the spec; takes effect on the next (re)start. The name cannot change. */
  updateSpec(spec: Omit<ProcessSpec, "name">): void {
    this.#spec = { ...spec, name: this.name };
  }

  /** Start and keep running. No-op when already wanted. */
  start(): void {
    if (this.#wanted) return;
    this.#wanted = true;
    this.#attempt = 0;
    this.#clearRestartTimer();
    if (!this.#child) this.#spawnChild(false);
  }

  /** Stop (SIGTERM, SIGKILL after the timeout) and stay stopped. Resolves once it exited. */
  async stop(): Promise<void> {
    this.#wanted = false;
    this.#restartNow = false;
    this.#clearRestartTimer();
    this.#stopWatchdog();
    if (!this.#child) {
      if (this.#state !== "failed") this.#setState("stopped");
      return;
    }
    this.#setState("stopping");
    await this.#terminate();
  }

  /** Restart now, without backoff (config change, watchdog). Starts it if it was not running. */
  async restart(reason: string): Promise<void> {
    this.#log.info({ child: this.name, reason }, "restarting child");
    if (!this.#wanted || !this.#child) {
      this.#wanted = true;
      this.#clearRestartTimer();
      if (!this.#child) this.#spawnChild(true);
      return;
    }
    this.#restartNow = true;
    await this.#terminate();
  }

  #terminate(): Promise<void> {
    const child = this.#child;
    if (!child) return Promise.resolve();
    const exited = new Promise<void>((resolve) => this.#exitWaiters.push(resolve));
    child.kill("SIGTERM");
    if (!this.#killTimer) {
      this.#killTimer = setTimeout(() => {
        this.#killTimer = null;
        if (this.#child === child) {
          this.#log.warn({ child: this.name }, "child ignored SIGTERM; sending SIGKILL");
          child.kill("SIGKILL");
        }
      }, this.#stopTimeoutMs);
    }
    return exited;
  }

  #spawnChild(isRestart: boolean): void {
    this.#setState("starting");
    if (isRestart) this.#restarts.push(this.#now());
    const spec = this.#spec;
    let child: ChildProcess;
    try {
      child = this.#spawn(spec.command, spec.args, {
        env: childEnv(spec.env),
        stdio: ["ignore", "pipe", "pipe"],
        ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
      });
    } catch (err) {
      this.#onSpawnError(err as NodeJS.ErrnoException);
      return;
    }
    this.#child = child;
    let settled = false;
    let spawned = false;

    this.#pipe(child.stdout, "stdout");
    this.#pipe(child.stderr, "stderr");

    child.once("spawn", () => {
      if (settled || this.#child !== child) return;
      spawned = true;
      this.#startedAt = this.#now();
      if (this.#pidFile && child.pid !== undefined) {
        try {
          writePidFile(this.#pidFile, { pid: child.pid, command: spec.command });
        } catch (err) {
          this.#log.warn({ err, child: this.name }, "could not write pidfile");
        }
      }
      this.#log.info({ child: this.name, pid: child.pid }, "child started");
      if (this.#state === "starting") this.#setState("running");
      this.#startWatchdog();
    });
    child.once("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      if (!spawned) {
        settled = true;
        if (this.#child === child) this.#child = null;
        this.#onSpawnError(err);
        this.#resolveExitWaiters();
      } else {
        this.#log.warn({ child: this.name, err: this.#redact(err.message) }, "child error");
      }
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      this.#onExit(child, code, signal);
    });
  }

  #onSpawnError(err: NodeJS.ErrnoException): void {
    this.#child = null;
    this.#lastError = this.#redact(`spawn failed: ${err.code ?? err.message}`);
    this.#log.error({ child: this.name, code: err.code }, this.#lastError);
    if (err.code && PERMANENT_SPAWN_ERRORS.has(err.code)) {
      this.#wanted = false;
      this.#setState("failed");
      return;
    }
    if (this.#wanted) this.#scheduleRestart();
    else this.#setState("stopped");
  }

  #onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#child !== child) return;
    this.#child = null;
    this.#stopWatchdog();
    if (this.#killTimer) clearTimeout(this.#killTimer);
    this.#killTimer = null;
    if (this.#pidFile) removePidFile(this.#pidFile);
    const uptimeMs = this.#startedAt === null ? 0 : Math.max(0, this.#now() - this.#startedAt);
    this.#startedAt = null;
    this.#lastExitCode = code ?? undefined;
    this.#lastSignal = signal ?? undefined;
    const expected = !this.#wanted || this.#restartNow;
    if (!expected) {
      this.#lastError = `exited with ${signal ?? `code ${code}`}`;
      this.#log.warn({ child: this.name, code, signal, uptimeMs }, "child exited");
    } else {
      this.#log.info({ child: this.name, code, signal, uptimeMs }, "child stopped");
    }
    this.emit("exit", { code, signal, uptimeMs });
    this.#resolveExitWaiters();

    if (!this.#wanted) {
      this.#setState("stopped");
      return;
    }
    if (uptimeMs >= this.#backoff.resetAfterMs) this.#attempt = 0;
    if (this.#restartNow) {
      this.#restartNow = false;
      this.#spawnChild(true);
      return;
    }
    this.#scheduleRestart();
  }

  #scheduleRestart(): void {
    const delay = backoffDelay(this.#attempt, this.#backoff, this.#random);
    this.#attempt += 1;
    this.#setState("backoff");
    this.#log.info({ child: this.name, delayMs: delay }, "restarting child after backoff");
    const gate = this.#beforeRespawn;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (!this.#wanted || this.#child) return;
      if (!gate) {
        this.#spawnChild(true);
        return;
      }
      const token = ++this.#gateToken;
      void gate()
        .catch(() => {})
        .then(() => {
          if (token === this.#gateToken && this.#wanted && !this.#child) this.#spawnChild(true);
        });
    }, delay);
  }

  #clearRestartTimer(): void {
    this.#gateToken += 1;
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
  }

  #resolveExitWaiters(): void {
    const waiters = this.#exitWaiters;
    this.#exitWaiters = [];
    for (const resolve of waiters) resolve();
  }

  #startWatchdog(): void {
    const options = this.#watchdogOptions;
    if (!options) return;
    this.#probeFailures = 0;
    this.#healthy = true;
    const tick = async () => {
      this.#watchdogTimer = null;
      if (this.#state !== "running") return;
      let ok: boolean;
      try {
        ok = await options.probe();
      } catch {
        ok = false;
      }
      if (this.#state !== "running") return;
      this.#healthy = ok;
      this.#probeFailures = ok ? 0 : this.#probeFailures + 1;
      if (this.#probeFailures >= options.failures) {
        this.#log.warn(
          { child: this.name, failures: this.#probeFailures },
          "watchdog probe failed",
        );
        this.#probeFailures = 0;
        void this.restart("watchdog");
        return;
      }
      this.#watchdogTimer = setTimeout(() => void tick(), options.intervalMs);
    };
    this.#watchdogTimer = setTimeout(() => void tick(), options.intervalMs);
  }

  #stopWatchdog(): void {
    if (this.#watchdogTimer) clearTimeout(this.#watchdogTimer);
    this.#watchdogTimer = null;
  }

  #pipe(stream: Readable | null, kind: OutputStream): void {
    if (!stream) return;
    const splitter = new LineSplitter();
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) this.#onLine(kind, line);
    });
    stream.on("end", () => {
      for (const line of splitter.flush()) this.#onLine(kind, line);
    });
    stream.on("error", () => {});
  }

  #onLine(stream: OutputStream, raw: string): void {
    const line = this.#redact(raw);
    this.#ring.push(stream === "stderr" ? line : `[out] ${line}`);
    const level = this.#lineLevels[stream];
    if (level !== "silent") this.#log[level]({ child: this.name, stream }, line);
    this.emit("line", { stream, line });
  }

  #setState(state: ProcessState): void {
    const previous = this.#state;
    if (previous === state) return;
    this.#state = state;
    this.emit("state", state, previous);
  }
}

function childEnv(extra: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "LANG", "TMPDIR"] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

// One camera's recorder: a supervised ffmpeg, the closed-segment queue, the file-growth watchdog
// and the main/sub (degraded) decision.
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { ProcessStatus, RecorderState, StreamKind } from "@doggodash/shared";
import type { Logger } from "../log.js";
import {
  type BackoffOptions,
  type ProcessSpec,
  ProcessSupervisor,
  pidFilePath,
  type SpawnFn,
} from "../supervisor/index.js";
import { buildRecorderArgs, RECORDER_ENV } from "./args.js";
import { parseSegmentListLine } from "./csv.js";
import {
  ensureDayDirs,
  newestSegmentFile,
  resolveClosedSegment,
  type SegmentFile,
} from "./dirs.js";
import { type IndexedSegment, recoverySweep, type SegmentIndexer } from "./indexer.js";
import type { ProbeStream } from "./probe.js";
import { classifyFfmpegLine, LineLimiter } from "./stderr.js";

export interface RecorderTiming {
  /** How often the watchdog stats the open file. */
  watchdogIntervalMs: number;
  /** No growth of the open file for this long restarts ffmpeg. */
  stallMs: number;
  /** Consecutive runs without a closed segment before switching stream. */
  failedStartsToDegrade: number;
  /**
   * ...and those failed starts must span at least this long: a camera that drops off Wi-Fi for
   * 20 s fails main and sub alike, which is a gap, not a reason to record the sub stream.
   */
  degradeAfterMs: number;
  /** No closed segment for this long (while wanted) switches stream too. */
  noSegmentMs: number;
  /** How often the main stream is probed while recording the sub stream. */
  mainProbeIntervalMs: number;
  stopTimeoutMs: number;
  backoff?: Partial<BackoffOptions>;
}

export interface CameraRecorderOptions {
  cameraId: string;
  cameraDir: string;
  recordingsDir: string;
  runDir: string;
  ffmpeg: string;
  segmentSeconds: number;
  audioBitrateKbps: number;
  audioSampleRate: number;
  inputUrl: (kind: StreamKind) => string;
  indexer: SegmentIndexer;
  probeStream: ProbeStream;
  timing: RecorderTiming;
  log: Logger;
  redact: (text: string) => string;
  now: () => number;
  spawn?: SpawnFn;
  /** False while the recordings volume is missing: no directory may be created then. */
  volumeReady: () => boolean;
  /** Resolves when the input (go2rtc) can be connected to; awaited before every ffmpeg respawn. */
  inputReady?: () => Promise<void>;
  onIndexed: (segment: IndexedSegment) => void;
  onChange: () => void;
  onDegraded: (reason: string) => void;
  onRecovered: () => void;
}

interface Run {
  runId: string;
  startedMs: number;
  kind: StreamKind;
  segments: number;
  /** A restart was asked for this run already (input lost). */
  restarting: boolean;
  /** Times of recent timestamp-jump warnings (a session resumed after a short outage). */
  jumps: number[];
}

const MAX_RUNS_KEPT = 200;
/** This many timestamp-jump warnings within JUMP_WINDOW_MS mean the input resumed after a gap. */
export const JUMP_BURST = 20;
export const JUMP_WINDOW_MS = 5000;
/** Timestamp warnings while a run settles in are normal; never restart for them that early. */
export const JUMP_MIN_RUN_MS = 15_000;
/** ffmpeg stderr: identical lines (numbers aside) logged per minute before they are counted. */
const STDERR_LINES_PER_MINUTE = 5;

export class CameraRecorder {
  readonly id: string;
  readonly #o: CameraRecorderOptions;
  readonly #log: Logger;
  readonly #supervisor: ProcessSupervisor;
  #wanted = false;
  #mode: StreamKind = "main";
  #modeSinceMs = 0;
  #failedStarts = 0;
  #failingSinceMs = 0;
  #subBlockedUntilMs = 0;
  #lastMainProbeMs = 0;
  #probingMain = false;
  #run: Run | null = null;
  readonly #runs: Run[] = [];
  #lastSegmentEndMs: number | null = null;
  #lastSegmentAtMs = 0;
  #lastGrowth: { path: string; size: number; atMs: number } | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #stderr: LineLimiter;

  constructor(options: CameraRecorderOptions) {
    this.id = options.cameraId;
    this.#o = options;
    this.#log = options.log.child({ area: "recorder", cameraId: options.cameraId });
    this.#lastSegmentEndMs = options.indexer.lastEndMs(this.id);
    this.#supervisor = new ProcessSupervisor({
      spec: this.#spec(),
      log: options.log,
      redact: options.redact,
      ...(options.spawn ? { spawn: options.spawn } : {}),
      now: options.now,
      ...(options.timing.backoff ? { backoff: options.timing.backoff } : {}),
      watchdog: {
        intervalMs: options.timing.watchdogIntervalMs,
        failures: 1,
        probe: () => this.#growthProbe(),
      },
      stopTimeoutMs: options.timing.stopTimeoutMs,
      ...(options.inputReady ? { beforeRespawn: options.inputReady } : {}),
      // stderr is logged here, rate limited (a resumed session warns ~70 times a second).
      lineLevels: { stdout: "silent", stderr: "silent" },
      pidFile: pidFilePath(options.runDir, `recorder-${options.cameraId}`),
    });
    this.#stderr = new LineLimiter({
      maxPerWindow: STDERR_LINES_PER_MINUTE,
      windowMs: 60_000,
      now: options.now,
      emit: (line, suppressed) => {
        const child = `recorder-${options.cameraId}`;
        if (suppressed === undefined) this.#log.info({ child, stream: "stderr" }, line);
        else this.#log.info({ child, stream: "stderr", repeated: suppressed }, line);
      },
    });
    this.#supervisor.on("state", (state) => this.#onState(state));
    this.#supervisor.on("exit", () => this.#onExit());
    this.#supervisor.on("line", ({ stream, line }) => {
      if (stream === "stdout") this.#onCsvLine(line);
      else this.#onStderrLine(line);
    });
  }

  get wanted(): boolean {
    return this.#wanted;
  }

  get mode(): StreamKind {
    return this.#mode;
  }

  #spec(): ProcessSpec {
    return {
      name: `recorder-${this.id}`,
      command: this.#o.ffmpeg,
      args: buildRecorderArgs({
        inputUrl: this.#o.inputUrl(this.#mode),
        cameraDir: this.#o.cameraDir,
        segmentSeconds: this.#o.segmentSeconds,
        audioBitrateKbps: this.#o.audioBitrateKbps,
        audioSampleRate: this.#o.audioSampleRate,
      }),
      env: RECORDER_ENV,
    };
  }

  /** Mark wanted and (when the volume is there) start ffmpeg. */
  start(): void {
    if (!this.#wanted) {
      this.#wanted = true;
      this.#mode = "main";
      this.#failedStarts = 0;
      this.#modeSinceMs = this.#o.now();
      this.#supervisor.updateSpec(this.#spec());
    }
    if (this.#o.volumeReady()) this.#supervisor.start();
    this.#o.onChange();
  }

  /** Stop ffmpeg (it finalises the open segment) and index what it left. */
  async stop(keepWanted = false): Promise<void> {
    if (!keepWanted) this.#wanted = false;
    await this.#supervisor.stop();
    await this.drain();
    if (this.#o.volumeReady()) await this.sweep();
    this.#o.onChange();
  }

  /** Wait for queued indexing and sweeps. */
  async drain(): Promise<void> {
    for (;;) {
      const current = this.#queue;
      await current;
      if (current === this.#queue) return;
    }
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T | undefined> {
    const next = this.#queue.then(task).catch((err: unknown) => {
      this.#log.error({ err }, "recorder task failed");
      return undefined;
    });
    this.#queue = next;
    return next;
  }

  /** Recovery sweep of this camera's dir (queued behind segment indexing). */
  sweep(): Promise<unknown> {
    return this.#enqueue(async () => {
      const result = await recoverySweep({
        cameraId: this.id,
        cameraDir: this.#o.cameraDir,
        recordingsDir: this.#o.recordingsDir,
        indexer: this.#o.indexer,
        log: this.#log,
        isOpen: (file) => this.openFile()?.abs === file.abs,
        runFor: (startMs) => this.#runFor(startMs),
        onIndexed: (segment) => this.#segmentIndexed(segment, null),
      });
      if (result.indexed + result.deleted + result.quarantined > 0) {
        this.#log.info(result, "recovery sweep");
      }
      return result;
    });
  }

  ensureDirs(): void {
    try {
      ensureDayDirs(this.#o.cameraDir, this.#o.now());
    } catch (err) {
      this.#log.error({ err }, "could not create day directories");
    }
  }

  /** The file the running ffmpeg writes: the newest file started during the current run. */
  openFile(): SegmentFile | null {
    const run = this.#run;
    if (!run) return null;
    const newest = newestSegmentFile(this.id, this.#o.cameraDir, this.#o.now());
    return newest && newest.startMs >= run.startedMs - 1000 ? newest : null;
  }

  #runFor(startMs: number): { runId: string; streamKind: StreamKind } | null {
    for (let i = this.#runs.length - 1; i >= 0; i--) {
      const run = this.#runs[i];
      if (run && run.startedMs - 1000 <= startMs) return { runId: run.runId, streamKind: run.kind };
    }
    return null;
  }

  #onState(state: string): void {
    if (state === "starting") {
      if (this.#o.volumeReady()) this.ensureDirs();
      const run: Run = {
        runId: randomUUID(),
        startedMs: this.#o.now(),
        kind: this.#mode,
        segments: 0,
        restarting: false,
        jumps: [],
      };
      this.#run = run;
      this.#lastGrowth = null;
      this.#runs.push(run);
      if (this.#runs.length > MAX_RUNS_KEPT) this.#runs.shift();
    }
    this.#o.onChange();
  }

  #onExit(): void {
    const run = this.#run;
    this.#run = null;
    this.#stderr.flush();
    if (run && run.segments === 0 && this.#wanted) {
      if (this.#failedStarts === 0) this.#failingSinceMs = this.#o.now();
      this.#failedStarts += 1;
    }
    // Closed files of the run that has just ended: the crash case has no csv line for the last.
    if (this.#o.volumeReady()) void this.sweep();
    if (
      this.#wanted &&
      this.#failedStarts >= this.#o.timing.failedStartsToDegrade &&
      this.#o.now() - this.#failingSinceMs >= this.#o.timing.degradeAfterMs
    ) {
      this.#switchFromFailingStream(`${this.#failedStarts} failed starts`, false);
    }
  }

  /**
   * ffmpeg does not exit when go2rtc's upstream drops: it times out reading, then carries on with
   * the same session once go2rtc reconnects, so the outage would leave no gap row (and audio is
   * dropped for minutes). Restart it instead: the segment closes where the media stopped and the
   * next run starts a new segment, so the gap is recorded.
   */
  #onStderrLine(line: string): void {
    this.#stderr.push(line);
    const run = this.#run;
    if (!run || run.restarting) return;
    const kind = classifyFfmpegLine(line);
    if (kind === null) return;
    const now = this.#o.now();
    if (kind === "timestamp-jump") {
      run.jumps.push(now);
      while ((run.jumps[0] ?? now) <= now - JUMP_WINDOW_MS) run.jumps.shift();
      if (run.jumps.length < JUMP_BURST || now - run.startedMs < JUMP_MIN_RUN_MS) return;
    }
    run.restarting = true;
    const reason = kind === "input-lost" ? "input lost" : "input timestamps jumped";
    this.#log.warn({ reason }, "camera input interrupted; restarting the recorder");
    const sup = this.#supervisor.state;
    if (sup === "running" || sup === "starting") void this.#supervisor.restart(reason);
  }

  #onCsvLine(line: string): void {
    const entry = parseSegmentListLine(line);
    if (!entry) return;
    const run = this.#run;
    const file = resolveClosedSegment(this.id, this.#o.cameraDir, entry.file, this.#o.now());
    if (!file) {
      this.#log.warn({ file: entry.file }, "closed segment not found on disk");
      return;
    }
    void this.#enqueue(async () => {
      const outcome = await this.#o.indexer.index({
        cameraId: this.id,
        file,
        runId: run?.runId ?? `unknown-${randomUUID()}`,
        streamKind: run?.kind ?? this.#mode,
      });
      if (outcome.status === "indexed") this.#segmentIndexed(outcome.segment, run);
      else if (outcome.status === "unreadable") {
        this.#log.warn({ path: file.rel }, "closed segment is unreadable; left for the sweep");
      }
    });
  }

  #segmentIndexed(segment: IndexedSegment, run: Run | null): void {
    if (run) {
      run.segments += 1;
      if (run === this.#run) {
        this.#failedStarts = 0;
        this.#lastSegmentAtMs = this.#o.now();
      }
    }
    if (this.#lastSegmentEndMs === null || segment.endMs > this.#lastSegmentEndMs) {
      this.#lastSegmentEndMs = segment.endMs;
    }
    this.#o.onIndexed(segment);
    this.#o.onChange();
  }

  /** Watchdog: healthy while the open file keeps growing (fMP4 adds a fragment per keyframe). */
  #growthProbe(): boolean {
    const run = this.#run;
    if (!run) return true;
    const now = this.#o.now();
    const file = this.openFile();
    if (file) {
      let size = -1;
      try {
        size = statSync(file.abs).size;
      } catch {
        // rotated away between listing and stat: counts as no growth this time
      }
      const last = this.#lastGrowth;
      if (size >= 0 && (!last || last.path !== file.abs || size > last.size)) {
        this.#lastGrowth = { path: file.abs, size, atMs: now };
      }
    }
    const since = this.#lastGrowth?.atMs ?? run.startedMs;
    const healthy = now - since < this.#o.timing.stallMs;
    if (!healthy) this.#log.warn({ stalledMs: now - since }, "recording stalled");
    return healthy;
  }

  /**
   * Leave a stream that keeps failing: main -> sub (degraded), or sub -> main when the sub
   * stream fails too (main then stays in backoff and sub is not retried for a probe interval).
   */
  #switchFromFailingStream(reason: string, restart: boolean): void {
    const now = this.#o.now();
    if (this.#mode === "main") {
      if (now < this.#subBlockedUntilMs) return;
      this.#log.warn({ reason }, "main stream failing; recording the sub stream (degraded)");
      this.#setMode("sub", restart);
      this.#lastMainProbeMs = now;
      this.#o.onDegraded(reason);
    } else {
      this.#log.warn({ reason }, "sub stream failing too; back to the main stream");
      this.#subBlockedUntilMs = now + this.#o.timing.mainProbeIntervalMs;
      this.#setMode("main", restart);
    }
  }

  #setMode(kind: StreamKind, restart: boolean): void {
    this.#mode = kind;
    this.#failedStarts = 0;
    this.#modeSinceMs = this.#o.now();
    this.#supervisor.updateSpec(this.#spec());
    if (restart && this.#supervisor.state !== "stopped" && this.#supervisor.state !== "failed") {
      void this.#supervisor.restart(`switch to ${kind} stream`);
    }
    this.#o.onChange();
  }

  /** Periodic checks: no-segment timeout and the main-stream probe while degraded. */
  async tick(): Promise<void> {
    if (!this.#wanted || !this.#o.volumeReady()) return;
    const sup = this.#supervisor.state;
    if (sup === "stopped" || sup === "failed" || sup === "stopping") return;
    const now = this.#o.now();
    const quietSince = Math.max(this.#lastSegmentAtMs, this.#modeSinceMs);
    if (now - quietSince >= this.#o.timing.noSegmentMs) {
      this.#switchFromFailingStream("no closed segment", true);
      return;
    }
    if (
      this.#mode === "sub" &&
      !this.#probingMain &&
      now - this.#lastMainProbeMs >= this.#o.timing.mainProbeIntervalMs
    ) {
      this.#probingMain = true;
      this.#lastMainProbeMs = now;
      try {
        const ok = await this.#o.probeStream(this.#o.inputUrl("main"));
        if (ok && this.#wanted && this.#mode === "sub") {
          this.#log.info("main stream is back; recording it again");
          this.#setMode("main", true);
          this.#o.onRecovered();
        }
      } finally {
        this.#probingMain = false;
      }
    }
  }

  /** Resume after the volume came back (supervisor was stopped with keepWanted). */
  resume(): void {
    if (this.#wanted && this.#o.volumeReady()) {
      this.ensureDirs();
      this.#supervisor.start();
    }
  }

  processStatus(): ProcessStatus {
    return this.#supervisor.status();
  }

  state(volumeError: string | null): RecorderState {
    const base = {
      runId: this.#run?.runId ?? null,
      lastSegmentEndMs: this.#lastSegmentEndMs,
      restarts24h: this.#supervisor.restarts24h(),
      lastError: this.#supervisor.lastError,
    };
    if (!this.#wanted) return { ...base, state: "stopped", stream: null, runId: null };
    if (volumeError !== null) {
      return { ...base, state: "error", stream: null, runId: null, lastError: volumeError };
    }
    switch (this.#supervisor.state) {
      case "failed":
        return { ...base, state: "error", stream: this.#mode };
      case "starting":
        return { ...base, state: "starting", stream: this.#mode };
      case "backoff":
        return { ...base, state: "backoff", stream: this.#mode };
      case "running":
        return {
          ...base,
          state: this.#mode === "sub" ? "degraded" : "recording",
          stream: this.#mode,
        };
      default:
        return { ...base, state: "stopped", stream: null, runId: null };
    }
  }
}

// Clip export: concatenates recorded segments with ffmpeg's concat demuxer and stream copy
// (no re-encode) into <data>/exports/<clipId>.mp4. One job at a time, a short queue, jobs kept
// in memory, exports deleted after 24 h. With -c copy the start snaps to the keyframe before
// `fromMs` (up to one keyframe interval, ~2.5 s on these cameras, early).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClipState, ClipStatus } from "@doggodash/shared";
import type { Logger } from "../log.js";
import type { Clock } from "../scheduler.js";

export const CLIP_MAX_RUNNING = 1;
export const CLIP_MAX_QUEUED = 5;
export const CLIP_RETENTION_MS = 24 * 60 * 60 * 1000;
export const CLIP_TIMEOUT_MS = 10 * 60 * 1000;

/** One recorded file that overlaps the clip. */
export interface ClipSource {
  /** Absolute path (from the database row). */
  file: string;
  startMs: number;
  endMs: number;
  /** recording_segments id: retention skips segments a queued or running export reads. */
  segmentId?: number;
}

export interface ClipRequest {
  cameraId: string;
  fromMs: number;
  toMs: number;
  /** Overlapping segments, oldest first; at least one. */
  sources: readonly ClipSource[];
}

export interface ClipJob {
  clipId: string;
  cameraId: string;
  fromMs: number;
  toMs: number;
  state: ClipState;
  bytes?: number;
  error?: string;
  createdMs: number;
  finishedMs: number | null;
}

/** Runs ffmpeg with `args`; rejects on failure. `signal` aborts it (server stopping). */
export type ClipRunner = (
  ffmpeg: string,
  args: readonly string[],
  signal: AbortSignal,
) => Promise<void>;

export class ClipQueueFullError extends Error {
  constructor() {
    super("the clip export queue is full; try again when the current exports have finished");
    this.name = "ClipQueueFullError";
  }
}

function concatQuote(file: string): string {
  return `'${file.replaceAll("'", "'\\''")}'`;
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

/**
 * ffconcat list for [fromMs, toMs): every source file in order, `inpoint` on the first and
 * `outpoint` on the last (both relative to that file's own start, since each file's timestamps
 * start at zero).
 */
export function buildConcatList(
  sources: readonly ClipSource[],
  fromMs: number,
  toMs: number,
): string {
  if (sources.length === 0) throw new Error("a clip needs at least one segment");
  const lines = ["ffconcat version 1.0"];
  sources.forEach((src, index) => {
    lines.push(`file ${concatQuote(src.file)}`);
    if (index === 0 && fromMs > src.startMs) lines.push(`inpoint ${seconds(fromMs - src.startMs)}`);
    if (index === sources.length - 1 && toMs < src.endMs) {
      lines.push(`outpoint ${seconds(toMs - src.startMs)}`);
    }
  });
  return `${lines.join("\n")}\n`;
}

export function clipFfmpegArgs(listFile: string, outFile: string): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listFile,
    "-map",
    "0",
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    "-y",
    outFile,
  ];
}

/** "YYYY-MM-DD_HH-MM-SS" in the server's local time zone. */
export function localStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(
    d.getMinutes(),
  )}-${p(d.getSeconds())}`;
}

/** Download name: "<camera>-<local start>.mp4" (camera ids are [a-z0-9-] slugs). */
export function clipDownloadName(job: Pick<ClipJob, "cameraId" | "fromMs">): string {
  return `${job.cameraId}-${localStamp(job.fromMs)}.mp4`;
}

/** Default runner: spawn ffmpeg (no shell, minimal env) and keep the end of stderr for errors. */
export const spawnFfmpeg: ClipRunner = (ffmpeg, args, signal) =>
  new Promise((resolvePromise, reject) => {
    const env: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "LANG", "TMPDIR"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    const child = spawn(ffmpeg, [...args], { stdio: ["ignore", "ignore", "pipe"], env });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      killTimer.unref();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code, sig) => {
      signal.removeEventListener("abort", onAbort);
      clearTimeout(killTimer);
      if (code === 0) resolvePromise();
      else {
        const detail = stderr.trim().split("\n").slice(-3).join(" | ");
        reject(
          Object.assign(new Error(`ffmpeg exited with ${sig ?? `code ${code}`}`), {
            stderr: detail,
          }),
        );
      }
    });
  });

export interface ClipExporterOptions {
  exportsDir: string;
  ffmpeg: string;
  log: Logger;
  clock: Clock;
  /** Redacts secrets from ffmpeg output before it is logged. */
  redact?: (text: string) => string;
  run?: ClipRunner;
  timeoutMs?: number;
  maxQueued?: number;
}

interface PendingJob {
  job: ClipJob;
  request: ClipRequest;
}

export class ClipExporter {
  readonly #opts: Required<Omit<ClipExporterOptions, "redact">> & {
    redact: (text: string) => string;
  };
  readonly #jobs = new Map<string, ClipJob>();
  readonly #queue: PendingJob[] = [];
  #running: {
    job: ClipJob;
    request: ClipRequest;
    abort: AbortController;
    done: Promise<void>;
  } | null = null;
  #stopped = false;

  constructor(options: ClipExporterOptions) {
    this.#opts = {
      run: spawnFfmpeg,
      timeoutMs: CLIP_TIMEOUT_MS,
      maxQueued: CLIP_MAX_QUEUED,
      redact: (text) => text,
      ...options,
    };
  }

  /** Queue an export; throws ClipQueueFullError when CLIP_MAX_QUEUED jobs are already waiting. */
  submit(request: ClipRequest): ClipJob {
    if (this.#stopped) throw new Error("clip exporter stopped");
    if (request.sources.length === 0) throw new Error("a clip needs at least one segment");
    if (this.#queue.length >= this.#opts.maxQueued) throw new ClipQueueFullError();
    const job: ClipJob = {
      clipId: randomBytes(12).toString("base64url"),
      cameraId: request.cameraId,
      fromMs: request.fromMs,
      toMs: request.toMs,
      state: "queued",
      createdMs: this.#opts.clock.now(),
      finishedMs: null,
    };
    this.#jobs.set(job.clipId, job);
    this.#queue.push({ job, request });
    this.#pump();
    return job;
  }

  get(clipId: string): ClipJob | undefined {
    return this.#jobs.get(clipId);
  }

  status(clipId: string): ClipStatus | undefined {
    const job = this.#jobs.get(clipId);
    if (!job) return undefined;
    return {
      clipId: job.clipId,
      state: job.state,
      ...(job.bytes !== undefined ? { bytes: job.bytes } : {}),
      ...(job.error !== undefined ? { error: job.error } : {}),
    };
  }

  /** File name of a finished export inside exportsDir. */
  fileName(clipId: string): string {
    return `${clipId}.mp4`;
  }

  /** Segment ids the queued and running exports read (retention never deletes them). */
  inUse(): Set<number> {
    const ids = new Set<number>();
    const add = (request: ClipRequest) => {
      for (const source of request.sources) {
        if (source.segmentId !== undefined) ids.add(source.segmentId);
      }
    };
    for (const pending of this.#queue) add(pending.request);
    if (this.#running) add(this.#running.request);
    return ids;
  }

  get queued(): number {
    return this.#queue.length;
  }

  get runningClipId(): string | null {
    return this.#running?.job.clipId ?? null;
  }

  /** Resolves when nothing is running or queued (tests). */
  async idle(): Promise<void> {
    while (this.#running) await this.#running.done;
  }

  /**
   * Forget jobs finished more than CLIP_RETENTION_MS ago and delete files in exportsDir older
   * than that which no queued or running job owns (crash leftovers included).
   */
  async cleanup(): Promise<number> {
    const now = this.#opts.clock.now();
    const cutoff = now - CLIP_RETENTION_MS;
    for (const [id, job] of this.#jobs) {
      if (job.finishedMs !== null && job.finishedMs < cutoff) this.#jobs.delete(id);
    }
    const active = new Set(
      [...this.#jobs.values()]
        .filter((j) => j.state === "queued" || j.state === "running")
        .map((j) => j.clipId),
    );
    let names: string[];
    try {
      names = await readdir(this.#opts.exportsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }
    let deleted = 0;
    for (const name of names) {
      const owner = name.split(".")[0] ?? "";
      if (active.has(owner)) continue;
      const file = join(this.#opts.exportsDir, name);
      try {
        const info = await stat(file);
        if (!info.isFile() || info.mtimeMs >= cutoff) continue;
        await unlink(file);
        deleted += 1;
        const job = this.#jobs.get(owner);
        if (job) this.#jobs.delete(owner);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          this.#opts.log.warn({ err, file: name }, "could not delete old export");
        }
      }
    }
    return deleted;
  }

  /** Abort the running export, fail the queued ones and refuse new ones. */
  async stop(): Promise<void> {
    this.#stopped = true;
    for (const pending of this.#queue.splice(0)) {
      this.#finish(pending.job, "failed", { error: "server stopping" });
    }
    const running = this.#running;
    if (running) {
      running.abort.abort();
      await running.done;
    }
  }

  #finish(job: ClipJob, state: "done" | "failed", extra: { bytes?: number; error?: string }) {
    job.state = state;
    if (extra.bytes !== undefined) job.bytes = extra.bytes;
    if (extra.error !== undefined) job.error = extra.error;
    job.finishedMs = this.#opts.clock.now();
  }

  #pump(): void {
    if (this.#running || this.#stopped) return;
    const next = this.#queue.shift();
    if (!next) return;
    const abort = new AbortController();
    next.job.state = "running";
    const done = this.#execute(next, abort.signal).finally(() => {
      this.#running = null;
      this.#pump();
    });
    this.#running = { job: next.job, request: next.request, abort, done };
  }

  async #execute({ job, request }: PendingJob, signal: AbortSignal): Promise<void> {
    const dir = this.#opts.exportsDir;
    const listFile = join(dir, `${job.clipId}.txt`);
    const tmpFile = join(dir, `${job.clipId}.tmp`);
    const outFile = join(dir, this.fileName(job.clipId));
    const timeout = AbortSignal.timeout(this.#opts.timeoutMs);
    const started = this.#opts.clock.now();
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(listFile, buildConcatList(request.sources, job.fromMs, job.toMs), {
        mode: 0o600,
      });
      await this.#opts.run(
        this.#opts.ffmpeg,
        clipFfmpegArgs(listFile, tmpFile),
        AbortSignal.any([signal, timeout]),
      );
      await rename(tmpFile, outFile);
      const { size } = await stat(outFile);
      this.#finish(job, "done", { bytes: size });
      this.#opts.log.info(
        {
          clipId: job.clipId,
          cameraId: job.cameraId,
          bytes: size,
          ms: this.#opts.clock.now() - started,
        },
        "clip exported",
      );
    } catch (err) {
      const reason = signal.aborted
        ? "server stopping"
        : timeout.aborted
          ? "export timed out"
          : "export failed";
      const stderr = (err as { stderr?: unknown }).stderr;
      this.#opts.log.warn(
        {
          clipId: job.clipId,
          cameraId: job.cameraId,
          err: this.#opts.redact(err instanceof Error ? err.message : String(err)),
          ...(typeof stderr === "string" ? { stderr: this.#opts.redact(stderr) } : {}),
        },
        "clip export failed",
      );
      this.#finish(job, "failed", { error: reason });
      await unlink(tmpFile).catch(() => undefined);
    } finally {
      await unlink(listFile).catch(() => undefined);
    }
  }
}

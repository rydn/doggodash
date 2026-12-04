// Audio decoding of recorded segments with ffmpeg, for the waveform strip and the dataset
// export. ffmpeg only ever receives numbers and file paths taken from recording_segments rows
// (resolved under the recordings dir), never request strings; one decode runs at a time, with a
// timeout, and the waveform has a small LRU cache.
import { spawn } from "node:child_process";
import { type Db, recordingSegments } from "@doggodash/db";
import { AUDIO_WAVEFORM_BUCKET_MS, type Waveform } from "@doggodash/shared";
import { and, asc, eq, gt, lt } from "drizzle-orm";
import { HttpError } from "../http/errors.js";
import { recordingFile } from "../playback/files.js";

export const WAVEFORM_SAMPLE_RATE = 8000;
export const WAVEFORM_TIMEOUT_MS = 30_000;
export const WAVEFORM_CACHE_SIZE = 32;
/** Requests waiting behind the running decode; more get 503. */
export const WAVEFORM_MAX_WAITING = 4;

/** A recorded segment (startMs..endMs: the file) and the part of it to use (fromMs..toMs). */
export interface AudioSegment {
  id: number;
  path: string;
  startMs: number;
  endMs: number;
  fromMs: number;
  toMs: number;
}

/**
 * Pieces of segments with an audio track overlapping [fromMs, toMs), chosen per time: the main
 * stream wherever a main segment covers the time, else the sub stream (only the parts of a sub
 * segment that no main segment covers), in time order.
 */
export function audioSegmentsInRange(
  db: Db,
  cameraId: string,
  fromMs: number,
  toMs: number,
): AudioSegment[] {
  const rows = db
    .select({
      id: recordingSegments.id,
      path: recordingSegments.path,
      startMs: recordingSegments.startMs,
      endMs: recordingSegments.endMs,
      streamKind: recordingSegments.streamKind,
      audioCodec: recordingSegments.audioCodec,
    })
    .from(recordingSegments)
    .where(
      and(
        eq(recordingSegments.cameraId, cameraId),
        lt(recordingSegments.startMs, toMs),
        gt(recordingSegments.endMs, fromMs),
      ),
    )
    .orderBy(asc(recordingSegments.startMs), asc(recordingSegments.id))
    .all()
    .filter((r) => r.audioCodec !== null);
  const pieces: AudioSegment[] = [];
  // Main coverage as sorted, merged intervals.
  const covered: [number, number][] = [];
  for (const r of rows) {
    if (r.streamKind !== "main") continue;
    pieces.push({
      id: r.id,
      path: r.path,
      startMs: r.startMs,
      endMs: r.endMs,
      fromMs: r.startMs,
      toMs: r.endMs,
    });
    const last = covered[covered.length - 1];
    if (last && r.startMs <= last[1]) last[1] = Math.max(last[1], r.endMs);
    else covered.push([r.startMs, r.endMs]);
  }
  for (const r of rows) {
    if (r.streamKind !== "sub") continue;
    let from = r.startMs;
    for (const [a, b] of covered) {
      if (b <= from) continue;
      if (a >= r.endMs) break;
      if (a > from) {
        pieces.push({
          id: r.id,
          path: r.path,
          startMs: r.startMs,
          endMs: r.endMs,
          fromMs: from,
          toMs: a,
        });
      }
      from = Math.max(from, b);
      if (from >= r.endMs) break;
    }
    if (from < r.endMs) {
      pieces.push({
        id: r.id,
        path: r.path,
        startMs: r.startMs,
        endMs: r.endMs,
        fromMs: from,
        toMs: r.endMs,
      });
    }
  }
  return pieces.sort((x, y) => x.fromMs - y.fromMs || x.id - y.id);
}

/** Streams the raw s16le mono output of ffmpeg; rejects on failure or when aborted. */
export type PcmRunner = (
  ffmpeg: string,
  args: readonly string[],
  signal: AbortSignal,
  onData: (chunk: Buffer) => void,
) => Promise<void>;

export const spawnPcm: PcmRunner = (ffmpeg, args, signal, onData) =>
  new Promise((resolvePromise, reject) => {
    const env: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "LANG", "TMPDIR"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    const child = spawn(ffmpeg, [...args], { stdio: ["ignore", "pipe", "ignore"], env });
    child.stdout.on("data", onData);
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
      if (signal.aborted) reject(new Error("aborted"));
      else if (code === 0) resolvePromise();
      else reject(new Error(`ffmpeg exited with ${sig ?? `code ${code}`}`));
    });
  });

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

/** ffmpeg arguments decoding [fromMs, toMs) of one segment file to mono s16le at `rate` Hz. */
export function decodeArgs(
  file: string,
  offsetMs: number,
  durationMs: number,
  rate: number,
): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-ss",
    seconds(offsetMs),
    "-t",
    seconds(durationMs),
    "-i",
    file,
    "-vn",
    "-ac",
    "1",
    "-ar",
    String(Math.trunc(rate)),
    "-f",
    "s16le",
    "pipe:1",
  ];
}

export interface DecodeOptions {
  ffmpeg: string;
  recordingsDir: string;
  run: PcmRunner;
  signal: AbortSignal;
}

/**
 * Decode the audio of [fromMs, toMs) from `segments` at `rate` Hz. `onSamples(index, samples)`
 * gets runs of samples, `index` being the sample number counted from fromMs. A segment that
 * cannot be decoded (no audio track, missing file) is skipped: its time stays unreported. An
 * abort rejects.
 */
export async function decodeRange(
  opts: DecodeOptions,
  segments: readonly AudioSegment[],
  fromMs: number,
  toMs: number,
  rate: number,
  onSamples: (index: number, samples: Int16Array) => void,
): Promise<void> {
  for (const seg of segments) {
    const file = recordingFile(opts.recordingsDir, seg.path);
    if (file === null) continue;
    const startMs = Math.max(fromMs, seg.fromMs, seg.startMs);
    const endMs = Math.min(toMs, seg.toMs, seg.endMs);
    if (endMs <= startMs) continue;
    let next = Math.round(((startMs - fromMs) * rate) / 1000);
    let carry: Buffer | null = null;
    const onData = (chunk: Buffer) => {
      let buf = carry === null ? chunk : Buffer.concat([carry, chunk]);
      const usable = buf.length - (buf.length % 2);
      carry = usable < buf.length ? buf.subarray(usable) : null;
      if (usable === 0) return;
      buf = buf.subarray(0, usable);
      const samples = new Int16Array(usable / 2);
      for (let i = 0; i < samples.length; i += 1) samples[i] = buf.readInt16LE(i * 2);
      onSamples(next, samples);
      next += samples.length;
    };
    try {
      await opts.run(
        opts.ffmpeg,
        decodeArgs(file, startMs - seg.startMs, endMs - startMs, rate),
        opts.signal,
        onData,
      );
    } catch (err) {
      if (opts.signal.aborted) throw err;
      // A segment without audio or a damaged file: leave its time out.
    }
  }
}

export interface WaveformServiceOptions {
  ffmpeg: string;
  recordingsDir: string;
  run?: PcmRunner;
  timeoutMs?: number;
}

/** One decode at a time (a FIFO of waiters) and an LRU cache of finished waveforms. */
export class WaveformService {
  readonly #opts: WaveformServiceOptions;
  readonly #cache = new Map<string, Waveform>();
  #tail: Promise<unknown> = Promise.resolve();
  #waiting = 0;
  readonly #abort = new AbortController();

  constructor(options: WaveformServiceOptions) {
    this.#opts = options;
  }

  /** Abort the running decode (server stopping). */
  stop(): void {
    this.#abort.abort();
  }

  /** Peaks 0..255 per 100 ms bucket from firstMs; -1 where nothing was recorded. */
  async waveform(
    db: Db,
    cameraId: string,
    fromMs: number,
    toMs: number,
  ): Promise<{ waveform: Waveform; cached: boolean }> {
    const bucket = AUDIO_WAVEFORM_BUCKET_MS;
    const firstMs = Math.floor(fromMs / bucket) * bucket;
    const count = Math.ceil((toMs - firstMs) / bucket);
    const segments = audioSegmentsInRange(db, cameraId, firstMs, firstMs + count * bucket);
    const key = `${cameraId}|${firstMs}|${count}|${segments.map((s) => `${s.id}:${s.fromMs}-${s.toMs}`).join(",")}`;
    const hit = this.#cache.get(key);
    if (hit) {
      this.#cache.delete(key);
      this.#cache.set(key, hit);
      return { waveform: hit, cached: true };
    }
    const waveform = await this.#serial(async () => {
      const peaks = new Array<number>(count).fill(-1);
      const perBucket = (WAVEFORM_SAMPLE_RATE * bucket) / 1000;
      const signal = AbortSignal.any([
        this.#abort.signal,
        AbortSignal.timeout(this.#opts.timeoutMs ?? WAVEFORM_TIMEOUT_MS),
      ]);
      try {
        await decodeRange(
          {
            ffmpeg: this.#opts.ffmpeg,
            recordingsDir: this.#opts.recordingsDir,
            run: this.#opts.run ?? spawnPcm,
            signal,
          },
          segments,
          firstMs,
          firstMs + count * bucket,
          WAVEFORM_SAMPLE_RATE,
          (index, samples) => {
            for (let i = 0; i < samples.length; i += 1) {
              const b = Math.floor((index + i) / perBucket);
              if (b < 0 || b >= count) continue;
              // |sample| / 128 maps 0..32768 to 0..256; clamp to the byte range.
              const peak = Math.min(255, Math.abs(samples[i] ?? 0) >> 7);
              if ((peaks[b] ?? -1) < peak) peaks[b] = peak;
            }
          },
        );
      } catch {
        throw new HttpError(503, "waveform_unavailable", "the audio could not be decoded in time");
      }
      return { bucketMs: bucket, firstMs, peaks } satisfies Waveform;
    });
    this.#cache.set(key, waveform);
    while (this.#cache.size > WAVEFORM_CACHE_SIZE) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
    return { waveform, cached: false };
  }

  #serial<T>(job: () => Promise<T>): Promise<T> {
    if (this.#waiting >= WAVEFORM_MAX_WAITING) {
      return Promise.reject(new HttpError(503, "busy", "too many waveform requests; try again"));
    }
    this.#waiting += 1;
    const run = this.#tail.then(job, job);
    const settled = run.then(
      () => {
        this.#waiting -= 1;
      },
      () => {
        this.#waiting -= 1;
      },
    );
    this.#tail = settled;
    return run;
  }
}

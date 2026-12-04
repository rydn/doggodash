// Dataset export (design-6): labels.csv plus 16 kHz mono s16 WAV clips under
// <data_dir>/exports/audio-dataset-<UTC stamp>/. Every file name is built from numbers and
// fixed words (never from request or row text), the directory is created by this module under
// exportsDir, and nothing leaves the machine: the page only reports where the files are. One
// job at a time; exports are never deleted automatically.

import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Db } from "@doggodash/db";
import { AUDIO_EVAL_LABELS, type AudioExportJob } from "@doggodash/shared";
import type { Logger } from "../log.js";
import { heldOutSpans, labelsForSpan, soundsOverlapping } from "./queries.js";
import {
  type AudioSegment,
  audioSegmentsInRange,
  decodeRange,
  type PcmRunner,
  spawnPcm,
} from "./waveform.js";

export const EXPORT_RATE = 16_000;
export const EXPORT_PAD_MS = 1_000;
export const NEGATIVE_MS = 2_000;
export const EXPORT_TIMEOUT_MS = 10 * 60_000;
const MAX_JOBS_KEPT = 20;

export interface ExportSpan {
  id: number;
  cameraId: string;
  startMs: number;
  endMs: number;
  complete: boolean;
  /** Held-out spans are for the evaluation only: the exporter refuses them. */
  heldOut: boolean;
}

export interface ExporterOptions {
  db: Db;
  exportsDir: string;
  dataDir: string;
  recordingsDir: string;
  ffmpeg: string;
  log: Logger;
  now: () => number;
  run?: PcmRunner;
  timeoutMs?: number;
}

export class ExportBusyError extends Error {
  constructor() {
    super("an export is already running");
    this.name = "ExportBusyError";
  }
}

export class HeldOutSpanError extends Error {
  readonly spanIds: readonly number[];

  constructor(spanIds: readonly number[]) {
    super(`span(s) ${spanIds.join(", ")} are held out for the evaluation and cannot be exported`);
    this.name = "HeldOutSpanError";
    this.spanIds = spanIds;
  }
}

/** 18 hex characters: matches exportJobIdSchema (base64url could contain "_"). */
export function newExportJobId(): string {
  return randomBytes(9).toString("hex");
}

/** "YYYYMMDDTHHMMSSZ" in UTC. */
export function exportStamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/** A 44-byte PCM WAV header for mono s16le audio of `samples` samples. */
export function wavHeader(samples: number, rate: number): Buffer {
  const bytes = samples * 2;
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + bytes, 4);
  h.write("WAVEfmt ", 8, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(bytes, 40);
  return h;
}

/** Small deterministic generator (mulberry32) so a negative-window pick is reproducible. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Clip {
  file: string;
  alias: string;
  label: string;
  startMs: number;
  endMs: number;
  barkCount: number | null;
  episodeUuid: string | null;
  cameraId: string;
  fromMs: number;
  toMs: number;
}

export function csvSafe(value: string | number | null): string {
  if (value === null) return "";
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export class AudioExporter {
  readonly #o: ExporterOptions;
  readonly #jobs = new Map<string, AudioExportJob>();
  #running = false;
  readonly #abort = new AbortController();

  constructor(options: ExporterOptions) {
    this.#o = options;
  }

  get(jobId: string): AudioExportJob | undefined {
    return this.#jobs.get(jobId);
  }

  stop(): void {
    this.#abort.abort();
  }

  /** Resolves when no job is running (tests). */
  async idle(): Promise<void> {
    while (this.#running) await new Promise((r) => setTimeout(r, 5));
  }

  /**
   * Start a job over `spans`; throws HeldOutSpanError when any span is held out and
   * ExportBusyError while another job runs.
   */
  start(spans: readonly ExportSpan[]): string {
    const heldOut = spans.filter((s) => s.heldOut).map((s) => s.id);
    if (heldOut.length > 0) throw new HeldOutSpanError(heldOut);
    if (this.#running) throw new ExportBusyError();
    const jobId = newExportJobId();
    const job: AudioExportJob = { state: "queued" };
    this.#jobs.set(jobId, job);
    while (this.#jobs.size > MAX_JOBS_KEPT) {
      const oldest = this.#jobs.keys().next().value;
      if (oldest === undefined) break;
      this.#jobs.delete(oldest);
    }
    this.#running = true;
    void this.#execute(job, spans).finally(() => {
      this.#running = false;
    });
    return jobId;
  }

  async #execute(job: AudioExportJob, spans: readonly ExportSpan[]): Promise<void> {
    job.state = "running";
    try {
      const signal = AbortSignal.any([
        this.#abort.signal,
        AbortSignal.timeout(this.#o.timeoutMs ?? EXPORT_TIMEOUT_MS),
      ]);
      const dir = join(this.#o.exportsDir, `audio-dataset-${exportStamp(this.#o.now())}`);
      const { clips } = await this.#write(dir, spans, signal);
      job.state = "done";
      job.path = relative(this.#o.dataDir, dir).split("\\").join("/");
      job.clips = clips;
    } catch (err) {
      this.#o.log.warn(
        { err: err instanceof Error ? err.message : "failed" },
        "audio export failed",
      );
      job.state = "failed";
      job.error = "the export failed; see the server log";
    }
  }

  async #write(dir: string, spans: readonly ExportSpan[], signal: AbortSignal) {
    const db = this.#o.db;
    const aliases = new Map<string, string>();
    for (const id of [...new Set(spans.map((s) => s.cameraId))].sort()) {
      aliases.set(id, `cam-${aliases.size + 1}`);
    }
    const alias = (cameraId: string) => aliases.get(cameraId) ?? "cam-0";
    const positives: Clip[] = [];
    const avoid = new Map<string, [number, number][]>();
    const evalKinds: ReadonlySet<string> = new Set(AUDIO_EVAL_LABELS);
    const seenLabels = new Set<number>();
    const uuids = new Map<number, string>();
    // Held-out time is evaluation data: no clip may reach into it (checked again here, whatever
    // the caller passed), and negatives keep clear of it too.
    const heldOut = heldOutSpans(db).map((s): [string, number, number] => [
      s.cameraId,
      s.startMs,
      s.endMs,
    ]);
    const inHeldOut = (cameraId: string, fromMs: number, toMs: number) =>
      heldOut.some(([c, a, b]) => c === cameraId && a < toMs && b > fromMs);
    for (const span of spans) {
      const list = avoid.get(span.cameraId) ?? [];
      avoid.set(span.cameraId, list);
      for (const [c, a, b] of heldOut) if (c === span.cameraId) list.push([a, b]);
      // Every episode or label overlapping the span or a negative's padding, wherever it starts.
      const near = soundsOverlapping(
        db,
        span.cameraId,
        span.startMs - NEGATIVE_MS - EXPORT_PAD_MS,
        span.endMs + EXPORT_PAD_MS,
      );
      for (const e of near.episodes) {
        list.push([e.startMs, e.endMs ?? e.startMs]);
        uuids.set(e.id, e.uuid);
      }
      for (const l of near.labels) list.push([l.startMs, l.endMs]);
      for (const l of labelsForSpan(db, span)) {
        if (seenLabels.has(l.id)) continue;
        seenLabels.add(l.id);
        // Only dog sounds become clips; "not_dog" and "unsure" regions just stay out of the negatives.
        if (!evalKinds.has(l.label)) continue;
        if (inHeldOut(span.cameraId, l.startMs - EXPORT_PAD_MS, l.endMs + EXPORT_PAD_MS)) continue;
        positives.push({
          file: `clips/${alias(span.cameraId)}-l${l.id}-${l.label}.wav`,
          alias: alias(span.cameraId),
          label: l.label,
          startMs: l.startMs,
          endMs: l.endMs,
          barkCount: l.barkCount,
          episodeUuid: l.episodeId === null ? null : (uuids.get(l.episodeId) ?? null),
          cameraId: span.cameraId,
          fromMs: l.startMs - EXPORT_PAD_MS,
          toMs: l.endMs + EXPORT_PAD_MS,
        });
      }
    }
    const negatives = this.#negatives(spans, avoid, positives.length, alias);
    const clips = [...positives, ...negatives];

    // Build in a temp dir next to the target and rename it into place when complete.
    const tmp = `${dir}.part`;
    await mkdir(join(tmp, "clips"), { recursive: true });
    const lines = ["file,cameraAlias,label,startMs,endMs,barkCount,episodeUuid"];
    let written = 0;
    for (const clip of clips) {
      const pcm = await this.#decode(clip, signal);
      if (pcm === null) continue;
      await writeFile(
        join(tmp, clip.file),
        Buffer.concat([
          wavHeader(pcm.length, EXPORT_RATE),
          Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
        ]),
      );
      lines.push(
        [
          clip.file,
          clip.alias,
          clip.label,
          clip.startMs,
          clip.endMs,
          clip.barkCount,
          clip.episodeUuid,
        ]
          .map(csvSafe)
          .join(","),
      );
      written += 1;
    }
    await writeFile(join(tmp, "labels.csv"), `${lines.join("\n")}\n`);
    await rename(tmp, dir);
    return { clips: written };
  }

  /** The clip's audio at EXPORT_RATE (silence where nothing was recorded); null: none at all. */
  async #decode(clip: Clip, signal: AbortSignal): Promise<Int16Array | null> {
    const count = Math.round(((clip.toMs - clip.fromMs) * EXPORT_RATE) / 1000);
    const segments: AudioSegment[] = audioSegmentsInRange(
      this.#o.db,
      clip.cameraId,
      clip.fromMs,
      clip.toMs,
    );
    if (segments.length === 0 || count <= 0) return null;
    const pcm = new Int16Array(count);
    let got = 0;
    await decodeRange(
      {
        ffmpeg: this.#o.ffmpeg,
        recordingsDir: this.#o.recordingsDir,
        run: this.#o.run ?? spawnPcm,
        signal,
      },
      segments,
      clip.fromMs,
      clip.toMs,
      EXPORT_RATE,
      (index, samples) => {
        const room = Math.max(0, Math.min(samples.length, count - index));
        if (room > 0 && index >= 0) {
          pcm.set(samples.subarray(0, room), index);
          got += room;
        }
      },
    );
    return got === 0 ? null : pcm;
  }

  /** As many 2 s windows as positives, from complete spans, clear of labels and episodes. */
  #negatives(
    spans: readonly ExportSpan[],
    avoid: Map<string, [number, number][]>,
    target: number,
    alias: (cameraId: string) => string,
  ): Clip[] {
    const complete = spans.filter((s) => s.complete && s.endMs - s.startMs >= NEGATIVE_MS);
    const out: Clip[] = [];
    if (complete.length === 0 || target === 0) return out;
    const rands = complete.map((s) => prng(s.id));
    const picked = new Set<string>();
    for (let attempt = 0; attempt < target * 20 && out.length < target; attempt += 1) {
      const si = attempt % complete.length;
      const span = complete[si];
      const rand = rands[si];
      if (!span || !rand) continue;
      const startMs = span.startMs + Math.floor(rand() * (span.endMs - span.startMs - NEGATIVE_MS));
      const endMs = startMs + NEGATIVE_MS;
      const bad = (avoid.get(span.cameraId) ?? []).some(
        ([a, b]) => a < endMs + EXPORT_PAD_MS && b > startMs - EXPORT_PAD_MS,
      );
      const key = `${span.cameraId}:${Math.floor(startMs / NEGATIVE_MS)}`;
      if (bad || picked.has(key)) continue;
      picked.add(key);
      out.push({
        file: `clips/${alias(span.cameraId)}-n${out.length + 1}.wav`,
        alias: alias(span.cameraId),
        label: "background",
        startMs,
        endMs,
        barkCount: null,
        episodeUuid: null,
        cameraId: span.cameraId,
        fromMs: startMs,
        toMs: endMs,
      });
    }
    return out;
  }
}

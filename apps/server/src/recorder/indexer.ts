import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { cameraStreams, type Db, recordingSegments } from "@doggodash/db";
import type { StreamKind } from "@doggodash/shared";
import { and, asc, desc, eq, gt, lt } from "drizzle-orm";
import type { Logger } from "../log.js";
import { listSegmentFiles, QUARANTINE_DIR, type SegmentFile } from "./dirs.js";
import type { ProbeFile, SegmentProbe } from "./probe.js";

/** A gap between segments longer than this is shown as a gap (splits are on 2.5 s keyframes). */
export const GAP_THRESHOLD_MS = 2000;
/** Unreadable files smaller than this are deleted (an ffmpeg that died before any media). */
export const TINY_FILE_BYTES = 4096;
/**
 * Most the first segment of a run is pulled back to end where its successor starts: ffmpeg's
 * input probing (up to 5 s) plus a keyframe interval or two. A larger overlap is a bad duration,
 * never a reason to move footage further into the past.
 */
export const MAX_RUN_START_SHIFT_MS = 10_000;
/** Longest believable segment: the cut is on the first keyframe after the boundary, the first
 * segment of a run also holds the probe backlog, and a loaded machine may cut late. */
export function maxSegmentMs(segmentSeconds: number): number {
  return segmentSeconds * 1000 + 15_000;
}

export interface IndexedSegment {
  id: number;
  cameraId: string;
  path: string;
  startMs: number;
  endMs: number;
  streamKind: StreamKind;
  hasGap: boolean;
  gapBeforeMs: number | null;
}

export interface IndexRequest {
  cameraId: string;
  file: SegmentFile;
  runId: string;
  /** A function decides from the probe when the run is unknown (recovered files). */
  streamKind: StreamKind | ((probe: SegmentProbe) => StreamKind);
}

export type IndexResult =
  | { status: "indexed"; segment: IndexedSegment }
  | { status: "exists" }
  | { status: "unreadable" };

/** Recovered files from an earlier process: below 720 lines it was the sub stream. */
export function guessStreamKind(probe: SegmentProbe): StreamKind {
  return probe.height !== null && probe.height < 720 ? "sub" : "main";
}

/** An overlap (keyframe cuts end a little after the next file's name) is a gap of 0, never < 0. */
function gapFields(rawGapMs: number | null): { gapBeforeMs: number | null; hasGap: boolean } {
  const gapBeforeMs = rawGapMs === null ? null : Math.max(0, rawGapMs);
  return { gapBeforeMs, hasGap: gapBeforeMs !== null && gapBeforeMs > GAP_THRESHOLD_MS };
}

export interface SegmentIndexerOptions {
  db: Db;
  probe: ProbeFile;
  now: () => number;
  /** Durations above this are clamped to it (see maxSegmentMs); unbounded when omitted. */
  maxDurationMs?: number;
  log?: Logger;
}

/**
 * Inserts recording_segments rows from closed files: start from the UTC file name, end = start +
 * the video duration (clamped), gap_before_ms (>= 0) against the previous segment of the camera.
 * Idempotent (UNIQUE path). A segment indexed out of order (recovery) also fixes the gap of the
 * one after it, and the first segment of a run is moved back (by at most MAX_RUN_START_SHIFT_MS)
 * when its successor shows it overlaps (probe backlog). A bigger overlap is a bad duration: the
 * earlier row is cut at the later one's start instead.
 */
export class SegmentIndexer {
  readonly #db: Db;
  readonly #probe: ProbeFile;
  readonly #now: () => number;
  readonly #maxDurationMs: number | undefined;
  readonly #log: Logger | undefined;

  constructor(options: SegmentIndexerOptions) {
    this.#db = options.db;
    this.#probe = options.probe;
    this.#now = options.now;
    this.#maxDurationMs = options.maxDurationMs;
    this.#log = options.log;
  }

  isIndexed(path: string): boolean {
    return (
      this.#db
        .select({ id: recordingSegments.id })
        .from(recordingSegments)
        .where(eq(recordingSegments.path, path))
        .get() !== undefined
    );
  }

  indexedPaths(cameraId: string): Set<string> {
    const rows = this.#db
      .select({ path: recordingSegments.path })
      .from(recordingSegments)
      .where(eq(recordingSegments.cameraId, cameraId))
      .all();
    return new Set(rows.map((r) => r.path));
  }

  /** End of the newest indexed segment of a camera. */
  lastEndMs(cameraId: string): number | null {
    const row = this.#db
      .select({ endMs: recordingSegments.endMs })
      .from(recordingSegments)
      .where(eq(recordingSegments.cameraId, cameraId))
      .orderBy(desc(recordingSegments.startMs))
      .limit(1)
      .get();
    return row?.endMs ?? null;
  }

  async index(request: IndexRequest): Promise<IndexResult> {
    const { cameraId, file } = request;
    if (this.isIndexed(file.rel)) return { status: "exists" };
    const probe = await this.#probe(file.abs);
    if (!probe) return { status: "unreadable" };
    const streamKind =
      typeof request.streamKind === "function" ? request.streamKind(probe) : request.streamKind;
    const startMs = file.startMs;
    let durationMs = probe.durationMs;
    if (probe.containerDurationMs !== undefined) {
      this.#log?.warn(
        {
          cameraId,
          path: file.rel,
          videoMs: probe.durationMs,
          containerMs: probe.containerDurationMs,
        },
        "segment timestamps jumped; using the video duration",
      );
    }
    if (this.#maxDurationMs !== undefined && durationMs > this.#maxDurationMs) {
      this.#log?.warn(
        { cameraId, path: file.rel, durationMs, maxMs: this.#maxDurationMs },
        "segment duration is implausible; clamped",
      );
      durationMs = this.#maxDurationMs;
    }

    return this.#db.transaction((tx) => {
      const before = (ms: number) =>
        tx
          .select({
            id: recordingSegments.id,
            startMs: recordingSegments.startMs,
            endMs: recordingSegments.endMs,
            runId: recordingSegments.runId,
          })
          .from(recordingSegments)
          .where(and(eq(recordingSegments.cameraId, cameraId), lt(recordingSegments.startMs, ms)))
          .orderBy(desc(recordingSegments.startMs))
          .limit(1)
          .get();
      const next = tx
        .select({ id: recordingSegments.id, startMs: recordingSegments.startMs })
        .from(recordingSegments)
        .where(
          and(eq(recordingSegments.cameraId, cameraId), gt(recordingSegments.startMs, startMs)),
        )
        .orderBy(asc(recordingSegments.startMs))
        .limit(1)
        .get();
      // Indexed out of order and running far into the next file: the duration is wrong.
      if (next && startMs + durationMs - next.startMs > MAX_RUN_START_SHIFT_MS) {
        this.#log?.warn(
          { cameraId, path: file.rel, overlapMs: startMs + durationMs - next.startMs },
          "segment overlaps the next one; cut at its start",
        );
        durationMs = next.startMs - startMs;
      }
      const endMs = startMs + durationMs;
      const prev = before(startMs);
      const overlap = prev ? prev.endMs - startMs : 0;
      if (prev && overlap > GAP_THRESHOLD_MS) {
        if (prev.runId === request.runId && overlap <= MAX_RUN_START_SHIFT_MS) {
          // The first segment of a run also holds what ffmpeg buffered while probing the input,
          // so it starts seconds before its file name says. Its successor of the same run is
          // named live: pull the predecessor back so it ends where the successor starts.
          const prevStart = prev.startMs - overlap;
          const prevPrev = before(prev.startMs);
          tx.update(recordingSegments)
            .set({
              startMs: prevStart,
              endMs: startMs,
              ...gapFields(prevPrev ? prevStart - prevPrev.endMs : null),
            })
            .where(eq(recordingSegments.id, prev.id))
            .run();
        } else if (overlap > MAX_RUN_START_SHIFT_MS) {
          // Never move footage by more than a probe backlog: the earlier row's end is wrong.
          this.#log?.warn(
            { cameraId, path: file.rel, overlapMs: overlap },
            "previous segment overlaps this one; cut at its start",
          );
          tx.update(recordingSegments)
            .set({ endMs: startMs, durationMs: Math.max(0, startMs - prev.startMs) })
            .where(eq(recordingSegments.id, prev.id))
            .run();
        }
        prev.endMs = Math.min(prev.endMs, startMs);
      }
      const gap = gapFields(prev ? startMs - prev.endMs : null);
      const inserted = tx
        .insert(recordingSegments)
        .values({
          cameraId,
          streamKind,
          path: file.rel,
          startMs,
          endMs,
          durationMs,
          bytes: probe.bytes,
          videoCodec: probe.videoCodec,
          audioCodec: probe.audioCodec,
          width: probe.width,
          height: probe.height,
          fps: probe.fps,
          hasGap: gap.hasGap,
          gapBeforeMs: gap.gapBeforeMs,
          runId: request.runId,
          createdMs: this.#now(),
        })
        .onConflictDoNothing()
        .returning({ id: recordingSegments.id })
        .get();
      if (!inserted) return { status: "exists" } as const;
      if (next) {
        tx.update(recordingSegments)
          .set(gapFields(next.startMs - endMs))
          .where(eq(recordingSegments.id, next.id))
          .run();
      } else {
        // The newest segment describes the stream as recorded now (shown on the camera page).
        tx.update(cameraStreams)
          .set({
            videoCodec: probe.videoCodec,
            width: probe.width,
            height: probe.height,
            fps: probe.fps,
            audioCodec: probe.audioCodec,
            audioRate: probe.audioRate,
            updatedMs: this.#now(),
          })
          .where(and(eq(cameraStreams.cameraId, cameraId), eq(cameraStreams.kind, streamKind)))
          .run();
      }
      return {
        status: "indexed",
        segment: {
          id: inserted.id,
          cameraId,
          path: file.rel,
          startMs,
          endMs,
          streamKind,
          ...gap,
        },
      } as const;
    });
  }
}

export interface SweepOptions {
  cameraId: string;
  cameraDir: string;
  recordingsDir: string;
  indexer: SegmentIndexer;
  log: Logger;
  /** True for the file ffmpeg is writing now: never touched. */
  isOpen: (file: SegmentFile) => boolean;
  /** The run (of this process) that wrote a file starting at startMs, if known. */
  runFor: (startMs: number) => { runId: string; streamKind: StreamKind } | null;
  onIndexed?: (segment: IndexedSegment) => void;
}

export interface SweepResult {
  indexed: number;
  deleted: number;
  quarantined: number;
}

/**
 * Recovery sweep: index closed files that are not in the database (a crash leaves the last
 * segment without its csv line; fMP4 with empty_moov+frag_keyframe stays playable when
 * truncated). Unreadable files under 4 KiB are deleted, bigger ones moved to _quarantine.
 */
export async function recoverySweep(options: SweepOptions): Promise<SweepResult> {
  const { cameraId, indexer, log } = options;
  const result: SweepResult = { indexed: 0, deleted: 0, quarantined: 0 };
  const known = indexer.indexedPaths(cameraId);
  const sweepRunId = `recovered-${randomUUID()}`;
  for (const file of listSegmentFiles(cameraId, options.cameraDir)) {
    if (known.has(file.rel) || options.isOpen(file)) continue;
    const run = options.runFor(file.startMs);
    const outcome = await indexer.index({
      cameraId,
      file,
      runId: run?.runId ?? sweepRunId,
      streamKind: run?.streamKind ?? guessStreamKind,
    });
    if (outcome.status === "indexed") {
      result.indexed += 1;
      options.onIndexed?.(outcome.segment);
      continue;
    }
    if (outcome.status === "exists") continue;
    // A file may have been removed (retention) between listing and probing.
    let size: number;
    try {
      size = statSync(file.abs).size;
    } catch {
      continue;
    }
    try {
      if (size < TINY_FILE_BYTES) {
        unlinkSync(file.abs);
        result.deleted += 1;
        log.info({ cameraId, path: file.rel, bytes: size }, "deleted unreadable tiny segment");
      } else {
        const target = join(options.recordingsDir, QUARANTINE_DIR, file.rel);
        mkdirSync(dirname(target), { recursive: true });
        renameSync(file.abs, target);
        result.quarantined += 1;
        log.warn(
          { cameraId, path: file.rel, bytes: size },
          "moved unreadable segment to quarantine",
        );
      }
    } catch (err) {
      log.warn({ cameraId, path: file.rel, err }, "could not clean up unreadable segment");
    }
  }
  return result;
}

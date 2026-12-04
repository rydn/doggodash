// Track thumbnails (design-4 s17): cut by Node from the closed recording segment that contains
// the track's best detection (main stream; sub only while the recorder was degraded), never
// from frames sent over the daemon protocol. `ffmpeg -ss <offset> -i <segment> -frames:v 1`
// seeks accurately on the recorder's fragmented MP4 (ffmpeg 8.0.1: the first frame at or after
// the offset), crops the box expanded by 25 % and scales to 240 px high. Files live under
// <data>/thumbnails/<camera>/<UTC day>/<uuid>.jpg (dirs 0700, files 0600); the row keeps the
// relative path. One ffmpeg at a time, at most THUMB_QUEUE_CAP jobs, 15 s each.
//
// A job is queued when a track ends (track.ended) and, by the minute sweep, for tracks still
// open THUMB_OPEN_AFTER_MS after their start and for pending tracks a restart or a full queue
// left behind. It runs once an indexed (closed) segment covers the best frame, retried on every
// segment.indexed of the camera; an ended track without one after THUMB_WAIT_MS gets
// thumb_state "none".
import { chmod, mkdir, rename, unlink } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { type DbHandle, tracks } from "@doggodash/db";
import type { Box } from "@doggodash/shared";
import { and, desc, eq, isNotNull, lte, ne, notInArray, or } from "drizzle-orm";
import type { EventBus } from "../http/events.js";
import type { Logger } from "../log.js";
import { type ClipRunner, spawnFfmpeg } from "../playback/clips.js";
import { segmentFilePath } from "../retention/pass.js";
import { utcDay } from "../retention/usage.js";
import type { Clock, ScheduledTask, Scheduler } from "../scheduler.js";
import { coveringSegment } from "./queries.js";

export const THUMB_QUEUE_CAP = 200;
export const THUMB_TIMEOUT_MS = 15_000;
/** An ended track whose best frame no closed segment covers after this long gets "none". */
export const THUMB_WAIT_MS = 10 * 60_000;
/** Tracks still open this long after their start get a first thumbnail. */
export const THUMB_OPEN_AFTER_MS = 30_000;
export const THUMB_SWEEP_MS = 60_000;
export const THUMB_HEIGHT = 240;
/** The crop is the box grown by this fraction of its size (absorbs the ~200 ms clock error). */
export const THUMB_GROW = 0.25;
/** ...and at least this fraction of the frame on each axis. */
export const THUMB_MIN_SIZE = 0.1;
/** The last frame of a segment starts up to a frame interval before its end: seek no later. */
export const SEEK_END_MARGIN_MS = 250;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The crop around `box`: grown by THUMB_GROW, at least THUMB_MIN_SIZE, shifted into the frame. */
export function thumbnailCrop(box: Box): Box {
  const axis = (pos: number, size: number) => {
    const grown = Math.min(1, Math.max(THUMB_MIN_SIZE, size * (1 + THUMB_GROW)));
    const start = Math.min(Math.max(0, pos + size / 2 - grown / 2), 1 - grown);
    return [start, grown] as const;
  };
  const [x, w] = axis(box.x, box.w);
  const [y, h] = axis(box.y, box.h);
  return { x, y, w, h };
}

const fixed = (n: number) => n.toFixed(4);

/** ffmpeg arguments that write one JPEG of `crop` at `offsetMs` into the input file. */
export function thumbnailArgs(
  input: string,
  offsetMs: number,
  crop: Box,
  output: string,
): string[] {
  // Even sizes for the 4:2:0 encoder; x + w never passes the frame edge (both rounded down).
  const filter =
    `crop=w=trunc(iw*${fixed(crop.w)}/2)*2:h=trunc(ih*${fixed(crop.h)}/2)*2` +
    `:x=trunc(iw*${fixed(crop.x)}):y=trunc(ih*${fixed(crop.y)}),scale=-2:${THUMB_HEIGHT}`;
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-ss",
    (Math.max(0, offsetMs) / 1000).toFixed(3),
    "-i",
    input,
    "-map",
    "0:v:0",
    "-frames:v",
    "1",
    "-vf",
    filter,
    "-c:v",
    "mjpeg",
    "-q:v",
    "5",
    "-f",
    "image2",
    "-update",
    "1",
    "-y",
    output,
  ];
}

/** Relative path of a track's thumbnail: <camera>/<UTC day of the frame>/<uuid>.jpg. */
export function thumbnailRelPath(track: {
  id: number;
  uuid: string;
  cameraId: string;
  bestTsMs: number;
}): string {
  const name = UUID.test(track.uuid) ? track.uuid.toLowerCase() : `track-${track.id}`;
  return `${track.cameraId}/${utcDay(track.bestTsMs)}/${name}.jpg`;
}

/** Absolute path of a stored thumbnail path, or null when it would leave the thumbnails dir. */
export function thumbnailFile(thumbnailsDir: string, rel: string): string | null {
  const root = resolve(thumbnailsDir);
  const abs = resolve(root, rel);
  return abs.startsWith(root + sep) ? abs : null;
}

export interface ThumbnailerOptions {
  db: DbHandle;
  log: Logger;
  clock: Clock;
  events: EventBus;
  scheduler: Scheduler;
  recordingsDir: string;
  thumbnailsDir: string;
  ffmpeg: string;
  redact?: (text: string) => string;
  run?: ClipRunner;
  timeoutMs?: number;
  waitMs?: number;
  openAfterMs?: number;
  sweepMs?: number;
  cap?: number;
}

interface Job {
  trackId: number;
  cameraId: string;
  /** The wait for a covering segment counts from here. */
  queuedMs: number;
}

type Outcome = "done" | "failed" | "none" | "wait" | "skip";

export class Thumbnailer {
  readonly #o: Required<Omit<ThumbnailerOptions, "redact">> & {
    redact: (text: string) => string;
  };
  readonly #jobs = new Map<number, Job>();
  /** Best-frame time each open track's current thumbnail was cut at (this process only). */
  readonly #cutAt = new Map<number, number>();
  readonly #unsubscribe: (() => void)[] = [];
  #sweepTask: ScheduledTask | null = null;
  #draining: Promise<void> | null = null;
  #again = false;
  #abort: AbortController | null = null;
  #started = false;
  #warnedFull = false;

  constructor(options: ThumbnailerOptions) {
    this.#o = {
      run: spawnFfmpeg,
      timeoutMs: THUMB_TIMEOUT_MS,
      waitMs: THUMB_WAIT_MS,
      openAfterMs: THUMB_OPEN_AFTER_MS,
      sweepMs: THUMB_SWEEP_MS,
      cap: THUMB_QUEUE_CAP,
      redact: (text) => text,
      ...options,
    };
  }

  get queued(): number {
    return this.#jobs.size;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    const { events } = this.#o;
    this.#unsubscribe.push(
      events.on("track.ended", (e) => this.enqueue(e.trackId, e.cameraId)),
      events.on("segment.indexed", (e) => {
        if ([...this.#jobs.values()].some((job) => job.cameraId === e.cameraId)) void this.kick();
      }),
    );
    this.#sweepTask = this.#o.scheduler.every("analytics.thumbnails", this.#o.sweepMs, () =>
      this.sweep(),
    );
  }

  async stop(): Promise<void> {
    if (!this.#started) return;
    this.#started = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#sweepTask?.cancel();
    this.#sweepTask = null;
    this.#abort?.abort();
    await this.#draining;
    this.#jobs.clear();
  }

  /** Queue (or restart the wait of) a thumbnail for the track and try it now. */
  enqueue(trackId: number, cameraId: string): void {
    if (!this.#started) return;
    if (!this.#jobs.has(trackId) && this.#jobs.size >= this.#o.cap) {
      if (!this.#warnedFull) this.#o.log.warn({ cap: this.#o.cap }, "thumbnail queue full");
      this.#warnedFull = true;
      return; // stays pending: the sweep picks it up once there is room
    }
    this.#jobs.set(trackId, { trackId, cameraId, queuedMs: this.#o.clock.now() });
    void this.kick();
  }

  /**
   * Queue pending tracks that have no job (ended ones, e.g. after a restart or a full queue, and
   * open ones older than openAfterMs), newest first, up to the cap; then work the queue.
   */
  async sweep(): Promise<void> {
    if (!this.#started) return;
    const room = this.#o.cap - this.#jobs.size;
    if (room > 0) {
      const now = this.#o.clock.now();
      const queued = [...this.#jobs.keys()];
      const rows = this.#o.db.db
        .select({ id: tracks.id, cameraId: tracks.cameraId })
        .from(tracks)
        .where(
          and(
            eq(tracks.thumbState, "pending"),
            or(isNotNull(tracks.endMs), lte(tracks.startMs, now - this.#o.openAfterMs)),
            queued.length > 0 ? notInArray(tracks.id, queued) : undefined,
          ),
        )
        .orderBy(desc(tracks.startMs))
        .limit(room)
        .all();
      for (const { id, cameraId } of rows) {
        this.#jobs.set(id, { trackId: id, cameraId, queuedMs: now });
      }
      if (this.#jobs.size < this.#o.cap) this.#warnedFull = false;
    }
    await this.kick();
  }

  /** Work the queue now (one ffmpeg at a time); resolves when it is empty or waiting. */
  kick(): Promise<void> {
    if (this.#draining) {
      this.#again = true;
      return this.#draining;
    }
    this.#draining = this.#drain()
      .catch((err: unknown) => this.#o.log.error({ err }, "thumbnail queue failed"))
      .finally(() => {
        this.#draining = null;
      });
    return this.#draining;
  }

  /** Resolves when no drain is running (tests). */
  async idle(): Promise<void> {
    while (this.#draining) await this.#draining;
  }

  async #drain(): Promise<void> {
    do {
      this.#again = false;
      for (const job of [...this.#jobs.values()]) {
        if (!this.#started) return;
        let outcome: Outcome;
        try {
          outcome = await this.#attempt(job);
        } catch (err) {
          this.#o.log.error({ err, trackId: job.trackId }, "thumbnail job failed");
          outcome = "failed";
        }
        // A job queued again meanwhile (the track ended during its open-track cut) stays.
        if (outcome !== "wait" && this.#jobs.get(job.trackId) === job) {
          this.#jobs.delete(job.trackId);
        }
      }
    } while (this.#again && this.#started);
  }

  async #attempt(job: Job): Promise<Outcome> {
    const { db } = this.#o.db;
    const row = db
      .select({
        id: tracks.id,
        uuid: tracks.uuid,
        cameraId: tracks.cameraId,
        endMs: tracks.endMs,
        bestTsMs: tracks.bestTsMs,
        x: tracks.bestX,
        y: tracks.bestY,
        w: tracks.bestW,
        h: tracks.bestH,
        thumbState: tracks.thumbState,
      })
      .from(tracks)
      .where(eq(tracks.id, job.trackId))
      .get();
    if (!row) return "skip";
    const ended = row.endMs !== null;
    if (row.thumbState === "done" && this.#cutAt.get(row.id) === row.bestTsMs) {
      if (ended) this.#cutAt.delete(row.id);
      return "skip";
    }
    const segment = coveringSegment(db, row.cameraId, row.bestTsMs);
    if (!segment) {
      if (this.#o.clock.now() - job.queuedMs < this.#o.waitMs) return "wait";
      if (ended) {
        // Only a still-pending row: a thumbnail cut while the track was open stays.
        db.update(tracks)
          .set({ thumbState: "none" })
          .where(and(eq(tracks.id, row.id), eq(tracks.thumbState, "pending")))
          .run();
      }
      return "none";
    }
    const input = segmentFilePath(this.#o.recordingsDir, segment.path);
    const rel = thumbnailRelPath(row);
    const output = thumbnailFile(this.#o.thumbnailsDir, rel);
    if (input === null || output === null) return this.#failed(row.id, "path outside its root");
    const maxOffset = Math.max(
      0,
      Math.min(segment.endMs - segment.startMs, segment.durationMs) - SEEK_END_MARGIN_MS,
    );
    const offsetMs = Math.min(Math.max(0, row.bestTsMs - segment.startMs), maxOffset);
    const tmp = `${output}.tmp`;
    const abort = new AbortController();
    this.#abort = abort;
    try {
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      await this.#o.run(
        this.#o.ffmpeg,
        thumbnailArgs(input, offsetMs, thumbnailCrop(row), tmp),
        AbortSignal.any([abort.signal, AbortSignal.timeout(this.#o.timeoutMs)]),
      );
      await chmod(tmp, 0o600);
      await rename(tmp, output);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      if (abort.signal.aborted) return "wait";
      const stderr = (err as { stderr?: unknown }).stderr;
      return this.#failed(
        row.id,
        this.#o.redact(err instanceof Error ? err.message : String(err)),
        {
          segmentId: segment.id,
          ...(typeof stderr === "string" ? { stderr: this.#o.redact(stderr) } : {}),
        },
      );
    } finally {
      if (this.#abort === abort) this.#abort = null;
    }
    db.update(tracks)
      .set({ thumbPath: rel, thumbState: "done" })
      .where(eq(tracks.id, row.id))
      .run();
    if (ended) this.#cutAt.delete(row.id);
    else this.#cutAt.set(row.id, row.bestTsMs);
    this.#o.events.emit({ type: "track.thumbnail", trackId: row.id });
    return "done";
  }

  #failed(trackId: number, reason: string, extra: Record<string, unknown> = {}): Outcome {
    this.#o.log.warn({ trackId, err: reason, ...extra }, "could not cut a thumbnail");
    // A thumbnail cut earlier (while the track was open) stays.
    this.#o.db.db
      .update(tracks)
      .set({ thumbState: "failed" })
      .where(and(eq(tracks.id, trackId), ne(tracks.thumbState, "done")))
      .run();
    return "failed";
  }
}

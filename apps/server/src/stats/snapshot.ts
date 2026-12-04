// Heatmap background stills (design-8 Places, open decision U7): one full frame of a camera at a
// preset, cut by ffmpeg from a recent closed recording segment and cached as a JPEG under
// <data>/stats/snapshots/<camera>/<preset>.jpg (dirs 0700, files 0600) for SNAPSHOT_MAX_AGE_MS.
// The frame is taken at the best moment of the newest track seen at that preset (so the camera
// really was at the pose). Preset 0 ("unsaved pose") only has a still on a camera that never had
// presets: elsewhere its pose is unknown and a still would mislead. A still shows the scene only,
// never an identity. One ffmpeg at a time; concurrent requests for one key share the cut.
import { chmod, mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { cameraPresets, type Db, tracks } from "@doggodash/db";
import { CAMERA_ID_PATTERN } from "@doggodash/shared";
import { and, desc, eq, gte, isNull } from "drizzle-orm";
import { coveringSegment } from "../analytics/queries.js";
import { SEEK_END_MARGIN_MS } from "../analytics/thumbnails.js";
import type { Logger } from "../log.js";
import { type ClipRunner, spawnFfmpeg } from "../playback/clips.js";
import { segmentFilePath } from "../retention/pass.js";

/** A cached still is cut again after this long. */
export const SNAPSHOT_MAX_AGE_MS = 24 * 3_600_000;
/** A failed or impossible cut is not retried for this long. */
export const SNAPSHOT_MISS_TTL_MS = 10 * 60_000;
export const SNAPSHOT_TIMEOUT_MS = 15_000;
export const SNAPSHOT_HEIGHT = 360;
/** Only tracks this recent are tried (older footage is usually pruned). */
export const SNAPSHOT_LOOKBACK_MS = 14 * 24 * 3_600_000;
/** Tracks tried per cut (the newest first). */
export const SNAPSHOT_CANDIDATES = 20;

export interface SnapshotOptions {
  db: Db;
  log: Logger;
  now: () => number;
  /** <data_dir>/stats/snapshots */
  cacheDir: string;
  recordingsDir: string;
  ffmpeg: string;
  redact?: (text: string) => string;
  run?: ClipRunner;
  timeoutMs?: number;
  maxAgeMs?: number;
}

/** The cache directory under data_dir. */
export function snapshotCacheDir(dataDir: string): string {
  return join(dataDir, "stats", "snapshots");
}

/** ffmpeg arguments that write one full frame at `offsetMs`, scaled to SNAPSHOT_HEIGHT. */
export function snapshotArgs(input: string, offsetMs: number, output: string): string[] {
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
    `scale=-2:${SNAPSHOT_HEIGHT}`,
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

export class HeatSnapshots {
  readonly #o: Required<Omit<SnapshotOptions, "redact">> & { redact: (t: string) => string };
  readonly #inflight = new Map<string, Promise<string | null>>();
  readonly #missUntil = new Map<string, number>();
  readonly #cutAt = new Map<string, number>();
  #chain: Promise<unknown> = Promise.resolve();

  constructor(options: SnapshotOptions) {
    this.#o = {
      run: spawnFfmpeg,
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      maxAgeMs: SNAPSHOT_MAX_AGE_MS,
      redact: (t) => t,
      ...options,
    };
  }

  /** The cached file of camera x preset, or null when the key cannot name one. */
  file(cameraId: string, presetKey: number): string | null {
    if (!CAMERA_ID_PATTERN.test(cameraId) || !Number.isSafeInteger(presetKey) || presetKey < 0) {
      return null;
    }
    const root = resolve(this.#o.cacheDir);
    const abs = resolve(root, cameraId, `${presetKey}.jpg`);
    return abs.startsWith(root + sep) ? abs : null;
  }

  /** Path of a still of camera x preset (cut when missing or old), or null when there is none. */
  get(cameraId: string, presetKey: number): Promise<string | null> {
    const key = `${cameraId}/${presetKey}`;
    const running = this.#inflight.get(key);
    if (running) return running;
    const p = this.#get(cameraId, presetKey, key).finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, p);
    return p;
  }

  async #get(cameraId: string, presetKey: number, key: string): Promise<string | null> {
    const output = this.file(cameraId, presetKey);
    if (output === null) return null;
    const now = this.#o.now();
    const cached = (await stat(output).catch(() => null))?.isFile() === true;
    // Ages by the service clock; a still left by an earlier run counts from its first sight.
    if (cached && !this.#cutAt.has(key)) this.#cutAt.set(key, now);
    if (cached && now - (this.#cutAt.get(key) ?? now) < this.#o.maxAgeMs) return output;
    const fallback = cached ? output : null;
    if ((this.#missUntil.get(key) ?? 0) > now) return fallback;
    // One ffmpeg at a time across keys.
    const job = this.#chain.then(() => this.#cut(cameraId, presetKey, output));
    this.#chain = job.catch(() => undefined);
    const ok = await job.catch(() => false);
    if (ok) {
      this.#missUntil.delete(key);
      this.#cutAt.set(key, this.#o.now());
      return output;
    }
    this.#missUntil.set(key, this.#o.now() + SNAPSHOT_MISS_TTL_MS);
    return fallback;
  }

  /** Whether preset 0 is a real pose: the camera never had a saved preset. */
  #fixedCamera(cameraId: string): boolean {
    return (
      this.#o.db
        .select({ id: cameraPresets.id })
        .from(cameraPresets)
        .where(eq(cameraPresets.cameraId, cameraId))
        .limit(1)
        .get() === undefined
    );
  }

  async #cut(cameraId: string, presetKey: number, output: string): Promise<boolean> {
    const { db } = this.#o;
    if (presetKey === 0 && !this.#fixedCamera(cameraId)) return false;
    if (presetKey > 0) {
      const preset = db
        .select({ id: cameraPresets.id })
        .from(cameraPresets)
        .where(and(eq(cameraPresets.id, presetKey), eq(cameraPresets.cameraId, cameraId)))
        .get();
      if (!preset) return false;
    }
    const candidates = db
      .select({ bestTsMs: tracks.bestTsMs })
      .from(tracks)
      .where(
        and(
          eq(tracks.cameraId, cameraId),
          gte(tracks.startMs, this.#o.now() - SNAPSHOT_LOOKBACK_MS),
          presetKey === 0 ? isNull(tracks.presetId) : eq(tracks.presetId, presetKey),
        ),
      )
      .orderBy(desc(tracks.startMs))
      .limit(SNAPSHOT_CANDIDATES)
      .all();
    for (const c of candidates) {
      const segment = coveringSegment(db, cameraId, c.bestTsMs);
      if (!segment) continue;
      const input = segmentFilePath(this.#o.recordingsDir, segment.path);
      if (input === null) continue;
      const maxOffset = Math.max(
        0,
        Math.min(segment.endMs - segment.startMs, segment.durationMs) - SEEK_END_MARGIN_MS,
      );
      const offsetMs = Math.min(Math.max(0, c.bestTsMs - segment.startMs), maxOffset);
      const tmp = `${output}.tmp`;
      try {
        await mkdir(dirname(output), { recursive: true, mode: 0o700 });
        await this.#o.run(
          this.#o.ffmpeg,
          snapshotArgs(input, offsetMs, tmp),
          AbortSignal.timeout(this.#o.timeoutMs),
        );
        await chmod(tmp, 0o600);
        await rename(tmp, output);
        return true;
      } catch (err) {
        await unlink(tmp).catch(() => undefined);
        this.#o.log.warn(
          {
            cameraId,
            presetKey,
            segmentId: segment.id,
            err: this.#o.redact(err instanceof Error ? err.message : String(err)),
          },
          "could not cut a heatmap still",
        );
        return false;
      }
    }
    return false;
  }
}

// Identity prune (design-4), run by the analytics prune (analytics/prune.ts).
// - track_embeddings older than sampleRetentionDays go in batches, EXCEPT labelled ones (a
//   crop_labels row: ground truth, kept forever), those of tracks with a correction and those
//   inside an identity span covering their camera (needed for evaluation). The row goes first
//   (the guard repeated in the DELETE), then the crop files of the rows it removed: a label saved
//   meanwhile never loses its image, and a crash leaves only an orphan file for the sweep.
// - Track retention must keep tracks that are ground truth: trackPruneGuard is the exclusion the
//   analytics track prune adds, and unlinkTrackCrops removes a pruned track's crop files before
//   the row (its embeddings cascade).
// - Crop files without a row (older than a day) are swept at most once a day, empty day dirs
//   older than yesterday removed.
import { readdir, rmdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type DbHandle, tracks } from "@doggodash/db";
import { CROP_PATH_PATTERN } from "@doggodash/shared";
import { type SQL, sql } from "drizzle-orm";
import type { Logger } from "../log.js";
import { DAY_MS, utcDay } from "../retention/usage.js";

/** Rows per DELETE; the event loop gets a turn between batches. */
export const IDENTITY_PRUNE_BATCH = 2000;
/** An unreferenced crop file is left alone this long (the daemon writes the file first). */
export const ORPHAN_CROP_MIN_AGE_MS = DAY_MS;
/** The orphan sweep walks the crops dir at most this often. */
export const ORPHAN_SWEEP_INTERVAL_MS = DAY_MS;

const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;
const CAMERA_DIR = /^[A-Za-z0-9_-]+$/;
const CROP_FILE = /^[0-9a-f-]{36}\.jpg$/;

export interface IdentityPruneInput {
  db: DbHandle;
  cropsDir: string;
  nowMs: number;
  /** Embeddings follow the per-second samples. */
  sampleRetentionDays: number;
  log: Logger;
  batchSize?: number;
  /** Sweep orphan crop files now, whenever the last sweep was (tests). */
  forceSweep?: boolean;
}

export interface IdentityPruneResult {
  embeddings: number;
  /** Crop files without a row that were unlinked (0 when the sweep did not run). */
  orphanCrops: number;
  cropDirsRemoved: number;
}

/** When each crops dir was last swept (the prune itself keeps no other state). */
const lastSweepMs = new Map<string, number>();

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The guard the analytics track prune adds (SQL over `tracks`): true when the track may go.
 * A track stays while it has a labelled embedding (crop_labels would refuse the cascade), a
 * correction, or lies (partly) in an identity span covering its camera.
 */
export function trackPruneGuard(): SQL {
  return sql`NOT EXISTS (
      SELECT 1 FROM track_embeddings e JOIN crop_labels l ON l.embedding_id = e.id
      WHERE e.track_id = ${tracks.id})
    AND NOT EXISTS (
      SELECT 1 FROM track_identities ti
      WHERE ti.track_id = ${tracks.id} AND ti.correction IS NOT NULL)
    AND NOT EXISTS (
      SELECT 1 FROM identity_spans s
      WHERE (s.camera_id IS NULL OR s.camera_id = ${tracks.cameraId})
        AND s.start_ms <= coalesce(${tracks.endMs}, ${tracks.lastSeenMs})
        AND s.end_ms >= ${tracks.startMs})`;
}

/** The absolute file of a stored crop path, or null when it is not one of ours. */
export function cropFile(cropsDir: string, rel: string): string | null {
  return CROP_PATH_PATTERN.test(rel) ? join(cropsDir, rel) : null;
}

/** Unlink a crop file; true when it is gone (or never was ours to delete). */
async function unlinkCrop(cropsDir: string, rel: string | null, log: Logger): Promise<boolean> {
  if (rel === null) return true;
  const abs = cropFile(cropsDir, rel);
  if (abs === null) return true;
  try {
    await unlink(abs);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true;
    log.warn({ code, path: rel }, "could not delete identity crop");
    return false;
  }
}

/**
 * Unlink the crop files of tracks about to be deleted (their embeddings cascade). Returns the
 * ids whose files are all gone; a track with a file that could not be deleted stays for now.
 */
export async function unlinkTrackCrops(
  handle: DbHandle,
  cropsDir: string,
  trackIds: readonly number[],
  log: Logger,
): Promise<number[]> {
  if (trackIds.length === 0) return [];
  const rows = handle.sqlite
    .prepare(
      `SELECT track_id AS trackId, crop_path AS cropPath FROM track_embeddings
       WHERE crop_path IS NOT NULL AND track_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(trackIds)) as { trackId: number; cropPath: string }[];
  const failed = new Set<number>();
  for (const row of rows) {
    if (!(await unlinkCrop(cropsDir, row.cropPath, log))) failed.add(row.trackId);
  }
  return trackIds.filter((id) => !failed.has(id));
}

/**
 * The embeddings the prune keeps (SQL over the embeddings table `t`): labelled, of a corrected
 * track, or inside an identity span covering their camera.
 */
function embeddingPruneGuard(t: string): string {
  return `NOT EXISTS (SELECT 1 FROM crop_labels l WHERE l.embedding_id = ${t}.id)
       AND NOT EXISTS (SELECT 1 FROM track_identities ti
                       WHERE ti.track_id = ${t}.track_id AND ti.correction IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM identity_spans s
                       WHERE (s.camera_id IS NULL OR s.camera_id = ${t}.camera_id)
                         AND ${t}.ts_ms >= s.start_ms AND ${t}.ts_ms <= s.end_ms)`;
}

/**
 * Old, unprotected embeddings: the row first (the full guard repeated in the DELETE), then the
 * crop files of the rows it actually removed. A label, correction or span saved while the
 * prune runs therefore never leaves a kept row without its image; a crash or a failed unlink
 * leaves an orphan file for the daily sweep instead.
 */
async function pruneEmbeddings(input: IdentityPruneInput, batch: number): Promise<number> {
  const { sqlite } = input.db;
  const cutoffMs = input.nowMs - input.sampleRetentionDays * DAY_MS;
  const select = sqlite.prepare(
    `SELECT e.id AS id FROM track_embeddings e
     WHERE e.ts_ms < ? AND e.id > ? AND ${embeddingPruneGuard("e")}
     ORDER BY e.id LIMIT ?`,
  );
  const remove = sqlite.prepare(
    `DELETE FROM track_embeddings WHERE id IN (SELECT value FROM json_each(?))
       AND ${embeddingPruneGuard("track_embeddings")}
     RETURNING crop_path AS cropPath`,
  );
  let removed = 0;
  let afterId = 0;
  for (;;) {
    const rows = select.all(cutoffMs, afterId, batch) as { id: number }[];
    const last = rows.at(-1);
    if (!last) return removed;
    afterId = last.id;
    const gone = remove.all(JSON.stringify(rows.map((r) => r.id))) as {
      cropPath: string | null;
    }[];
    removed += gone.length;
    for (const row of gone) await unlinkCrop(input.cropsDir, row.cropPath, input.log);
    if (rows.length < batch) return removed;
    await tick();
  }
}

async function dirEntries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Crop files no row references (older than ORPHAN_CROP_MIN_AGE_MS), then empty day dirs older
 * than yesterday (UTC). Only names the daemon writes are touched.
 */
export async function sweepOrphanCrops(
  handle: DbHandle,
  cropsDir: string,
  nowMs: number,
  log: Logger,
): Promise<{ orphanCrops: number; cropDirsRemoved: number }> {
  const keepDirsFrom = utcDay(nowMs - DAY_MS);
  const known = handle.sqlite.prepare(
    `SELECT crop_path AS cropPath FROM track_embeddings
     WHERE camera_id = ? AND ts_ms >= ? AND ts_ms < ? AND crop_path IS NOT NULL`,
  );
  let orphanCrops = 0;
  let cropDirsRemoved = 0;
  for (const camera of await dirEntries(cropsDir)) {
    if (!camera.isDirectory() || !CAMERA_DIR.test(camera.name)) continue;
    const cameraDir = join(cropsDir, camera.name);
    for (const day of await dirEntries(cameraDir)) {
      if (!day.isDirectory() || !DAY_DIR.test(day.name)) continue;
      const dayDir = join(cameraDir, day.name);
      const dayStart = Date.parse(`${day.name}T00:00:00Z`);
      if (Number.isNaN(dayStart)) continue;
      // The dir is the UTC day of the embedding's ts: rows of that day (a day of slack).
      const referenced = new Set(
        (
          known.all(camera.name, dayStart - DAY_MS, dayStart + 2 * DAY_MS) as {
            cropPath: string;
          }[]
        ).map((row) => row.cropPath),
      );
      const entries = await dirEntries(dayDir);
      let left = entries.length;
      for (const entry of entries) {
        const name = entry.name;
        const path = join(dayDir, name);
        const junk = name.endsWith(".tmp") || name === ".DS_Store";
        if (!entry.isFile() || (!junk && !CROP_FILE.test(name))) continue;
        if (!junk && referenced.has(`${camera.name}/${day.name}/${name}`)) continue;
        try {
          if (nowMs - (await stat(path)).mtimeMs < ORPHAN_CROP_MIN_AGE_MS) continue;
          await unlink(path);
          left -= 1;
          if (!junk) orphanCrops += 1;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "ENOENT") log.warn({ code }, "could not delete an orphan identity crop");
        }
      }
      if (left === 0 && day.name < keepDirsFrom) {
        try {
          await rmdir(dayDir);
          cropDirsRemoved += 1;
        } catch {
          // Not empty after all, or already gone.
        }
      }
    }
  }
  return { orphanCrops, cropDirsRemoved };
}

/** One identity prune. Throws only for database errors; file trouble is logged and retried. */
export async function pruneIdentity(input: IdentityPruneInput): Promise<IdentityPruneResult> {
  const embeddings = await pruneEmbeddings(input, input.batchSize ?? IDENTITY_PRUNE_BATCH);
  let orphanCrops = 0;
  let cropDirsRemoved = 0;
  const last = lastSweepMs.get(input.cropsDir);
  if (input.forceSweep || last === undefined || input.nowMs - last >= ORPHAN_SWEEP_INTERVAL_MS) {
    lastSweepMs.set(input.cropsDir, input.nowMs);
    ({ orphanCrops, cropDirsRemoved } = await sweepOrphanCrops(
      input.db,
      input.cropsDir,
      input.nowMs,
      input.log,
    ));
  }
  return { embeddings, orphanCrops, cropDirsRemoved };
}

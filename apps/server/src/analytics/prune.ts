// Analytics prune (design-4 s16), hourly from the retention area: per-second track samples after
// sampleRetentionDays, thumbnails after eventRetentionDays (the row stays, thumb_state "none"),
// whole tracks after trackRetentionDays (thumbnail file first; samples and zone visits cascade),
// events_in after 14 days and coverage rows after trackRetentionDays. Then empty thumbnail day
// dirs. Files are unlinked before their rows change, so a crash leaves a row without a file
// (the thumbnail route answers 404), never an unreferenced file. Identity (phase 4): old
// embeddings and orphan crops go through identity/prune.ts, and a track that is identity ground
// truth (labelled crops, a correction, inside an identity span) outlives trackRetentionDays.
// Statistics (phase 5): `holdBackMs` keeps the raw rows of a day still waiting for its rollup
// rebuild (samples, tracks, coverage), every big-table delete is batched, and the cutoffs are
// recorded first as the pruned-through watermark (retention/stats-guard.ts) of the horizons.
// Retention (phase 6): motion spans go with trackRetentionDays, like coverage.
import { readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type DbHandle, eventsIn, tracks } from "@doggodash/db";
import type { AnalyticsSettings } from "@doggodash/shared";
import { and, asc, gt, inArray, isNotNull, lt, notInArray, or, sql } from "drizzle-orm";
import { pruneIdentity, trackPruneGuard, unlinkTrackCrops } from "../identity/prune.js";
import type { Logger } from "../log.js";
import { batched } from "../retention/pass.js";
import { advancePrunedThrough, holdBackCutoff } from "../retention/stats-guard.js";
import { DAY_MS, utcDay } from "../retention/usage.js";
import { thumbnailFile } from "./thumbnails.js";

export const ANALYTICS_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** Envelope ids are kept this long for de-duplication of daemon replays. */
export const EVENTS_IN_KEEP_MS = 14 * DAY_MS;
/** Rows per DELETE; the event loop gets a turn between batches. */
export const PRUNE_BATCH = 2000;

const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;

export interface PruneInput {
  db: DbHandle;
  thumbnailsDir: string;
  /** Identity crops (serverDataPaths().cropsDir); without it embeddings and crops are left alone. */
  cropsDir?: string;
  nowMs: number;
  settings: Pick<
    AnalyticsSettings,
    "sampleRetentionDays" | "eventRetentionDays" | "trackRetentionDays" | "protectedClasses"
  >;
  log: Logger;
  batchSize?: number;
  /**
   * Start of the oldest local day waiting for a statistics rebuild (retention/stats-guard.ts):
   * the sample, track and coverage cutoffs never pass it. null/omitted: no hold-back.
   */
  holdBackMs?: number | null;
}

export interface PruneResult {
  samples: number;
  thumbnails: number;
  tracks: number;
  eventsIn: number;
  coverage: number;
  /** motion_spans rows deleted (phase 6). */
  motionSpans: number;
  dirsRemoved: number;
  /** Identity embeddings deleted (0 without a cropsDir). */
  embeddings: number;
  /** Unreferenced crop files swept (0 when the daily sweep did not run). */
  orphanCrops: number;
}

async function unlinkThumb(input: PruneInput, rel: string | null): Promise<boolean> {
  if (rel === null) return true;
  const abs = thumbnailFile(input.thumbnailsDir, rel);
  if (abs === null) return true; // never ours to delete; drop the reference
  try {
    await unlink(abs);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true;
    input.log.warn({ code, path: rel }, "could not delete thumbnail");
    return false;
  }
}

/** The end of a track for retention: its end, or its last sighting while open. */
const trackEnd = sql`coalesce(${tracks.endMs}, ${tracks.lastSeenMs})`;

/** Thumbnails of tracks that ended before the cutoff: file first, then the row reference. */
async function pruneThumbnails(input: PruneInput, batch: number, cutoffMs: number) {
  const { db } = input.db;
  let removed = 0;
  let afterId = 0;
  for (;;) {
    const rows = db
      .select({ id: tracks.id, thumbPath: tracks.thumbPath })
      .from(tracks)
      .where(and(isNotNull(tracks.thumbPath), lt(trackEnd, cutoffMs), gt(tracks.id, afterId)))
      .orderBy(asc(tracks.id))
      .limit(batch)
      .all();
    const last = rows.at(-1);
    if (!last) return removed;
    afterId = last.id;
    const ids: number[] = [];
    for (const row of rows) if (await unlinkThumb(input, row.thumbPath)) ids.push(row.id);
    if (ids.length > 0) {
      db.update(tracks)
        .set({ thumbPath: null, thumbState: "none" })
        .where(inArray(tracks.id, ids))
        .run();
    }
    removed += ids.length;
    if (rows.length < batch) return removed;
  }
}

/** Tracks that ended before the cutoff: thumbnail file first, then the row (cascades). */
async function pruneTracks(
  input: PruneInput,
  batch: number,
  cutoffMs: number,
  protectedCutoffMs: number,
) {
  const { db } = input.db;
  let removed = 0;
  let afterId = 0;
  for (;;) {
    const rows = db
      .select({ id: tracks.id, thumbPath: tracks.thumbPath })
      .from(tracks)
      .where(
        and(
          lt(trackEnd, cutoffMs),
          // Tracks of protected classes outlive the event retention too (they protect footage).
          or(
            notInArray(tracks.class, input.settings.protectedClasses),
            lt(trackEnd, protectedCutoffMs),
          ),
          gt(tracks.id, afterId),
          // Identity ground truth stays (labelled crops would also refuse the cascade).
          trackPruneGuard(),
        ),
      )
      .orderBy(asc(tracks.id))
      .limit(batch)
      .all();
    const last = rows.at(-1);
    if (!last) return removed;
    afterId = last.id;
    let ids: number[] = [];
    for (const row of rows) if (await unlinkThumb(input, row.thumbPath)) ids.push(row.id);
    // Crop files before the rows (the embeddings cascade with the track).
    if (input.cropsDir !== undefined) {
      ids = await unlinkTrackCrops(input.db, input.cropsDir, ids, input.log);
    }
    if (ids.length > 0) {
      // A label or correction may have arrived since the select: the guard is repeated.
      removed += db
        .delete(tracks)
        .where(and(inArray(tracks.id, ids), trackPruneGuard()))
        .run().changes;
    }
    if (rows.length < batch) return removed;
  }
}

/**
 * Remove empty <camera>/<YYYY-MM-DD> thumbnail dirs older than yesterday (UTC), and leftover
 * .tmp files of interrupted cuts in them.
 */
export async function removeEmptyThumbnailDirs(
  thumbnailsDir: string,
  nowMs: number,
): Promise<number> {
  const keepFrom = utcDay(nowMs - DAY_MS);
  const dirs = async (path: string) => {
    try {
      return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory());
    } catch {
      return [];
    }
  };
  let removed = 0;
  for (const camera of await dirs(thumbnailsDir)) {
    const cameraDir = join(thumbnailsDir, camera.name);
    for (const day of await dirs(cameraDir)) {
      if (!DAY_DIR.test(day.name) || day.name >= keepFrom) continue;
      const dayDir = join(cameraDir, day.name);
      try {
        const entries = await readdir(dayDir);
        const junk = entries.filter((e) => e.endsWith(".tmp") || e === ".DS_Store");
        if (junk.length !== entries.length) continue;
        for (const name of junk) await unlink(join(dayDir, name));
        await rmdir(dayDir);
        removed += 1;
      } catch {
        // Not empty after all, or already gone.
      }
    }
  }
  return removed;
}

/** One prune run. Throws only for database errors; file trouble is logged and retried later. */
export async function pruneAnalytics(input: PruneInput): Promise<PruneResult> {
  const { nowMs, settings } = input;
  const { db, sqlite } = input.db;
  const batch = input.batchSize ?? PRUNE_BATCH;

  const holdBack = input.holdBackMs ?? null;
  const sampleCutoff = holdBackCutoff(nowMs - settings.sampleRetentionDays * DAY_MS, holdBack);
  const trackCutoff = holdBackCutoff(nowMs - settings.trackRetentionDays * DAY_MS, holdBack);
  // Statistics (review F1): record what is about to go before it goes, so a later rebuild never
  // trusts a pruned range, also after retention was raised again.
  advancePrunedThrough(
    db,
    { samples: sampleCutoff, tracks: trackCutoff, analysed: trackCutoff },
    nowMs,
  );
  // Embeddings first: what they leave is what the track prune may cascade.
  const identity =
    input.cropsDir === undefined
      ? { embeddings: 0, orphanCrops: 0 }
      : await pruneIdentity({
          db: input.db,
          cropsDir: input.cropsDir,
          nowMs,
          sampleRetentionDays: settings.sampleRetentionDays,
          log: input.log,
          batchSize: batch,
        });
  const deleteSamples = sqlite.prepare(
    "DELETE FROM track_samples WHERE id IN (SELECT id FROM track_samples WHERE ts_ms < ? LIMIT ?)",
  );
  const samples = await batched(batch, () => deleteSamples.run(sampleCutoff, batch).changes);

  const thumbnails = await pruneThumbnails(
    input,
    batch,
    nowMs - settings.eventRetentionDays * DAY_MS,
  );
  const trackCount = await pruneTracks(
    input,
    batch,
    trackCutoff,
    Math.min(trackCutoff, nowMs - settings.eventRetentionDays * DAY_MS),
  );

  const eventsInCount = db
    .delete(eventsIn)
    .where(lt(eventsIn.receivedMs, nowMs - EVENTS_IN_KEEP_MS))
    .run().changes;
  const deleteCoverage = sqlite.prepare(
    "DELETE FROM analytics_coverage WHERE id IN (SELECT id FROM analytics_coverage WHERE end_ms < ? LIMIT ?)",
  );
  const coverage = await batched(batch, () => deleteCoverage.run(trackCutoff, batch).changes);
  const deleteMotion = sqlite.prepare(
    // motion_spans_start serves the scan; a span ends after it starts.
    `DELETE FROM motion_spans WHERE id IN (
       SELECT id FROM motion_spans WHERE start_ms < @cutoff AND end_ms < @cutoff LIMIT @batch)`,
  );
  const motionSpans = await batched(
    batch,
    () => deleteMotion.run({ cutoff: trackCutoff, batch }).changes,
  );
  const dirsRemoved = await removeEmptyThumbnailDirs(input.thumbnailsDir, nowMs);

  const result: PruneResult = {
    samples,
    thumbnails,
    tracks: trackCount,
    eventsIn: eventsInCount,
    coverage,
    motionSpans,
    dirsRemoved,
    embeddings: identity.embeddings,
    orphanCrops: identity.orphanCrops,
  };
  const changed = samples + thumbnails + trackCount + eventsInCount + coverage + motionSpans;
  if (changed + identity.embeddings + identity.orphanCrops > 0) {
    input.log.info(result, "analytics prune");
  }
  return result;
}

// One retention pass (design-2): age deletion, then the free-space guard, oldest first in batches,
// never a file a recorder is writing. Each file is unlinked before its row is deleted, so a crash
// in between leaves a row without a file (playback skips it, the next pass drops it), never an
// unindexed file. Then empty day dirs, old stream_health rows (batched), one audit row, incremental
// vacuum.
// Phase 6 (docs/phase6-design.md section 1): with `tiers` the age cutoff is per camera
// (continuousDays) and a mode keeps segments of a high enough activity rank for modeDays; the
// guard deletes by (rank, end_ms, id) instead of (end_ms, id). Without `tiers` (and with the
// default retention settings) both behave exactly as before. Segments a clip export reads
// (`inUse`) are skipped like open recorder files.
import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { auditLog, type DbHandle, recordingSegments } from "@doggodash/db";
import type { Settings } from "@doggodash/shared";
import { retentionModeRank } from "@doggodash/shared";
import { and, asc, eq, gt, inArray, lt, or } from "drizzle-orm";
import type { Logger } from "../log.js";
import { QUARANTINE_DIR } from "../recorder/dirs.js";
import type { TierRanker } from "./tiers.js";
import {
  DAY_MS,
  freeThresholdBytes,
  GIB,
  type StatfsFn,
  utcDay,
  type VolumeSpace,
} from "./usage.js";

export const BATCH_SIZE = 200;
/** Once triggered, the guard frees this much more than the threshold, so it does not flap. */
export const HYSTERESIS_BYTES = 10 * GIB;
/** stream_health heartbeats older than this are deleted (design-2). */
export const HEALTH_KEEP_MS = 90 * DAY_MS;
/** Pages returned to the filesystem per pass (auto_vacuum=INCREMENTAL). */
export const VACUUM_PAGES = 500;
/** Rows per DELETE of the batched table prunes (stream_health here, analytics and audio rows). */
export const DELETE_BATCH = 2000;
/** The guard never deletes footage newer than this unless the caller says otherwise. */
export const GUARD_MIN_AGE_MS = DAY_MS;
export const AUDIT_ACTION = "retention.pass";

const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Run `step` (one DELETE of at most `batchSize` rows, returns the rows affected) until a batch
 * comes back short; the event loop gets a turn between batches. Returns the rows deleted.
 */
export async function batched(batchSize: number, step: () => number): Promise<number> {
  let total = 0;
  for (;;) {
    const n = step();
    total += n;
    if (n < batchSize) return total;
    await tick();
  }
}

/** What retention needs to know about a segment row. */
export interface SegmentRef {
  id: number;
  cameraId: string;
  /** Relative to the recordings dir. */
  path: string;
  startMs: number;
  endMs: number;
  bytes: number;
  retainUntilMs: number | null;
}

/**
 * Which segments age deletion keeps past retention_days. Phase 1 honours retain_until_ms only;
 * phase 2 plugs event-based protection in here. The free-space guard ignores protection.
 */
export interface RetentionPolicy {
  isProtected(segment: SegmentRef, nowMs: number): boolean;
}

export const retainUntilPolicy: RetentionPolicy = {
  isProtected: (segment, nowMs) => segment.retainUntilMs !== null && segment.retainUntilMs > nowMs,
};

export interface PassInput {
  db: DbHandle;
  recordingsDir: string;
  nowMs: number;
  settings: Pick<Settings, "retentionDays" | "minFreeGib" | "minFreePercent">;
  /** Absolute paths of the files ffmpeg is writing (never deleted). */
  openFiles: ReadonlySet<string>;
  statfs: StatfsFn;
  policy?: RetentionPolicy;
  /** Phase 6 tiers of this pass (per-camera profiles, guard order); omitted: pre-phase-6. */
  tiers?: TierRanker;
  /**
   * Segment ids a clip export reads (never deleted). A function is asked again for every row,
   * right before its file is unlinked: exports queued while the pass waits on the disk count too.
   */
  inUse?: ReadonlySet<number> | (() => ReadonlySet<number>);
  hysteresisBytes?: number;
  /** Free-space guard floor: footage that ended within this long is never deleted by it. */
  guardMinAgeMs?: number;
  batchSize?: number;
  /** Rows per stream_health DELETE (default DELETE_BATCH). */
  healthBatchSize?: number;
  log: Logger;
}

/** ok: enough free space; freed: the guard deleted footage and reached its target; short: it ran
 * out of footage it may delete (older than the floor) first; impossible: the threshold exceeds
 * the whole volume, nothing was deleted; unknown: statfs failed. */
export type GuardOutcome = "ok" | "freed" | "short" | "impossible" | "unknown";

export interface PassResult {
  atMs: number;
  ageDeleted: number;
  guardDeleted: number;
  /** Guard deletions of footage that retention_days would still have kept. */
  guardDeletedYoung: number;
  freedBytes: number;
  /** Files that could not be unlinked (their rows stay for the next pass). */
  failed: number;
  /** Rows skipped because ffmpeg is writing the file. */
  skippedOpen: number;
  /** Rows skipped because a clip export reads them. */
  skippedInUse: number;
  /** Highest tier rank the guard deleted from (null: it deleted nothing, or no tiers). */
  guardTier: number | null;
  guard: GuardOutcome;
  /** Volume after the pass (null when statfs failed). */
  space: VolumeSpace | null;
  thresholdBytes: number | null;
  dirsRemoved: number;
  healthRowsDeleted: number;
}

interface Cursor {
  endMs: number;
  id: number;
}

/** Oldest first by (end_ms, id), keyset-paginated so skipped rows never stall the loop. */
const SEGMENT_COLUMNS = {
  id: recordingSegments.id,
  cameraId: recordingSegments.cameraId,
  path: recordingSegments.path,
  startMs: recordingSegments.startMs,
  endMs: recordingSegments.endMs,
  bytes: recordingSegments.bytes,
  retainUntilMs: recordingSegments.retainUntilMs,
};

function nextBatch(
  input: PassInput,
  endBeforeMs: number | null,
  after: Cursor | null,
  limit: number,
): SegmentRef[] {
  const s = recordingSegments;
  return input.db.db
    .select(SEGMENT_COLUMNS)
    .from(s)
    .where(
      and(
        endBeforeMs === null ? undefined : lt(s.endMs, endBeforeMs),
        after === null
          ? undefined
          : or(gt(s.endMs, after.endMs), and(eq(s.endMs, after.endMs), gt(s.id, after.id))),
      ),
    )
    .orderBy(asc(s.endMs), asc(s.id))
    .limit(limit)
    .all();
}

/** Absolute path of a row's file, or null if the stored path would leave the recordings dir. */
export function segmentFilePath(recordingsDir: string, rel: string): string | null {
  const root = resolve(recordingsDir);
  const abs = resolve(root, rel);
  if (!abs.startsWith(root + sep)) return null;
  // <recordings>/_quarantine holds files the indexer could not read: never retention's to delete.
  if (abs.slice(root.length + 1).split(sep)[0] === QUARANTINE_DIR) return null;
  return abs;
}

const IN_USE = "in_use";

type RemoveOutcome = { removed: true; freed: number } | { removed: false; reason: string };

/**
 * Unlink one segment file; a file that is already gone counts as removed. `keep` is checked
 * after the lstat, right before the unlink (null: go ahead).
 */
async function removeFile(abs: string, keep: () => string | null): Promise<RemoveOutcome> {
  let size = 0;
  try {
    size = (await lstat(abs)).size;
    const reason = keep();
    if (reason !== null) return { removed: false, reason };
    await unlink(abs);
    return { removed: true, freed: size };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { removed: true, freed: 0 };
    return { removed: false, reason: code ?? "error" };
  }
}

class Deleter {
  freedBytes = 0;
  failed = 0;
  skippedOpen = 0;
  skippedInUse = 0;
  readonly #input: PassInput;
  readonly #open: ReadonlySet<string>;
  readonly #inUse: () => ReadonlySet<number>;

  constructor(input: PassInput) {
    this.#input = input;
    this.#open = new Set([...input.openFiles].map((p) => resolve(p)));
    const inUse = input.inUse ?? new Set<number>();
    this.#inUse = typeof inUse === "function" ? inUse : () => inUse;
  }

  /** Remove the file of `row`; returns the bytes freed, or null when the row must stay. */
  async file(row: SegmentRef): Promise<number | null> {
    if (this.#inUse().has(row.id)) {
      this.skippedInUse += 1;
      return null;
    }
    const abs = segmentFilePath(this.#input.recordingsDir, row.path);
    if (abs === null) {
      this.failed += 1;
      this.#input.log.warn({ segmentId: row.id }, "segment path outside the recordings dir");
      return null;
    }
    if (this.#open.has(abs)) {
      this.skippedOpen += 1;
      return null;
    }
    // Asked again after the lstat: an export may have been queued while it waited.
    const outcome = await removeFile(abs, () => (this.#inUse().has(row.id) ? IN_USE : null));
    if (!outcome.removed && outcome.reason === IN_USE) {
      this.skippedInUse += 1;
      return null;
    }
    if (!outcome.removed) {
      this.failed += 1;
      this.#input.log.warn(
        { segmentId: row.id, code: outcome.reason },
        "could not delete segment file",
      );
      return null;
    }
    this.freedBytes += outcome.freed;
    return outcome.freed;
  }

  rows(ids: number[]): void {
    if (ids.length === 0) return;
    this.#input.db.db.delete(recordingSegments).where(inArray(recordingSegments.id, ids)).run();
  }
}

/** Before this a segment of the camera is past its continuousDays (retention_days). */
function continuousCutoff(input: PassInput, cameraId: string): number {
  const days = input.tiers?.profile(cameraId).continuousDays ?? input.settings.retentionDays;
  return input.nowMs - days * DAY_MS;
}

/** The earliest-ending segment any camera may lose to age (the scan's bound). */
function ageScanCutoff(input: PassInput): number {
  const tiers = input.tiers;
  if (tiers === undefined) return input.nowMs - input.settings.retentionDays * DAY_MS;
  const profiles = [tiers.settings.default, ...Object.values(tiers.settings.cameras)];
  return input.nowMs - Math.min(...profiles.map((p) => p.continuousDays)) * DAY_MS;
}

/**
 * Rows the mode keeps past continuousDays: younger than modeDays with an activity rank at least
 * the mode's (all 0, motion 1, active_objects 2).
 */
function keptByMode(input: PassInput, rows: readonly SegmentRef[]): Set<number> {
  const tiers = input.tiers;
  const kept = new Set<number>();
  if (tiers === undefined) return kept;
  const candidates = rows.filter((row) => {
    const profile = tiers.profile(row.cameraId);
    return (
      profile.modeDays > profile.continuousDays &&
      row.endMs >= input.nowMs - profile.modeDays * DAY_MS
    );
  });
  const ranks = tiers.activityRanks(candidates);
  for (const row of candidates) {
    const rank = ranks.get(row.id) ?? 1;
    if (rank >= retentionModeRank(tiers.profile(row.cameraId).mode)) kept.add(row.id);
  }
  return kept;
}

/**
 * Age deletion: segments past their camera's continuousDays (retention_days) that no policy
 * protects (dog, pinned) and the mode does not keep.
 */
async function deleteExpired(input: PassInput, deleter: Deleter) {
  const policy = input.policy ?? retainUntilPolicy;
  const batchSize = input.batchSize ?? BATCH_SIZE;
  let deleted = 0;
  let cursor: Cursor | null = null;
  const scanCutoff = ageScanCutoff(input);
  for (;;) {
    const rows = nextBatch(input, scanCutoff, cursor, batchSize);
    const last = rows.at(-1);
    if (!last) break;
    cursor = { endMs: last.endMs, id: last.id };
    const expired = rows.filter(
      (row) =>
        row.endMs < continuousCutoff(input, row.cameraId) && !policy.isProtected(row, input.nowMs),
    );
    const kept = keptByMode(input, expired);
    const ids: number[] = [];
    for (const row of expired) {
      if (kept.has(row.id)) continue;
      if ((await deleter.file(row)) !== null) ids.push(row.id);
    }
    deleter.rows(ids);
    deleted += ids.length;
    if (rows.length < batchSize) break;
  }
  return deleted;
}

/** Guard candidates in deletion order, one batch per call; `more` false: the last batch. */
type GuardSource = () => Promise<{ rows: (SegmentRef & { rank: number | null })[]; more: boolean }>;

/** Pre-phase-6 order: oldest first by (end_ms, id), keyset-paginated. */
function endOrderSource(input: PassInput, floorMs: number, batchSize: number): GuardSource {
  let cursor: Cursor | null = null;
  return async () => {
    const rows = nextBatch(input, floorMs, cursor, batchSize);
    const last = rows.at(-1);
    if (last) cursor = { endMs: last.endMs, id: last.id };
    return { rows: rows.map((row) => ({ ...row, rank: null })), more: rows.length >= batchSize };
  };
}

/** Phase 6 order: (rank, end_ms, id), ranked once (in yielding chunks) when the guard starts. */
function rankOrderSource(
  input: PassInput,
  tiers: TierRanker,
  floorMs: number,
  batchSize: number,
): GuardSource {
  let order: { id: number; rank: number }[] | null = null;
  let at = 0;
  return async () => {
    order ??= await tiers.guardOrder(floorMs);
    const slice = order.slice(at, at + batchSize);
    at += slice.length;
    const more = at < order.length;
    if (slice.length === 0) return { rows: [], more };
    const rows = input.db.db
      .select(SEGMENT_COLUMNS)
      .from(recordingSegments)
      .where(
        inArray(
          recordingSegments.id,
          slice.map((r) => r.id),
        ),
      )
      .all();
    const byId = new Map(rows.map((row) => [row.id, row]));
    // A row deleted since the ranking is simply gone.
    const found = slice.flatMap(({ id, rank }) => {
      const row = byId.get(id);
      return row === undefined ? [] : [{ ...row, rank }];
    });
    return { rows: found, more };
  };
}

/**
 * Free-space guard: below max(min_free_gib, min_free_percent) free, delete segments of every
 * camera (oldest first; with tiers lowest rank first, then oldest), whatever their retention age
 * or protection, until free >= threshold + hysteresis,
 * but never footage newer than the floor (guardMinAgeMs): then it stops with "short". A threshold
 * above the volume's total size can never be met and deletes nothing ("impossible"). Progress
 * is the larger of statfs and (free at the start + bytes unlinked), so space a snapshot still
 * holds does not make it delete everything.
 */
async function guardFreeSpace(input: PassInput, deleter: Deleter) {
  const batchSize = input.batchSize ?? BATCH_SIZE;
  const result = {
    outcome: "unknown" as GuardOutcome,
    deleted: 0,
    deletedYoung: 0,
    thresholdBytes: null as number | null,
    tier: null as number | null,
  };
  let space: VolumeSpace;
  try {
    space = await input.statfs(input.recordingsDir);
  } catch (err) {
    input.log.warn({ code: (err as NodeJS.ErrnoException).code }, "cannot read free space");
    return result;
  }
  const threshold = freeThresholdBytes(input.settings, space.totalBytes);
  result.thresholdBytes = threshold;
  if (space.freeBytes >= threshold) {
    result.outcome = "ok";
    return result;
  }
  if (threshold > space.totalBytes) {
    result.outcome = "impossible";
    input.log.warn(
      { threshold, totalBytes: space.totalBytes },
      "free-space threshold exceeds the volume size; ignoring it (lower min_free_gib/percent)",
    );
    return result;
  }
  const target = Math.min(
    threshold + (input.hysteresisBytes ?? HYSTERESIS_BYTES),
    space.totalBytes,
  );
  const floorMs = input.nowMs - (input.guardMinAgeMs ?? GUARD_MIN_AGE_MS);
  const startFree = space.freeBytes;
  let freed = 0;
  let measuredFree = space.freeBytes;
  const reached = () => Math.max(startFree + freed, measuredFree) >= target;
  input.log.warn({ freeBytes: space.freeBytes, threshold }, "free space low; deleting oldest");

  const source =
    input.tiers === undefined
      ? endOrderSource(input, floorMs, batchSize)
      : rankOrderSource(input, input.tiers, floorMs, batchSize);
  while (!reached()) {
    const { rows, more } = await source();
    if (rows.length === 0 && !more) break;
    const ids: number[] = [];
    for (const row of rows) {
      if (reached()) break;
      const bytes = await deleter.file(row);
      if (bytes === null) continue;
      ids.push(row.id);
      freed += bytes;
      if (row.endMs >= continuousCutoff(input, row.cameraId)) result.deletedYoung += 1;
      if (row.rank !== null) result.tier = Math.max(result.tier ?? 0, row.rank);
    }
    deleter.rows(ids);
    result.deleted += ids.length;
    if (reached() || !more) break;
    try {
      measuredFree = (await input.statfs(input.recordingsDir)).freeBytes;
    } catch {
      // Keep going on the estimate.
    }
  }
  result.outcome = reached() ? "freed" : "short";
  return result;
}

/**
 * Remove empty <camera>/<YYYY-MM-DD> dirs older than yesterday (UTC). Today's and tomorrow's dirs
 * are made ahead by the recorder (ffmpeg's segment muxer does not create them) and yesterday's may
 * still receive the segment that straddles midnight, so those always stay. A lone .DS_Store does
 * not keep a dir alive.
 */
export async function removeEmptyDayDirs(recordingsDir: string, nowMs: number): Promise<number> {
  const keepFrom = utcDay(nowMs - DAY_MS);
  let removed = 0;
  const dirs = async (path: string) => {
    try {
      return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory());
    } catch {
      return [];
    }
  };
  for (const camera of await dirs(recordingsDir)) {
    if (camera.name.startsWith("_") || camera.name.startsWith(".")) continue;
    const cameraDir = join(recordingsDir, camera.name);
    for (const day of await dirs(cameraDir)) {
      if (!DAY_DIR.test(day.name) || day.name >= keepFrom) continue;
      const dayDir = join(cameraDir, day.name);
      try {
        const entries = await readdir(dayDir);
        if (entries.some((e) => e !== ".DS_Store")) continue;
        if (entries.length > 0) await unlink(join(dayDir, ".DS_Store"));
        await rmdir(dayDir);
        removed += 1;
      } catch {
        // Not empty after all, or already gone.
      }
    }
  }
  return removed;
}

/** Run one pass. Throws only for database errors; file trouble is counted and logged. */
export async function runRetentionPass(input: PassInput): Promise<PassResult> {
  const { nowMs } = input;
  const deleter = new Deleter(input);

  const ageDeleted = await deleteExpired(input, deleter);
  const guard = await guardFreeSpace(input, deleter);
  const dirsRemoved = await removeEmptyDayDirs(input.recordingsDir, nowMs);

  let space: VolumeSpace | null = null;
  try {
    space = await input.statfs(input.recordingsDir);
  } catch {
    space = null;
  }

  const { db, sqlite } = input.db;
  // Batched: 2 cameras x 2 streams x 1440 rows a day, and the first pass after an upgrade or a
  // long downtime can have months of them.
  const healthBatch = input.healthBatchSize ?? DELETE_BATCH;
  const deleteHealth = sqlite.prepare(
    `DELETE FROM stream_health WHERE rowid IN (
       SELECT rowid FROM stream_health WHERE minute_ms < ? LIMIT ?)`,
  );
  const healthCutoff = nowMs - HEALTH_KEEP_MS;
  const healthRowsDeleted = await batched(
    healthBatch,
    () => deleteHealth.run(healthCutoff, healthBatch).changes,
  );

  const result: PassResult = {
    atMs: nowMs,
    ageDeleted,
    guardDeleted: guard.deleted,
    guardDeletedYoung: guard.deletedYoung,
    freedBytes: deleter.freedBytes,
    failed: deleter.failed,
    skippedOpen: deleter.skippedOpen,
    skippedInUse: deleter.skippedInUse,
    guardTier: guard.tier,
    guard: guard.outcome,
    space,
    thresholdBytes: guard.thresholdBytes,
    dirsRemoved,
    healthRowsDeleted,
  };

  // One audit row per pass that did (or failed to do) something, not one per file.
  if (
    ageDeleted + guard.deleted > 0 ||
    deleter.failed > 0 ||
    guard.outcome === "short" ||
    guard.outcome === "impossible"
  ) {
    db.insert(auditLog)
      .values({
        tsMs: nowMs,
        actor: "system",
        action: AUDIT_ACTION,
        detail: JSON.stringify({
          ageDeleted,
          guardDeleted: guard.deleted,
          guardDeletedYoung: guard.deletedYoung,
          freedBytes: deleter.freedBytes,
          failed: deleter.failed,
          guard: guard.outcome,
          ...(guard.tier === null ? {} : { guardTier: guard.tier }),
          freeBytes: space?.freeBytes ?? null,
          thresholdBytes: guard.thresholdBytes,
        }),
      })
      .run();
  }

  sqlite.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
  return result;
}

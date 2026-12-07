// Retention tiers (phase 6 design section 1.2/1.5). A segment's rank: 0 quiet, 1 motion (or not
// analysed: unknown counts as motion), 2 active (a moving track of an activeClasses class, or a
// bark episode), 3 dog (the event-aware and bark policies), 4 pinned (retain_until_ms, a
// labelled audio span, a behaviour label span). Ranks 0..2 come from the summariser's facts in
// segment_activity combined with the current settings, so changing a mode, its days or the
// active classes applies retroactively; ranks 3 and 4 are the existing policy queries.
//
// Age deletion keeps a segment while it is younger than continuousDays, or protected by a policy
// (dog, pinned), or younger than modeDays with an activity rank >= the mode's rank (pass.ts). The
// free-space guard deletes in (rank, end_ms, id) order: quiet footage first, pinned last.
import type { DbHandle } from "@doggodash/db";
import {
  RETENTION_AGE_BUCKETS_DAYS,
  RETENTION_TIERS,
  type RetentionProfile,
  type RetentionSettings,
  type RetentionTier,
  resolveRetentionSettings,
  retentionDaysForTier,
  retentionProfileFor,
  type Settings,
  type TierUsage,
  TRACK_SEGMENT_PAD_MS,
} from "@doggodash/shared";
import { TRACK_LOOKBACK_MS } from "../analytics/retention-policy.js";
import type { RetentionPolicy, SegmentRef } from "./pass.js";
import { DAY_MS } from "./usage.js";

export const RANK_QUIET = 0;
export const RANK_MOTION = 1;
export const RANK_ACTIVE = 2;
export const RANK_DOG = 3;
export const RANK_PINNED = 4;
/** A segment analysed for less than this share of its duration is "unknown" (ranks as motion). */
export const ANALYSED_MIN_SHARE = 0.8;
/** A behaviour label span is at most this long (behaviour_labels CHECK). */
export const BEHAVIOUR_LABEL_MAX_MS = 10 * 60_000;

/** What the activity rank needs of a segment_activity row. */
export interface ActivityFacts {
  startMs: number;
  endMs: number;
  analysedMs: number;
  motionMs: number;
  barkMs: number;
  /** JSON {"<class>": {seenMs, movingMs}}. */
  classes: string;
}

type ClassFacts = Record<string, { seenMs?: number; movingMs?: number }>;

function parseClasses(text: string): ClassFacts {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" ? (value as ClassFacts) : {};
  } catch {
    return {};
  }
}

/** Rank 0..2 of a summarised segment; null (no row) is unknown, which ranks as motion. */
export function activityRank(
  facts: ActivityFacts | null,
  activeClasses: readonly string[],
): number {
  if (facts === null) return RANK_MOTION;
  const classes = parseClasses(facts.classes);
  const moving = (name: string) => (classes[name]?.movingMs ?? 0) > 0;
  if (facts.barkMs > 0 || activeClasses.some(moving)) return RANK_ACTIVE;
  const duration = facts.endMs - facts.startMs;
  if (
    facts.analysedMs < ANALYSED_MIN_SHARE * duration ||
    facts.motionMs > 0 ||
    Object.keys(classes).some(moving)
  ) {
    return RANK_MOTION;
  }
  return RANK_QUIET;
}

// behaviour_labels_camera_start (camera_id, start_ms).
const BEHAVIOUR_SQL = `SELECT 1 FROM behaviour_labels
  WHERE camera_id = @cameraId
    AND start_ms >= @fromStart
    AND start_ms < @segEnd
    AND end_ms > @segStart
  LIMIT 1`;

/** Protected (pinned) while a behaviour label span of the camera overlaps the segment. */
export function behaviourLabelPolicy(db: DbHandle): RetentionPolicy {
  let stmt: ReturnType<DbHandle["sqlite"]["prepare"]> | null = null;
  return {
    isProtected(segment) {
      stmt ??= db.sqlite.prepare(BEHAVIOUR_SQL);
      const row = stmt.get({
        cameraId: segment.cameraId,
        fromStart: segment.startMs - BEHAVIOUR_LABEL_MAX_MS,
        segEnd: segment.endMs,
        segStart: segment.startMs,
      });
      return row !== undefined;
    },
  };
}

/**
 * The rank of recording_segments `s` (LEFT JOIN segment_activity `a`) as one SQL CASE: the
 * policies of analytics/retention-policy.ts and audio/retention-policy.ts, then the activity
 * facts. Parameters: see rankParams(). The dog policy (event-aware tracks and bark episodes) is
 * one probe of `dogSpans` (dogSpans()): a correlated EXISTS over a day of tracks per segment
 * blocked the event loop for seconds on a month of footage (review R6).
 */
export function rankSql(dogSpans: string): string {
  return `CASE
  WHEN (s.retain_until_ms IS NOT NULL AND s.retain_until_ms > @now)
    OR EXISTS (SELECT 1 FROM audio_label_spans l
      WHERE l.camera_id = s.camera_id AND l.start_ms >= s.start_ms - @dayMs
        AND l.start_ms < s.end_ms AND l.end_ms > s.start_ms)
    OR EXISTS (SELECT 1 FROM behaviour_labels b
      WHERE b.camera_id = s.camera_id AND b.start_ms >= s.start_ms - @behaviourMaxMs
        AND b.start_ms < s.end_ms AND b.end_ms > s.start_ms)
    THEN ${RANK_PINNED}
  WHEN (SELECT d.end_ms FROM temp.${dogSpans} d
      WHERE d.camera_id = s.camera_id AND d.start_ms <= s.end_ms
      ORDER BY d.start_ms DESC LIMIT 1) >= s.start_ms
    THEN ${RANK_DOG}
  WHEN a.segment_id IS NOT NULL AND (a.bark_ms > 0 OR EXISTS (SELECT 1 FROM json_each(a.classes) c
      WHERE c.key IN (SELECT value FROM json_each(@activeClasses))
        AND coalesce(json_extract(c.value, '$.movingMs'), 0) > 0))
    THEN ${RANK_ACTIVE}
  WHEN a.segment_id IS NULL
    OR a.analysed_ms < ${ANALYSED_MIN_SHARE} * (a.end_ms - a.start_ms)
    OR a.motion_ms > 0
    OR EXISTS (SELECT 1 FROM json_each(a.classes) c
      WHERE coalesce(json_extract(c.value, '$.movingMs'), 0) > 0)
    THEN ${RANK_MOTION}
  ELSE ${RANK_QUIET}
END`;
}

/**
 * What the dog policies protect, per camera: a protected-class track or (protectBarkFootage) a
 * bark episode not rejected, that ended after eventKeepAfter, padded by padMs and (like the
 * policies' start lookback) never reaching more than lookbackMs past its start. A segment is
 * protected when it overlaps one of these closed intervals; overlapping ones are merged so the
 * newest interval starting before a segment's end is the only one to check.
 */
export const DOG_SOURCES_SQL = `SELECT cameraId, startMs, endMs FROM (
    SELECT camera_id AS cameraId, start_ms - @padMs AS startMs,
           min(coalesce(end_ms, last_seen_ms) + @padMs, start_ms + @padMs + @lookbackMs) AS endMs
      FROM tracks
     WHERE class IN (SELECT value FROM json_each(@protectedClasses))
       AND coalesce(end_ms, last_seen_ms) > @eventKeepAfter
    UNION ALL
    SELECT camera_id, start_ms - @padMs,
           min(coalesce(end_ms, start_ms) + @padMs, start_ms + @padMs + @lookbackMs)
      FROM bark_episodes
     WHERE @protectBark = 1 AND review <> 'rejected'
       AND coalesce(end_ms, start_ms) > @eventKeepAfter)
  WHERE endMs >= startMs
  ORDER BY cameraId, startMs`;

/**
 * Limits withDogSpans() to the dog intervals that can matter for segments of one camera (or of
 * every camera: null) lying inside [fromMs, toMs]: the merged intervals that overlap the range
 * are the same as unscoped there, so the rank of such a segment is unchanged.
 */
export interface DogSpanScope {
  cameraId: string | null;
  fromMs: number;
  toMs: number;
}

/**
 * DOG_SOURCES_SQL restricted to a scope: a source row whose padded interval can overlap
 * [@scopeFrom, @scopeTo] starts at most padMs after @scopeTo and (its end is capped at start +
 * padMs + lookbackMs) at most padMs + lookbackMs before @scopeFrom; both bounds use the
 * (camera, start) indexes. Unscoped callers keep DOG_SOURCES_SQL itself.
 */
export function scopedDogSourcesSql(byCamera: boolean): string {
  const camera = byCamera ? "camera_id = @scopeCamera AND " : "";
  const starts = `${camera}start_ms >= @scopeFrom - @padMs - @lookbackMs
       AND start_ms <= @scopeTo + @padMs`;
  return `SELECT cameraId, startMs, endMs FROM (
    SELECT camera_id AS cameraId, start_ms - @padMs AS startMs,
           min(coalesce(end_ms, last_seen_ms) + @padMs, start_ms + @padMs + @lookbackMs) AS endMs
      FROM tracks
     WHERE ${starts}
       AND class IN (SELECT value FROM json_each(@protectedClasses))
       AND coalesce(end_ms, last_seen_ms) > @eventKeepAfter
    UNION ALL
    SELECT camera_id, start_ms - @padMs,
           min(coalesce(end_ms, start_ms) + @padMs, start_ms + @padMs + @lookbackMs)
      FROM bark_episodes
     WHERE @protectBark = 1 AND ${starts} AND review <> 'rejected'
       AND coalesce(end_ms, start_ms) > @eventKeepAfter)
  WHERE endMs >= startMs AND endMs >= @scopeFrom
  ORDER BY cameraId, startMs`;
}

/** The dog sources statement and its parameters for an optional scope. */
export function dogSourcesQuery(
  params: ReturnType<typeof rankParams>,
  scope?: DogSpanScope,
): { sql: string; params: Record<string, unknown> } {
  if (scope === undefined) return { sql: DOG_SOURCES_SQL, params };
  return {
    sql: scopedDogSourcesSql(scope.cameraId !== null),
    params: {
      ...params,
      scopeFrom: scope.fromMs,
      scopeTo: scope.toMs,
      ...(scope.cameraId === null ? {} : { scopeCamera: scope.cameraId }),
    },
  };
}

let dogSpanTables = 0;

/** Segments ranked per statement; the event loop gets a turn between chunks. */
export const RANK_CHUNK = 5000;

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Call `step(after, upTo)` for consecutive recording_segments id ranges of RANK_CHUNK ids (as
 * they were when it started), yielding to the event loop between them.
 */
async function byIdChunks(
  db: DbHandle,
  step: (after: number, upTo: number) => void,
): Promise<void> {
  const { lo, hi } = db.sqlite
    .prepare("SELECT min(id) AS lo, max(id) AS hi FROM recording_segments")
    .get() as { lo: number | null; hi: number | null };
  if (lo === null || hi === null) return;
  for (let after = lo - 1; after < hi; after += RANK_CHUNK) {
    step(after, Math.min(after + RANK_CHUNK, hi));
    await tick();
  }
}

/**
 * Build a temp table of the merged dog intervals for `params`, run `fn` with its name, drop it.
 * Each call has its own table, so callers never see another call's settings. With `scope` the
 * table holds only what segments inside the scope need (dogSourcesQuery); without it (the
 * retention pass, the guard, tierUsage) every camera and time.
 */
export async function withDogSpans<T>(
  db: DbHandle,
  params: ReturnType<typeof rankParams>,
  fn: (table: string) => Promise<T>,
  scope?: DogSpanScope,
): Promise<T> {
  const { sqlite } = db;
  const table = `retention_dog_spans_${++dogSpanTables}`;
  sqlite.exec(
    `CREATE TEMP TABLE ${table} (camera_id TEXT NOT NULL, start_ms INTEGER NOT NULL,
       end_ms INTEGER NOT NULL, PRIMARY KEY (camera_id, start_ms)) WITHOUT ROWID, STRICT`,
  );
  try {
    const query = dogSourcesQuery(params, scope);
    const sources = sqlite.prepare(query.sql).all(query.params) as {
      cameraId: string;
      startMs: number;
      endMs: number;
    }[];
    const insert = sqlite.prepare(`INSERT INTO temp.${table} VALUES (?, ?, ?)`);
    sqlite.transaction(() => {
      let cur: { cameraId: string; startMs: number; endMs: number } | null = null;
      for (const row of sources) {
        if (cur !== null && cur.cameraId === row.cameraId && row.startMs <= cur.endMs) {
          cur.endMs = Math.max(cur.endMs, row.endMs);
          continue;
        }
        if (cur !== null) insert.run(cur.cameraId, cur.startMs, cur.endMs);
        cur = { ...row };
      }
      if (cur !== null) insert.run(cur.cameraId, cur.startMs, cur.endMs);
    })();
    return await fn(table);
  } finally {
    // The database may have been closed while `fn` waited (shutdown).
    if (sqlite.open) sqlite.exec(`DROP TABLE IF EXISTS temp.${table}`);
  }
}

/** The named parameters of rankSql() for one pass. */
export function rankParams(settings: Settings, nowMs: number) {
  const { analytics } = settings;
  return {
    now: nowMs,
    dayMs: DAY_MS,
    behaviourMaxMs: BEHAVIOUR_LABEL_MAX_MS,
    padMs: TRACK_SEGMENT_PAD_MS,
    lookbackMs: TRACK_LOOKBACK_MS,
    protectedClasses: JSON.stringify(analytics.protectedClasses),
    eventKeepAfter: nowMs - analytics.eventRetentionDays * DAY_MS,
    protectBark: analytics.audio.protectBarkFootage ? 1 : 0,
    activeClasses: JSON.stringify(resolveRetentionSettings(settings).activeClasses),
  };
}

/** A guard candidate in deletion order. */
export interface RankedSegment {
  id: number;
  rank: number;
}

/** What a retention pass needs from the tiers, built once per pass from the settings snapshot. */
export interface TierRanker {
  readonly settings: RetentionSettings;
  /** Profile of a camera. */
  profile(cameraId: string): RetentionProfile;
  /** Activity rank (0..2) of each segment; segments without facts rank as motion. */
  activityRanks(segments: readonly SegmentRef[]): Map<number, number>;
  /**
   * Segments that ended before `floorMs`, in guard deletion order (rank, end_ms, id); ranked in
   * chunks that yield to the event loop.
   */
  guardOrder(floorMs: number): Promise<RankedSegment[]>;
}

type Settled = Pick<Settings, "retentionDays" | "retention" | "analytics">;

export function createTierRanker(db: DbHandle, settings: Settled, nowMs: number): TierRanker {
  const retention = resolveRetentionSettings(settings);
  const params = rankParams(settings as Settings, nowMs);
  return {
    settings: retention,
    profile: (cameraId) => retentionProfileFor(retention, cameraId),
    activityRanks(segments) {
      const ranks = new Map<number, number>();
      if (segments.length === 0) return ranks;
      const rows = db.sqlite
        .prepare(
          `SELECT segment_id AS id, start_ms AS startMs, end_ms AS endMs, analysed_ms AS analysedMs,
                  motion_ms AS motionMs, bark_ms AS barkMs, classes
             FROM segment_activity WHERE segment_id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(segments.map((s) => s.id))) as (ActivityFacts & { id: number })[];
      const facts = new Map(rows.map((r) => [r.id, r]));
      for (const segment of segments) {
        ranks.set(segment.id, activityRank(facts.get(segment.id) ?? null, retention.activeClasses));
      }
      return ranks;
    },
    async guardOrder(floorMs) {
      const byRank: { id: number; rank: number; endMs: number }[][] = RETENTION_TIERS.map(() => []);
      await withDogSpans(db, params, async (dogSpans) => {
        const stmt = db.sqlite.prepare(
          `SELECT s.id AS id, s.end_ms AS endMs, ${rankSql(dogSpans)} AS rank
             FROM recording_segments s LEFT JOIN segment_activity a ON a.segment_id = s.id
            WHERE s.id > @after AND s.id <= @upTo AND s.end_ms < @floor`,
        );
        await byIdChunks(db, (after, upTo) => {
          for (const row of stmt.all({ ...params, floor: floorMs, after, upTo }) as {
            id: number;
            rank: number;
            endMs: number;
          }[]) {
            byRank[Math.min(Math.max(row.rank, 0), byRank.length - 1)]?.push(row);
          }
        });
      });
      // Ids follow end_ms closely, so each rank's list is nearly sorted already.
      return byRank.flatMap((rows) =>
        rows.sort((x, y) => x.endMs - y.endMs || x.id - y.id).map(({ id, rank }) => ({ id, rank })),
      );
    },
  };
}

/** Tier name of a rank. */
export function tierName(rank: number): RetentionTier {
  return RETENTION_TIERS[Math.min(Math.max(rank, 0), RETENTION_TIERS.length - 1)] as RetentionTier;
}

/** One aggregated row of the tiers report. */
interface TierRow {
  cameraId: string;
  rank: number;
  bucket: number;
  unsummarised: number;
  bytes: number;
  segments: number;
}

export interface CameraTiers {
  cameraId: string;
  profile: RetentionProfile;
  tiers: TierUsage[];
  byAge: { fromDays: number; toDays: number | null; tiers: TierUsage[] }[];
  unsummarised: { bytes: number; segments: number };
  bytesPerDay7d: number | null;
  /** Bytes per day of the last 7 days by rank (for the projection). */
  rankBytesPerDay: number[] | null;
}

const emptyTiers = (): TierUsage[] =>
  RETENTION_TIERS.map((tier) => ({ tier, bytes: 0, segments: 0 }));

/**
 * Bytes and segment counts per camera, rank and age bucket (RETENTION_AGE_BUCKETS_DAYS), plus
 * the last 7 days' bytes per day by rank. `cameraIds` lists the cameras to report even without
 * footage.
 */
export async function tierUsage(
  db: DbHandle,
  settings: Settled,
  nowMs: number,
  cameraIds: readonly string[],
  only?: string,
): Promise<CameraTiers[]> {
  const retention = resolveRetentionSettings(settings);
  const params = rankParams(settings as Settings, nowMs);
  const bounds = RETENTION_AGE_BUCKETS_DAYS.map((d) => nowMs - d * DAY_MS);
  // Bucket i holds segments with end in (now - bound[i], now - bound[i-1]].
  const bucketSql = `CASE ${bounds
    .map((_b, i) => `WHEN s.end_ms > @b${i} THEN ${i}`)
    .join(" ")} ELSE ${bounds.length} END`;
  const boundParams = Object.fromEntries(bounds.map((b, i) => [`b${i}`, b]));
  const byCamera = only === undefined ? "" : "AND s.camera_id = @only";
  // Aggregated per id chunk (yielding in between), then summed here.
  const totals = new Map<string, TierRow & { recent: number }>();
  await withDogSpans(db, params, async (dogSpans) => {
    const stmt = db.sqlite.prepare(
      `SELECT cameraId, rank, bucket, unsummarised, recent, sum(bytes) AS bytes,
              count(*) AS segments FROM (
         SELECT s.camera_id AS cameraId, ${rankSql(dogSpans)} AS rank, ${bucketSql} AS bucket,
                (a.segment_id IS NULL) AS unsummarised, (s.end_ms > @weekAgo) AS recent,
                s.bytes AS bytes
           FROM recording_segments s LEFT JOIN segment_activity a ON a.segment_id = s.id
          WHERE s.id > @after AND s.id <= @upTo ${byCamera})
       GROUP BY cameraId, rank, bucket, unsummarised, recent`,
    );
    const bound = {
      ...params,
      ...boundParams,
      weekAgo: nowMs - 7 * DAY_MS,
      ...(only === undefined ? {} : { only }),
    };
    await byIdChunks(db, (after, upTo) => {
      for (const row of stmt.all({ ...bound, after, upTo }) as (TierRow & { recent: number })[]) {
        const key = `${row.cameraId}\u0000${row.rank}/${row.bucket}/${row.unsummarised}/${row.recent}`;
        const total = totals.get(key);
        if (total === undefined) {
          totals.set(key, { ...row });
        } else {
          total.bytes += row.bytes;
          total.segments += row.segments;
        }
      }
    });
  });
  const rows = [...totals.values()];
  const recent = rows.filter((row) => row.recent === 1);
  const oldest = db.sqlite
    .prepare(
      `SELECT camera_id AS cameraId, min(start_ms) AS oldestMs FROM recording_segments
        GROUP BY camera_id`,
    )
    .all() as { cameraId: string; oldestMs: number }[];
  const oldestOf = new Map(oldest.map((r) => [r.cameraId, r.oldestMs]));

  const ids = new Set(cameraIds);
  for (const row of rows) ids.add(row.cameraId);
  const result: CameraTiers[] = [];
  for (const cameraId of [...ids].sort()) {
    if (only !== undefined && cameraId !== only) continue;
    const tiers = emptyTiers();
    const byAge = [0, ...RETENTION_AGE_BUCKETS_DAYS].map((fromDays, i) => ({
      fromDays,
      toDays: RETENTION_AGE_BUCKETS_DAYS[i] ?? null,
      tiers: emptyTiers(),
    }));
    const unsummarised = { bytes: 0, segments: 0 };
    for (const row of rows) {
      if (row.cameraId !== cameraId) continue;
      const add = (usage: TierUsage | undefined) => {
        if (!usage) return;
        usage.bytes += row.bytes;
        usage.segments += row.segments;
      };
      add(tiers[row.rank]);
      add(byAge[row.bucket]?.tiers[row.rank]);
      if (row.unsummarised) {
        unsummarised.bytes += row.bytes;
        unsummarised.segments += row.segments;
      }
    }
    // A rate needs a full day of footage; up to 7 days are averaged.
    const first = oldestOf.get(cameraId);
    const spanMs = first === undefined ? 0 : Math.min(7 * DAY_MS, nowMs - first);
    let bytesPerDay7d: number | null = null;
    let rankBytesPerDay: number[] | null = null;
    if (spanMs >= DAY_MS) {
      const days = spanMs / DAY_MS;
      rankBytesPerDay = RETENTION_TIERS.map(() => 0);
      for (const row of recent) {
        if (row.cameraId !== cameraId) continue;
        const i = Math.min(Math.max(row.rank, 0), RETENTION_TIERS.length - 1);
        rankBytesPerDay[i] = (rankBytesPerDay[i] ?? 0) + row.bytes / days;
      }
      bytesPerDay7d = rankBytesPerDay.reduce((a, b) => a + b, 0);
    }
    result.push({
      cameraId,
      profile: retentionProfileFor(retention, cameraId),
      tiers,
      byAge,
      unsummarised,
      bytesPerDay7d,
      rankBytesPerDay,
    });
  }
  return result;
}

/**
 * Days of footage a camera keeps under its profile at the last 7 days' rate: the longest tier
 * lifetime that has footage (pinned excluded), times `scale` when that is below 1 (capacity
 * over the sum of every camera's steady state: the volume cannot hold them all). null without
 * a rate.
 */
export function projectedDays(
  camera: Pick<CameraTiers, "profile" | "rankBytesPerDay">,
  eventRetentionDays: number,
  scale: number,
): number | null {
  if (camera.rankBytesPerDay === null) return null;
  let days = camera.profile.continuousDays;
  camera.rankBytesPerDay.forEach((bytes, rank) => {
    if (bytes <= 0 || rank >= RANK_PINNED) return;
    days = Math.max(days, retentionDaysForTier(tierName(rank), camera.profile, eventRetentionDays));
  });
  return Math.max(0, days * Math.min(1, scale));
}

/** Bytes a camera holds once every tier reached its lifetime (pinned excluded). */
export function steadyStateBytes(
  camera: Pick<CameraTiers, "profile" | "rankBytesPerDay">,
  eventRetentionDays: number,
): number {
  if (camera.rankBytesPerDay === null) return 0;
  let total = 0;
  camera.rankBytesPerDay.forEach((bytes, rank) => {
    if (rank >= RANK_PINNED) return;
    total += bytes * retentionDaysForTier(tierName(rank), camera.profile, eventRetentionDays);
  });
  return total;
}

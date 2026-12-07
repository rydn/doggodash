// Recording activity (docs/summaries-design.md 1.2): the camera's segments over a time range with
// their activity facts (segment_activity), retention tier (retention/tiers.ts rankSql over a
// scoped dog-span table) and lifetime by the age rule, per segment or in fixed buckets. Also the
// ranked segment reader the window summary and the recording days share.
import type { DbHandle } from "@doggodash/db";
import {
  defaultRecordingStep,
  type KeptBy,
  RECORDING_STEP_MS,
  type RecordingActivity,
  type RecordingBucket,
  type RecordingStep,
  type RetentionProfile,
  type RetentionTier,
  resolveRetentionSettings,
  retentionDaysForTier,
  retentionModeRank,
  retentionProfileFor,
  retentionTierRank,
  type Settings,
} from "@doggodash/shared";
import { DOG_GROUP } from "../identity/queries.js";
import {
  RANK_DOG,
  RANK_PINNED,
  rankParams,
  rankSql,
  tierName,
  withDogSpans,
} from "../retention/tiers.js";
import { DAY_MS } from "../retention/usage.js";

/** Segments are at most 600 s (recordings.segment_seconds); twice that bounds the index scans. */
export const SEGMENT_LOOKBACK_MS = 20 * 60_000;
/** Segments ranked per statement (by end time); the event loop gets a turn between chunks. */
export const RANK_CHUNK_MS = 2 * 60 * 60_000;

/** Seen and moving time per class group of a segment (from segment_activity.classes). */
export interface ClassTotals {
  dogMs: number;
  personMs: number;
  otherMs: number;
  movingMs: number;
}

/** One recording segment with its facts and rank. */
export interface RankedSegmentRow {
  id: number;
  cameraId: string;
  startMs: number;
  endMs: number;
  retainUntilMs: number | null;
  /** 0 quiet .. 4 pinned (rankSql). */
  rank: number;
  /** Pinned by a label span (audio or behaviour): no end of life while the label exists. */
  labelled: boolean;
  /** segment_activity row present. */
  summarised: boolean;
  analysedMs: number;
  motionMs: number;
  barkMs: number;
  classes: string | null;
}

const DOG_CLASSES: ReadonlySet<string> = new Set(DOG_GROUP);

/** Per class group totals of a classes JSON ({"<class>": {seenMs, movingMs}}); bad JSON is {}. */
export function classTotals(json: string | null): ClassTotals {
  const out: ClassTotals = { dogMs: 0, personMs: 0, otherMs: 0, movingMs: 0 };
  if (json === null) return out;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return out;
  }
  if (value === null || typeof value !== "object") return out;
  for (const [name, facts] of Object.entries(value as Record<string, unknown>)) {
    if (facts === null || typeof facts !== "object") continue;
    const { seenMs, movingMs } = facts as { seenMs?: unknown; movingMs?: unknown };
    const seen = typeof seenMs === "number" && seenMs > 0 ? seenMs : 0;
    const moving = typeof movingMs === "number" && movingMs > 0 ? movingMs : 0;
    if (DOG_CLASSES.has(name)) out.dogMs += seen;
    else if (name === "person") out.personMs += seen;
    else out.otherMs += seen;
    out.movingMs += moving;
  }
  return out;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Call `visit` with the ranked segments of a camera (null: every camera) overlapping [fromMs,
 * toMs), in chunks of RANK_CHUNK_MS of end time (oldest first within a chunk by start), yielding
 * to the event loop between chunks. The dog policy probes a temp table scoped to the range.
 */
export async function forEachRankedSegment(
  db: DbHandle,
  settings: Settings,
  nowMs: number,
  q: { cameraId: string | null; fromMs: number; toMs: number },
  visit: (rows: RankedSegmentRow[]) => void,
): Promise<void> {
  const params = rankParams(settings, nowMs);
  const scope = {
    cameraId: q.cameraId,
    fromMs: q.fromMs - SEGMENT_LOOKBACK_MS,
    toMs: q.toMs + SEGMENT_LOOKBACK_MS,
  };
  await withDogSpans(
    db,
    params,
    async (dogSpans) => {
      // recording_segments_camera_end (camera_id, end_ms) or recording_segments_end (end_ms).
      const byCamera = q.cameraId === null ? "" : "s.camera_id = @cameraId AND";
      const stmt = db.sqlite.prepare(
        `SELECT id, cameraId, startMs, endMs, retainUntilMs, rank,
                (rank = ${RANK_PINNED} AND NOT (retainUntilMs IS NOT NULL AND retainUntilMs > @now))
                  AS labelled,
                summarised, analysedMs, motionMs, barkMs, classes FROM (
           SELECT s.id AS id, s.camera_id AS cameraId, s.start_ms AS startMs, s.end_ms AS endMs,
                  s.retain_until_ms AS retainUntilMs, ${rankSql(dogSpans)} AS rank,
                  (a.segment_id IS NOT NULL) AS summarised,
                  coalesce(a.analysed_ms, 0) AS analysedMs, coalesce(a.motion_ms, 0) AS motionMs,
                  coalesce(a.bark_ms, 0) AS barkMs, a.classes AS classes
             FROM recording_segments s LEFT JOIN segment_activity a ON a.segment_id = s.id
            WHERE ${byCamera} s.end_ms > @lo AND s.end_ms <= @hi AND s.start_ms < @to)
         ORDER BY startMs, id`,
      );
      const end = q.toMs + SEGMENT_LOOKBACK_MS;
      for (let lo = q.fromMs; lo < end; lo += RANK_CHUNK_MS) {
        const rows = stmt.all({
          ...params,
          ...(q.cameraId === null ? {} : { cameraId: q.cameraId }),
          lo,
          hi: Math.min(lo + RANK_CHUNK_MS, end),
          to: q.toMs,
        }) as (Omit<RankedSegmentRow, "labelled" | "summarised"> & {
          labelled: number;
          summarised: number;
        })[];
        if (rows.length > 0) {
          visit(
            rows.map((r) => ({ ...r, labelled: r.labelled === 1, summarised: r.summarised === 1 })),
          );
        }
        await tick();
      }
    },
    scope,
  );
}

/** End of life of a segment by the age rule, and the rule that sets it. */
export function keptUntil(
  segment: Pick<RankedSegmentRow, "endMs" | "rank" | "labelled" | "retainUntilMs">,
  profile: RetentionProfile,
  eventRetentionDays: number,
): { keptUntilMs: number | null; keptBy: KeptBy } {
  if (segment.rank >= RANK_PINNED) {
    // A label pins until it is removed; retain_until_ms pins until then.
    return {
      keptUntilMs: segment.labelled ? null : (segment.retainUntilMs ?? null),
      keptBy: "pinned",
    };
  }
  const tier = tierName(segment.rank);
  const days = retentionDaysForTier(tier, profile, eventRetentionDays);
  let keptBy: KeptBy = "continuous";
  const modeDays =
    segment.rank >= retentionModeRank(profile.mode) ? profile.modeDays : profile.continuousDays;
  if (days > profile.continuousDays) {
    keptBy = segment.rank >= RANK_DOG && days > modeDays ? "dog" : "mode";
  }
  return { keptUntilMs: segment.endMs + days * DAY_MS, keptBy };
}

/** keptUntilMs order: null (no end) is the latest. */
const earlier = (a: number | null, b: number | null) => a !== null && (b === null || a < b);

type Bucket = RecordingBucket;

function newBucket(startMs: number, endMs: number, segmentId: number | null): Bucket {
  return {
    startMs,
    endMs,
    segmentId,
    summarised: true,
    tier: "quiet",
    recordedMs: 0,
    analysedMs: 0,
    motionMs: 0,
    dogMs: 0,
    personMs: 0,
    otherMs: 0,
    movingMs: 0,
    barkMs: 0,
    keptUntilMs: null,
    keptBy: "pinned",
  };
}

export interface RecordingActivityQuery {
  cameraId: string;
  from: number;
  to: number;
  step?: RecordingStep | undefined;
}

/**
 * GET /api/summaries/cameras/:cameraId/recording. A segment overlapping [from, to) goes to the
 * bucket of its start (clamped to the first); buckets are aligned to `from`. A bucket sums the
 * facts, takes the highest tier and the earliest keptUntilMs of its segments (with its rule).
 */
export async function recordingActivity(
  db: DbHandle,
  settings: Settings,
  nowMs: number,
  q: RecordingActivityQuery,
  guardTier: RetentionTier | null,
): Promise<RecordingActivity> {
  const step = q.step ?? defaultRecordingStep(q.from, q.to);
  const profile = retentionProfileFor(resolveRetentionSettings(settings), q.cameraId);
  const eventDays = settings.analytics.eventRetentionDays;
  const buckets = new Map<number, Bucket>();
  const seenKept = new Set<number>();
  await forEachRankedSegment(
    db,
    settings,
    nowMs,
    { cameraId: q.cameraId, fromMs: q.from, toMs: q.to },
    (rows) => {
      for (const row of rows) {
        let key: number;
        let bucket: Bucket | undefined;
        if (step === "segment") {
          key = row.id;
          bucket = buckets.get(key) ?? newBucket(row.startMs, row.endMs, row.id);
        } else {
          const len = RECORDING_STEP_MS[step];
          const index = Math.max(0, Math.floor((row.startMs - q.from) / len));
          key = index;
          const start = q.from + index * len;
          bucket = buckets.get(key) ?? newBucket(start, Math.min(start + len, q.to), null);
        }
        buckets.set(key, bucket);
        const totals = classTotals(row.classes);
        bucket.summarised &&= row.summarised;
        if (retentionTierRank(bucket.tier) < row.rank) bucket.tier = tierName(row.rank);
        bucket.recordedMs += row.endMs - row.startMs;
        bucket.analysedMs += row.analysedMs;
        bucket.motionMs += row.motionMs;
        bucket.barkMs += row.barkMs;
        bucket.dogMs += totals.dogMs;
        bucket.personMs += totals.personMs;
        bucket.otherMs += totals.otherMs;
        bucket.movingMs += totals.movingMs;
        const kept = keptUntil(row, profile, eventDays);
        if (!seenKept.has(key) || earlier(kept.keptUntilMs, bucket.keptUntilMs)) {
          bucket.keptUntilMs = kept.keptUntilMs;
          bucket.keptBy = kept.keptBy;
          seenKept.add(key);
        }
      }
    },
  );
  return {
    cameraId: q.cameraId,
    step,
    profile,
    guardTier,
    buckets: [...buckets.values()].sort(
      (a, b) => a.startMs - b.startMs || (a.segmentId ?? 0) - (b.segmentId ?? 0),
    ),
  };
}

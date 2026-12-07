// SQL readers of the source tables the rollups are derived from (design-3 s3.1), the dog_key rule
// with the held-out blind rule (P4), and the source horizons (P3, s3.4). Read only; the builders
// (minute.ts, day.ts, heat.ts) turn these rows into rollups.
import {
  activitySegments,
  analyticsCoverage,
  audioCoverage,
  audioLabels,
  BARK_KINDS,
  barkEpisodes,
  cameras,
  DOG_KEY_HIDDEN,
  DOG_KEY_OTHER_ANIMAL,
  DOG_KEY_UNKNOWN,
  rollupMinute,
  streamHealth,
  trackIdentities,
  trackSamples,
  tracks,
} from "@doggodash/db";
import type { AnalyticsSettings } from "@doggodash/shared";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, lt, type SQL, sql } from "drizzle-orm";
import type { Conn } from "../activity/derive.js";
import { TRACK_LOOKBACK_MS } from "../analytics/retention-policy.js";
import { DOG_GROUP, heldOutAt } from "../identity/queries.js";
import { HEALTH_KEEP_MS } from "../retention/pass.js";
import { readPrunedThrough } from "../retention/stats-guard.js";
import { clip, type Interval, normalize } from "./intervals.js";
import { DAY_MS, floorMinute, MINUTE_MS } from "./time.js";
import type { Horizons } from "./types.js";

export type { Conn } from "../activity/derive.js";

/** No source row (track, segment, episode) is longer than this: it bounds the index scans. */
export const SOURCE_LOOKBACK_MS = TRACK_LOOKBACK_MS;

/** Audio labels that say an episode was not one of our dogs barking. */
const NOT_OUR_BARK = ["not_dog", "other_dog"] as const;

// ---------------------------------------------------------------------------------------------
// dog_key rule (design-3 s3.1, rule P4)

/**
 * The dog_key of a dog-group track, as SQL over `tracks` joined with `track_identities` (LEFT
 * JOIN: a track without an identity row is pending):
 * - held out at the track's START (identity/queries heldOutAt, the one held-out predicate) and
 *   not corrected by the user: -2 (hidden), whatever the matcher said;
 * - effective 'dog': the dog id (a correction counts, also inside a held-out span);
 * - effective 'not_ours' or 'not_a_dog' (the user says it is no dog), or a cat: -3;
 * - anything else (pending, unknown, mixed): -1.
 */
export function dogKeySql(): SQL<number> {
  return sql<number>`(CASE
    WHEN ${trackIdentities.correction} IS NULL AND ${heldOutAt(tracks.cameraId, tracks.startMs)}
      THEN ${DOG_KEY_HIDDEN}
    WHEN ${trackIdentities.effectiveStatus} = 'dog' AND ${trackIdentities.effectiveDogId} IS NOT NULL
      THEN ${trackIdentities.effectiveDogId}
    WHEN ${trackIdentities.effectiveStatus} IN ('not_ours', 'not_a_dog') OR ${tracks.class} <> 'dog'
      THEN ${DOG_KEY_OTHER_ANIMAL}
    ELSE ${DOG_KEY_UNKNOWN} END)`;
}

/** dog_key of one track by id (null: no such track). Same rule as dogKeySql. */
export function trackDogKey(conn: Conn, trackId: number): number | null {
  const row = conn
    .select({ key: dogKeySql() })
    .from(tracks)
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
    .where(eq(tracks.id, trackId))
    .get();
  return row === undefined ? null : Number(row.key);
}

// ---------------------------------------------------------------------------------------------
// Readers. Every reader returns the rows overlapping [fromMs, toMs) of one camera, unclipped.

export interface SourceSegment {
  trackId: number;
  class: "dog" | "cat";
  dogKey: number;
  presetId: number | null;
  state: "stationary" | "walking" | "running";
  startMs: number;
  endMs: number;
  /** Body lengths per second. */
  meanSpeed: number;
}

/** Activity segments of dog-group tracks, with the track's dog_key, oldest first. */
export function segmentsIn(
  conn: Conn,
  cameraId: string,
  fromMs: number,
  toMs: number,
): SourceSegment[] {
  return conn
    .select({
      trackId: activitySegments.trackId,
      class: tracks.class,
      dogKey: dogKeySql(),
      presetId: tracks.presetId,
      state: activitySegments.state,
      startMs: activitySegments.startMs,
      endMs: activitySegments.endMs,
      meanSpeed: activitySegments.meanSpeed,
    })
    .from(activitySegments)
    .innerJoin(tracks, eq(tracks.id, activitySegments.trackId))
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
    .where(
      and(
        eq(activitySegments.cameraId, cameraId),
        gte(activitySegments.startMs, fromMs - SOURCE_LOOKBACK_MS),
        lt(activitySegments.startMs, toMs),
        gt(activitySegments.endMs, fromMs),
        inArray(tracks.class, DOG_GROUP),
      ),
    )
    .orderBy(asc(activitySegments.startMs), asc(activitySegments.id))
    .all()
    .map((r) => ({ ...r, class: r.class as "dog" | "cat", dogKey: Number(r.dogKey) }));
}

export interface SourceTrackSpan {
  trackId: number;
  class: "dog" | "cat" | "person" | "bird";
  startMs: number;
  /** end_ms, or the last sighting while the track is open. */
  endMs: number;
}

const trackEnd = sql<number>`coalesce(${tracks.endMs}, ${tracks.lastSeenMs})`;

/** [start, coalesce(end, last_seen)) of the camera's tracks of `classes`, oldest first. */
export function trackSpansIn(
  conn: Conn,
  cameraId: string,
  classes: ReadonlyArray<SourceTrackSpan["class"]>,
  fromMs: number,
  toMs: number,
): SourceTrackSpan[] {
  if (classes.length === 0) return [];
  return conn
    .select({ trackId: tracks.id, class: tracks.class, startMs: tracks.startMs, endMs: trackEnd })
    .from(tracks)
    .where(
      and(
        eq(tracks.cameraId, cameraId),
        inArray(tracks.class, [...classes]),
        gte(tracks.startMs, fromMs - SOURCE_LOOKBACK_MS),
        lt(tracks.startMs, toMs),
        gt(trackEnd, fromMs),
      ),
    )
    .orderBy(asc(tracks.startMs), asc(tracks.id))
    .all()
    .map((r) => ({ ...r, endMs: Number(r.endMs) }));
}

export interface SourceDogTrackSpan {
  trackId: number;
  class: "dog" | "cat";
  /** dogKeySql(): > 0 a dog, -1 unknown, -2 hidden (blind review), -3 other animal. */
  dogKey: number;
  startMs: number;
  /** end_ms, or the last sighting while the track is open. */
  endMs: number;
}

/**
 * [start, coalesce(end, last_seen)) of the camera's dog-group tracks with their dog_key (the
 * held-out blind rule included), oldest first. Same lookback and overlap rule as trackSpansIn.
 */
export function dogTrackSpansIn(
  conn: Conn,
  cameraId: string,
  fromMs: number,
  toMs: number,
): SourceDogTrackSpan[] {
  return conn
    .select({
      trackId: tracks.id,
      class: tracks.class,
      dogKey: dogKeySql(),
      startMs: tracks.startMs,
      endMs: trackEnd,
    })
    .from(tracks)
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
    .where(
      and(
        eq(tracks.cameraId, cameraId),
        inArray(tracks.class, DOG_GROUP),
        gte(tracks.startMs, fromMs - SOURCE_LOOKBACK_MS),
        lt(tracks.startMs, toMs),
        gt(trackEnd, fromMs),
      ),
    )
    .orderBy(asc(tracks.startMs), asc(tracks.id))
    .all()
    .map((r) => ({
      ...r,
      class: r.class as "dog" | "cat",
      dogKey: Number(r.dogKey),
      endMs: Number(r.endMs),
    }));
}

export type BarkKind = (typeof BARK_KINDS)[number];

export interface SourceEpisode {
  id: number;
  cameraId: string;
  startMs: number;
  endMs: number;
  /** The user's label kind when it names one, else the detected kind. */
  kind: BarkKind;
  /** The label's bark count when set, else the detector's (0 when unknown). */
  barkCount: number;
  continuationOfId: number | null;
  /** Set: another camera's louder episode of the same sound (household totals skip it). */
  duplicateOfId: number | null;
  /** dog_key of the attributed track (visible or other_camera), else null. */
  dogKey: number | null;
  trackId: number | null;
}

const kindsSql = sql.raw(BARK_KINDS.map((k) => `'${k}'`).join(", "));

/**
 * CLOSED bark episodes of a camera (null: every camera) overlapping [fromMs, toMs) that count:
 * not rejected in review and not labelled not_dog / other_dog. Duplicates are included (see
 * duplicateOfId); callers skip them for totals. Oldest first.
 */
export function episodesIn(
  conn: Conn,
  cameraId: string | null,
  fromMs: number,
  toMs: number,
): SourceEpisode[] {
  const attributed = sql`${barkEpisodes.attribution} IN ('visible', 'other_camera')`;
  return conn
    .select({
      id: barkEpisodes.id,
      cameraId: barkEpisodes.cameraId,
      startMs: barkEpisodes.startMs,
      endMs: sql<number>`${barkEpisodes.endMs}`,
      kind: sql<string>`(CASE WHEN ${audioLabels.label} IN (${kindsSql}) THEN ${audioLabels.label}
        ELSE ${barkEpisodes.kind} END)`,
      barkCount: sql<number>`coalesce(${audioLabels.barkCount}, ${barkEpisodes.barkCount}, 0)`,
      continuationOfId: barkEpisodes.continuationOfId,
      duplicateOfId: barkEpisodes.duplicateOfId,
      dogKey: sql<
        number | null
      >`(CASE WHEN ${tracks.id} IS NULL OR NOT (${attributed}) THEN NULL ELSE ${dogKeySql()} END)`,
      trackId: sql<number | null>`(CASE WHEN ${attributed} THEN ${barkEpisodes.trackId} END)`,
    })
    .from(barkEpisodes)
    .leftJoin(audioLabels, eq(audioLabels.episodeId, barkEpisodes.id))
    .leftJoin(tracks, eq(tracks.id, barkEpisodes.trackId))
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
    .where(
      and(
        cameraId === null ? undefined : eq(barkEpisodes.cameraId, cameraId),
        gte(barkEpisodes.startMs, fromMs - SOURCE_LOOKBACK_MS),
        lt(barkEpisodes.startMs, toMs),
        isNotNull(barkEpisodes.endMs),
        gt(barkEpisodes.endMs, fromMs),
        sql`${barkEpisodes.review} <> 'rejected'`,
        sql`(${audioLabels.label} IS NULL OR ${audioLabels.label} NOT IN (${sql.raw(
          NOT_OUR_BARK.map((l) => `'${l}'`).join(", "),
        )}))`,
      ),
    )
    .orderBy(asc(barkEpisodes.startMs), asc(barkEpisodes.id))
    .all()
    .map((r) => ({
      ...r,
      endMs: Number(r.endMs),
      kind: r.kind as BarkKind,
      barkCount: Number(r.barkCount),
      dogKey: r.dogKey === null ? null : Number(r.dogKey),
      trackId: r.trackId === null ? null : Number(r.trackId),
    }));
}

/** analytics_coverage 'analysing' of a camera inside [fromMs, toMs), normalized. */
export function analysedIn(conn: Conn, cameraId: string, fromMs: number, toMs: number): Interval[] {
  const rows = conn
    .select({ start: analyticsCoverage.startMs, end: analyticsCoverage.endMs })
    .from(analyticsCoverage)
    .where(
      and(
        eq(analyticsCoverage.cameraId, cameraId),
        gt(analyticsCoverage.endMs, fromMs),
        lt(analyticsCoverage.startMs, toMs),
        eq(analyticsCoverage.state, "analysing"),
      ),
    )
    .all();
  return clip(rows, fromMs, toMs);
}

/** audio_coverage 'listening' of a camera inside [fromMs, toMs), normalized. */
export function listeningIn(
  conn: Conn,
  cameraId: string,
  fromMs: number,
  toMs: number,
): Interval[] {
  const rows = conn
    .select({ start: audioCoverage.startMs, end: audioCoverage.endMs })
    .from(audioCoverage)
    .where(
      and(
        eq(audioCoverage.cameraId, cameraId),
        gt(audioCoverage.endMs, fromMs),
        lt(audioCoverage.startMs, toMs),
        eq(audioCoverage.state, "listening"),
      ),
    )
    .all();
  return clip(rows, fromMs, toMs);
}

/**
 * Minutes inside [fromMs, toMs) whose stream_health shows the main OR the sub stream online or
 * degraded, as normalized intervals.
 */
export function onlineIn(conn: Conn, cameraId: string, fromMs: number, toMs: number): Interval[] {
  const rows = conn
    .selectDistinct({ minuteMs: streamHealth.minuteMs })
    .from(streamHealth)
    .where(
      and(
        eq(streamHealth.cameraId, cameraId),
        gt(streamHealth.minuteMs, fromMs - MINUTE_MS),
        lt(streamHealth.minuteMs, toMs),
        inArray(streamHealth.state, ["online", "degraded"]),
      ),
    )
    .all();
  return clip(
    normalize(
      rows.map((r) => ({
        start: floorMinute(r.minuteMs),
        end: floorMinute(r.minuteMs) + MINUTE_MS,
      })),
    ),
    fromMs,
    toMs,
  );
}

// ---------------------------------------------------------------------------------------------
// Horizons (rule P3, design-3 s3.4)

export type RetentionSettings = Pick<
  AnalyticsSettings,
  "trackRetentionDays" | "sampleRetentionDays"
>;

/** Prune runs hourly and batched: values within a day of a prune cutoff are not trusted. */
export const HORIZON_MARGIN_MS = DAY_MS;

/** Every source complete: rebuild everything (tests, and a database retention never touched). */
export const OPEN_HORIZONS: Horizons = Object.freeze({
  activity: Number.NEGATIVE_INFINITY,
  barks: Number.NEGATIVE_INFINITY,
  health: Number.NEGATIVE_INFINITY,
  analysed: Number.NEGATIVE_INFINITY,
  listening: Number.NEGATIVE_INFINITY,
  heat: Number.NEGATIVE_INFINITY,
  quality: Number.NEGATIVE_INFINITY,
});

/** Horizons from the retention settings alone: each prune cutoff plus HORIZON_MARGIN_MS. */
export function retentionHorizons(nowMs: number, retention: RetentionSettings): Horizons {
  const tracksCut = nowMs - retention.trackRetentionDays * DAY_MS + HORIZON_MARGIN_MS;
  return {
    activity: tracksCut,
    barks: tracksCut,
    health: nowMs - HEALTH_KEEP_MS + HORIZON_MARGIN_MS,
    analysed: tracksCut,
    listening: tracksCut,
    heat: nowMs - retention.sampleRetentionDays * DAY_MS + HORIZON_MARGIN_MS,
    quality: tracksCut,
  };
}

/** A source's rows: the start of the row that ends first, and the earliest start of any row. */
interface SourceSpan {
  /** Start of the row that ends first (prune deletes by end): +Infinity for an empty source. */
  oldest: number;
  /** min(start) over all rows: no remaining row explains a rollup value before it. */
  earliest: number;
}

/**
 * Stored rollup_minute values that a source produced (the evidence that rows were pruned): tracks
 * show as visible dog time, person or other-animal time; episodes as bark time or counts;
 * coverage as analysed or listening time. Health-only minutes are no evidence.
 */
const TRACK_EVIDENCE = sql`(${rollupMinute.visibleMs} > 0 OR ${rollupMinute.personMs} > 0 OR ${rollupMinute.otherAnimalMs} > 0)`;
const BARK_EVIDENCE = sql`(${rollupMinute.barkMs} > 0 OR ${rollupMinute.barkEpisodes} > 0)`;
const ANALYSED_EVIDENCE = sql`${rollupMinute.analysedMs} > 0`;
const LISTENING_EVIDENCE = sql`${rollupMinute.listeningMs} > 0`;

/**
 * One cached evidence scan (review F5): the latest minute with evidence of a source in
 * [from, floorMinute(until)), or null. The scan reads up to a year of camera rows, and the
 * stats runner asks for the horizons every 30 s, so it runs again only when its answer may have
 * changed:
 * - `until` (the source's earliest row start) moved: an older row arrived or the prune deleted
 *   the earliest one;
 * - the range now starts before the cached `from` (retention raised): a sub-range [from', to)
 *   with from' >= from is answered by `last >= from'`, a wider one is not;
 * - EVIDENCE_TTL_MS passed (a safety net; the clock went backwards counts as well).
 * Nothing else adds evidence below `until`: the builders only write values of remaining rows,
 * which all start at or after it. A prune that moves the watermark only narrows the range.
 */
interface EvidenceEntry {
  until: number;
  from: number;
  atMs: number;
  last: number | null;
}

export const EVIDENCE_TTL_MS = 60 * 60_000;

/** Per connection (a test database, the server's handle), per evidence key. */
const evidenceCache = new WeakMap<object, Map<string, EvidenceEntry>>();

/** Drops the cached evidence scans of a connection (tests that write rollup_minute directly). */
export function forgetHorizonCache(conn: Conn): void {
  evidenceCache.delete(conn);
}

/** The latest minute in [from, to) with a stored value matching `evidence`, over all cameras. */
function lastEvidence(conn: Conn, from: number, to: number, evidence: SQL): number | null {
  let last: number | null = null;
  for (const { id } of conn.select({ id: cameras.id }).from(cameras).all()) {
    // PK (camera_id, minute_ms, dog_key): a backwards range per camera, stops at the first hit.
    const row = conn
      .select({ m: rollupMinute.minuteMs })
      .from(rollupMinute)
      .where(
        and(
          eq(rollupMinute.cameraId, id),
          gte(rollupMinute.minuteMs, last === null ? from : Math.max(from, last + 1)),
          lt(rollupMinute.minuteMs, to),
          evidence,
        ),
      )
      .orderBy(desc(rollupMinute.minuteMs))
      .limit(1)
      .get();
    if (row && (last === null || row.m > last)) last = row.m;
  }
  return last;
}

/**
 * The horizons of this database: the retention horizons, moved later where a source was pruned
 * and its oldest remaining row is younger than the retention horizon (retention was raised after
 * rows were pruned with a shorter one, so the settings alone would trust a range that is already
 * gone, and a rebuild would erase the stored history there).
 *
 * First, the pruned-through watermark (retention/stats-guard.ts, written by the analytics and
 * audio prune before they delete) plus HORIZON_MARGIN_MS: a pruned range is never trusted, even
 * when some protected rows (identity ground truth, protected classes) survived in it, which the
 * evidence rule below cannot see (review F1).
 *
 * "Pruned" is decided from evidence, not assumed: some stored rollup_minute value of the source
 * lies in [retention horizon, the source's earliest remaining row start), where no remaining row
 * can have produced it. Only then is the horizon clamped to the START of the row that ends first
 * (prune deletes by end, so nothing before it is complete). Without such evidence nothing was
 * pruned in the trusted range (a young database, or the first day with data): the retention
 * horizon stands and the first day with data is built like any other.
 *
 * A source without any row trusts nothing (+Infinity): an empty table cannot tell "never" from
 * "pruned". Health has a fixed 90-day keep and uses the retention horizon only. rollup_minute is
 * never pruned, so it is the memory of what the sources once held.
 */
export function computeHorizons(conn: Conn, nowMs: number, retention: RetentionSettings): Horizons {
  const base = retentionHorizons(nowMs, retention);
  const num = (v: number | null | undefined): number =>
    v === null || v === undefined ? Number.POSITIVE_INFINITY : Number(v);
  const span = (oldest: { s: number | null } | undefined, earliest: number | null | undefined) => ({
    oldest: num(oldest?.s),
    earliest: num(earliest),
  });
  const tracksSpan = span(
    conn
      .select({ s: tracks.startMs })
      .from(tracks)
      .where(isNotNull(tracks.endMs))
      .orderBy(asc(tracks.endMs))
      .limit(1)
      .get(),
    conn
      .select({ s: sql<number | null>`min(${tracks.startMs})` })
      .from(tracks)
      .get()?.s,
  );
  const barksSpan = span(
    conn
      .select({ s: barkEpisodes.startMs })
      .from(barkEpisodes)
      .where(isNotNull(barkEpisodes.endMs))
      .orderBy(asc(barkEpisodes.endMs))
      .limit(1)
      .get(),
    conn
      .select({ s: sql<number | null>`min(${barkEpisodes.startMs})` })
      .from(barkEpisodes)
      .get()?.s,
  );
  const analysedSpan = span(
    conn
      .select({ s: analyticsCoverage.startMs })
      .from(analyticsCoverage)
      .orderBy(asc(analyticsCoverage.endMs))
      .limit(1)
      .get(),
    conn
      .select({ s: sql<number | null>`min(${analyticsCoverage.startMs})` })
      .from(analyticsCoverage)
      .get()?.s,
  );
  const listeningSpan = span(
    conn
      .select({ s: audioCoverage.startMs })
      .from(audioCoverage)
      .orderBy(asc(audioCoverage.endMs))
      .limit(1)
      .get(),
    conn
      .select({ s: sql<number | null>`min(${audioCoverage.startMs})` })
      .from(audioCoverage)
      .get()?.s,
  );
  const samplesFirst = conn
    .select({ s: sql<number | null>`min(${trackSamples.tsMs})` })
    .from(trackSamples)
    .get()?.s;
  const samplesSpan = { oldest: num(samplesFirst), earliest: num(samplesFirst) };

  /**
   * Some stored value of the source in [from, floorMinute(until)): rows there were pruned. Cached
   * (review F5): see EvidenceEntry.
   */
  const pruned = (key: string, from: number, until: number, evidence: SQL): boolean => {
    if (!Number.isFinite(until)) return true; // empty source: cannot tell, trust nothing
    const to = floorMinute(until);
    if (from >= to) return false;
    let cache = evidenceCache.get(conn);
    if (!cache) {
      cache = new Map();
      evidenceCache.set(conn, cache);
    }
    let entry = cache.get(key);
    if (
      !entry ||
      entry.until !== until ||
      entry.from > from ||
      nowMs < entry.atMs ||
      nowMs - entry.atMs >= EVIDENCE_TTL_MS
    ) {
      entry = { until, from, atMs: nowMs, last: lastEvidence(conn, from, to, evidence) };
      cache.set(key, entry);
    }
    return entry.last !== null && entry.last >= from;
  };
  // What the prune recorded it cut (+margin: values within a day of a cutoff are not trusted).
  const wm = readPrunedThrough(conn);
  const after = (...cutoffs: (number | undefined)[]): number =>
    Math.max(...cutoffs.map((c) => (c === undefined ? -Infinity : c + HORIZON_MARGIN_MS)));
  const horizon = (key: string, b: number, cut: number, s: SourceSpan, evidence: SQL): number => {
    const from = Math.max(b, cut);
    return s.oldest > from && pruned(key, from, s.earliest, evidence) ? s.oldest : from;
  };
  // Samples cascade with their track, so the track cutoff also cuts the heat source.
  const tracksCut = after(wm.tracks);
  return {
    activity: horizon("tracks", base.activity, tracksCut, tracksSpan, TRACK_EVIDENCE),
    barks: horizon("barks", base.barks, after(wm.barks), barksSpan, BARK_EVIDENCE),
    health: base.health,
    analysed: horizon(
      "analysed",
      base.analysed,
      after(wm.analysed),
      analysedSpan,
      ANALYSED_EVIDENCE,
    ),
    listening: horizon(
      "listening",
      base.listening,
      after(wm.listening),
      listeningSpan,
      LISTENING_EVIDENCE,
    ),
    heat: horizon("heat", base.heat, after(wm.samples, wm.tracks), samplesSpan, TRACK_EVIDENCE),
    quality: horizon("tracks", base.quality, tracksCut, tracksSpan, TRACK_EVIDENCE),
  };
}

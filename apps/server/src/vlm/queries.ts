// vlm_jobs and captions rows (packages/db 0005_phase6). vlm_jobs is the queue itself, so a restart
// loses nothing: a job left "running" by a crash goes back to "queued".
import { barkEpisodes, captions, type Db, tracks, vlmJobs } from "@doggodash/db";
import {
  type Caption,
  type CaptionBehaviours,
  type CaptionSummary,
  captionBehavioursSchema,
  VLM_BEHAVIOURS,
  type VlmJob,
  type VlmSubjectKind,
} from "@doggodash/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  notExists,
  type SQL,
  sql,
} from "drizzle-orm";

export const REASON_MAX = 200;

type JobRow = typeof vlmJobs.$inferSelect;
type CaptionRow = typeof captions.$inferSelect;

export function toJob(row: JobRow): VlmJob {
  return {
    id: row.id,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    cameraId: row.cameraId,
    startMs: row.startMs,
    endMs: row.endMs,
    state: row.state,
    reason: row.reason,
    attempts: row.attempts,
    enqueuedMs: row.enqueuedMs,
    startedMs: row.startedMs,
    finishedMs: row.finishedMs,
    provider: row.provider,
  };
}

function behavioursOf(json: string): CaptionBehaviours {
  try {
    const parsed = captionBehavioursSchema.safeParse(JSON.parse(json));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through
  }
  return Object.fromEntries(VLM_BEHAVIOURS.map((b) => [b, 0])) as CaptionBehaviours;
}

export function toCaption(row: CaptionRow): Caption {
  return {
    id: row.id,
    text: row.text,
    model: row.model,
    createdMs: row.createdMs,
    provider: row.provider,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    cameraId: row.cameraId,
    startMs: row.startMs,
    endMs: row.endMs,
    behaviours: behavioursOf(row.behaviours),
    dogsVisible: row.dogsVisible,
    modelSha256: row.modelSha256,
    promptVersion: row.promptVersion,
    latencyMs: row.latencyMs,
  };
}

export function jobOf(db: Db, kind: VlmSubjectKind, id: number): JobRow | undefined {
  return db
    .select()
    .from(vlmJobs)
    .where(and(eq(vlmJobs.subjectKind, kind), eq(vlmJobs.subjectId, id)))
    .get();
}

export function captionOf(db: Db, kind: VlmSubjectKind, id: number): CaptionRow | undefined {
  return db
    .select()
    .from(captions)
    .where(and(eq(captions.subjectKind, kind), eq(captions.subjectId, id)))
    .get();
}

/**
 * SQL: a caption subject on `camera` over [start, end) lies in held-out time, where a blind review
 * runs and its caption (text and behaviour scores) must not be served. A track overlaps a held-out
 * identity span of its camera or of every camera (the rule behaviour guesses follow,
 * behaviour/queries.ts heldOutOverlapSql); a bark episode overlaps a held-out audio label span of
 * its camera (audio/export.ts), or is attributed to a dog track that is itself held out by the
 * track rule (its caption is made from that track's frames and names that dog). The bark episode
 * is found by `subjectId` when given, else by its camera and start (what a caption row copies).
 * A zero-length subject counts as its start millisecond, an open one (end NULL) runs on. The
 * episode or track itself is never hidden, only its caption.
 */
/**
 * Longest span the tables allow (their CHECKs: identity spans <= 8 days, audio label spans <= 1
 * day). A span overlapping a subject that starts at `start` therefore starts after
 * `start - max`: the lower bound changes no answer but turns each lookup into a short range scan
 * of the (camera_id, start_ms) index instead of every earlier span.
 */
export const IDENTITY_SPAN_MAX_MS = 691_200_000;
export const AUDIO_LABEL_SPAN_MAX_MS = 86_400_000;

export function captionHeldOutSql(
  kind: VlmSubjectKind,
  camera: unknown,
  start: unknown,
  end: unknown,
  subjectId?: unknown,
): SQL {
  const to = sql`MAX(COALESCE(${end}, 9007199254740991), ${start} + 1)`;
  if (kind === "track") {
    return sql`EXISTS (SELECT 1 FROM identity_spans hs WHERE hs.held_out = 1
        AND (hs.camera_id IS NULL OR hs.camera_id = ${camera})
        AND hs.start_ms > ${start} - ${sql.raw(String(IDENTITY_SPAN_MAX_MS))}
        AND hs.start_ms < ${to} AND hs.end_ms > ${start})`;
  }
  const episode =
    subjectId === undefined
      ? sql`be.camera_id = ${camera} AND be.start_ms = ${start}`
      : sql`be.id = ${subjectId}`;
  const trackHeldOut = captionHeldOutSql(
    "track",
    sql`bt.camera_id`,
    sql`bt.start_ms`,
    sql`bt.end_ms`,
  );
  return sql`(EXISTS (SELECT 1 FROM audio_label_spans hs WHERE hs.held_out = 1
        AND hs.camera_id = ${camera}
        AND hs.start_ms > ${start} - ${sql.raw(String(AUDIO_LABEL_SPAN_MAX_MS))}
        AND hs.start_ms < ${to} AND hs.end_ms > ${start})
      OR EXISTS (SELECT 1 FROM bark_episodes be JOIN tracks bt ON bt.id = be.track_id
        WHERE ${episode} AND ${trackHeldOut}))`;
}

/** The caption row's subject lies in held-out time (captionHeldOutSql). */
export function isCaptionHeldOut(
  db: Db,
  row: Pick<CaptionRow, "subjectKind" | "subjectId" | "cameraId" | "startMs" | "endMs">,
): boolean {
  const hit = db.get<{ hit: number }>(
    sql`SELECT ${captionHeldOutSql(row.subjectKind, row.cameraId, row.startMs, row.endMs, row.subjectId)} AS hit`,
  );
  return hit?.hit === 1;
}

/** The subject's caption unless it lies in held-out time (what GET /api/captions serves). */
export function visibleCaptionOf(db: Db, kind: VlmSubjectKind, id: number): CaptionRow | undefined {
  const row = captionOf(db, kind, id);
  return row && !isCaptionHeldOut(db, row) ? row : undefined;
}

/**
 * The captions lists embed (track and bark episode summaries), by subject id, in one query:
 * subjects without a caption or in held-out time are missing from the map.
 */
export function captionSummariesOf(
  db: Db,
  kind: VlmSubjectKind,
  ids: readonly number[],
): Map<number, CaptionSummary> {
  const out = new Map<number, CaptionSummary>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 500) {
    const rows = db
      .select({
        subjectId: captions.subjectId,
        id: captions.id,
        text: captions.text,
        model: captions.model,
        createdMs: captions.createdMs,
        provider: captions.provider,
      })
      .from(captions)
      .where(
        and(
          eq(captions.subjectKind, kind),
          inArray(captions.subjectId, unique.slice(i, i + 500)),
          sql`NOT ${captionHeldOutSql(kind, captions.cameraId, captions.startMs, captions.endMs, captions.subjectId)}`,
        ),
      )
      .all();
    for (const { subjectId, ...summary } of rows) out.set(subjectId, summary);
  }
  return out;
}

/** The subject's camera and time span; null when it does not exist or is still open. */
export function subjectSpan(
  db: Db,
  kind: VlmSubjectKind,
  id: number,
): {
  cameraId: string;
  startMs: number;
  endMs: number;
  trackId: number | null;
  class?: string;
} | null {
  if (kind === "track") {
    const row = db
      .select({
        cameraId: tracks.cameraId,
        startMs: tracks.startMs,
        endMs: tracks.endMs,
        class: tracks.class,
      })
      .from(tracks)
      .where(eq(tracks.id, id))
      .get();
    if (!row || row.endMs === null) return null;
    return {
      cameraId: row.cameraId,
      startMs: row.startMs,
      endMs: row.endMs,
      trackId: id,
      class: row.class,
    };
  }
  const row = db
    .select({
      cameraId: barkEpisodes.cameraId,
      startMs: barkEpisodes.startMs,
      endMs: barkEpisodes.endMs,
      trackId: barkEpisodes.trackId,
    })
    .from(barkEpisodes)
    .where(eq(barkEpisodes.id, id))
    .get();
  if (!row || row.endMs === null) return null;
  return { cameraId: row.cameraId, startMs: row.startMs, endMs: row.endMs, trackId: row.trackId };
}

export interface BackfillCandidate {
  kind: VlmSubjectKind;
  id: number;
  cameraId: string;
  startMs: number;
  endMs: number;
}

/**
 * Closed past subjects without a job that start in [fromMs, toMs) and ended by `nowMs`: dog
 * tracks of at least minTrackMs and bark episodes (each only when asked for), newest first, at
 * most `max` of them.
 */
export function backfillCandidates(
  db: Db,
  q: {
    fromMs: number;
    toMs: number;
    nowMs: number;
    minTrackMs: number;
    tracks: boolean;
    barks: boolean;
    max: number;
  },
): BackfillCandidate[] {
  const noJob = (kind: VlmSubjectKind, id: typeof tracks.id | typeof barkEpisodes.id) =>
    notExists(
      db
        .select({ one: sql`1` })
        .from(vlmJobs)
        .where(and(eq(vlmJobs.subjectKind, kind), eq(vlmJobs.subjectId, id))),
    );
  const out: BackfillCandidate[] = [];
  if (q.tracks) {
    const rows = db
      .select({
        id: tracks.id,
        cameraId: tracks.cameraId,
        startMs: tracks.startMs,
        endMs: tracks.endMs,
      })
      .from(tracks)
      .where(
        and(
          eq(tracks.class, "dog"),
          gte(tracks.startMs, q.fromMs),
          lt(tracks.startMs, q.toMs),
          isNotNull(tracks.endMs),
          lte(tracks.endMs, q.nowMs),
          gte(sql`${tracks.endMs} - ${tracks.startMs}`, q.minTrackMs),
          noJob("track", tracks.id),
        ),
      )
      .orderBy(desc(tracks.startMs), desc(tracks.id))
      .limit(q.max)
      .all();
    for (const r of rows) out.push({ kind: "track", ...r, endMs: r.endMs as number });
  }
  if (q.barks) {
    const rows = db
      .select({
        id: barkEpisodes.id,
        cameraId: barkEpisodes.cameraId,
        startMs: barkEpisodes.startMs,
        endMs: barkEpisodes.endMs,
      })
      .from(barkEpisodes)
      .where(
        and(
          gte(barkEpisodes.startMs, q.fromMs),
          lt(barkEpisodes.startMs, q.toMs),
          isNotNull(barkEpisodes.endMs),
          lte(barkEpisodes.endMs, q.nowMs),
          noJob("bark", barkEpisodes.id),
        ),
      )
      .orderBy(desc(barkEpisodes.startMs), desc(barkEpisodes.id))
      .limit(q.max)
      .all();
    for (const r of rows) out.push({ kind: "bark", ...r, endMs: r.endMs as number });
  }
  out.sort((a, b) => b.startMs - a.startMs || b.id - a.id);
  return out.slice(0, q.max);
}

/** Queue a subject once (a subject that has a job keeps it). Returns the job row. */
export function insertJob(
  db: Db,
  job: { kind: VlmSubjectKind; id: number; cameraId: string; startMs: number; endMs: number },
  nowMs: number,
): JobRow | undefined {
  db.insert(vlmJobs)
    .values({
      subjectKind: job.kind,
      subjectId: job.id,
      cameraId: job.cameraId,
      startMs: job.startMs,
      endMs: job.endMs,
      state: "queued",
      enqueuedMs: nowMs,
    })
    .onConflictDoNothing()
    .run();
  return jobOf(db, job.kind, job.id);
}

/** Queue a subject again (regenerate): its job restarts from scratch. */
export function requeueJob(
  db: Db,
  job: { kind: VlmSubjectKind; id: number; cameraId: string; startMs: number; endMs: number },
  nowMs: number,
): JobRow | undefined {
  db.insert(vlmJobs)
    .values({
      subjectKind: job.kind,
      subjectId: job.id,
      cameraId: job.cameraId,
      startMs: job.startMs,
      endMs: job.endMs,
      state: "queued",
      enqueuedMs: nowMs,
    })
    .onConflictDoUpdate({
      target: [vlmJobs.subjectKind, vlmJobs.subjectId],
      set: {
        state: "queued",
        reason: null,
        attempts: 0,
        enqueuedMs: nowMs,
        startedMs: null,
        finishedMs: null,
        cameraId: job.cameraId,
        startMs: job.startMs,
        endMs: job.endMs,
      },
    })
    .run();
  return jobOf(db, job.kind, job.id);
}

export function finishJob(
  db: Db,
  id: number,
  state: "done" | "failed" | "skipped",
  reason: string | null,
  nowMs: number,
): void {
  db.update(vlmJobs)
    .set({ state, reason: reason?.slice(0, REASON_MAX) ?? null, finishedMs: nowMs })
    .where(eq(vlmJobs.id, id))
    .run();
}

/** Jobs that crashed mid-run go back to the queue. */
export function requeueRunning(db: Db): number {
  return db
    .update(vlmJobs)
    .set({ state: "queued", startedMs: null })
    .where(eq(vlmJobs.state, "running"))
    .run().changes;
}

/** Skip the oldest queued jobs beyond `cap` (reason backlog). */
export function trimBacklog(db: Db, cap: number, nowMs: number): number {
  const queued = db
    .select({ id: vlmJobs.id })
    .from(vlmJobs)
    .where(eq(vlmJobs.state, "queued"))
    .orderBy(asc(vlmJobs.enqueuedMs), asc(vlmJobs.id))
    .all();
  const excess = queued.length - cap;
  if (excess <= 0) return 0;
  const ids = queued.slice(0, excess).map((r) => r.id);
  db.update(vlmJobs)
    .set({ state: "skipped", reason: "backlog", finishedMs: nowMs })
    .where(inArray(vlmJobs.id, ids))
    .run();
  return ids.length;
}

export function queuedJobs(db: Db): JobRow[] {
  return db
    .select()
    .from(vlmJobs)
    .where(eq(vlmJobs.state, "queued"))
    .orderBy(asc(vlmJobs.enqueuedMs), asc(vlmJobs.id))
    .all();
}

export function queuedCount(db: Db): number {
  return db.select({ n: count() }).from(vlmJobs).where(eq(vlmJobs.state, "queued")).get()?.n ?? 0;
}

/** Jobs started since `sinceMs` (the hourly cap). */
export function startedSince(db: Db, sinceMs: number): number {
  return (
    db
      .select({ n: count() })
      .from(vlmJobs)
      .where(and(isNotNull(vlmJobs.startedMs), gte(vlmJobs.startedMs, sinceMs)))
      .get()?.n ?? 0
  );
}

export interface JobStats {
  done: number;
  failed: number;
  skipped: number;
  lastJobMs: number | null;
}

export function jobStatsSince(db: Db, sinceMs: number): JobStats {
  const rows = db
    .select({ state: vlmJobs.state, n: count() })
    .from(vlmJobs)
    .where(and(isNotNull(vlmJobs.finishedMs), gte(vlmJobs.finishedMs, sinceMs)))
    .groupBy(vlmJobs.state)
    .all();
  const n = (s: string) => rows.find((r) => r.state === s)?.n ?? 0;
  const last = db
    .select({ ms: sql<number | null>`max(${vlmJobs.finishedMs})` })
    .from(vlmJobs)
    .get();
  return {
    done: n("done"),
    failed: n("failed"),
    skipped: n("skipped"),
    lastJobMs: last?.ms ?? null,
  };
}

/** Median latency of captions written since `sinceMs`. */
export function latencyP50Since(db: Db, sinceMs: number): number | null {
  const values = db
    .select({ ms: captions.latencyMs })
    .from(captions)
    .where(gte(captions.createdMs, sinceMs))
    .orderBy(asc(captions.latencyMs))
    .all()
    .map((r) => r.ms);
  if (values.length === 0) return null;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 1
    ? (values[mid] as number)
    : ((values[mid - 1] as number) + (values[mid] as number)) / 2;
}

/** Delete captions and finished jobs of subjects older than `beforeMs`. */
export function pruneOlderThan(db: Db, beforeMs: number): { captions: number; jobs: number } {
  const c = db.delete(captions).where(lt(captions.startMs, beforeMs)).run().changes;
  const j = db
    .delete(vlmJobs)
    .where(
      and(lt(vlmJobs.startMs, beforeMs), inArray(vlmJobs.state, ["done", "failed", "skipped"])),
    )
    .run().changes;
  return { captions: c, jobs: j };
}

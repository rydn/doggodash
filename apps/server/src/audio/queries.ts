// Audio read and write queries for the routes (design-6). Pure over the database: no file
// access, no HTTP. Rows map to the shared contracts in @doggodash/shared/api/audio.
import {
  audioCoverage,
  audioLabelSpans,
  audioLabels,
  barkEpisodes,
  type Db,
  tracks,
} from "@doggodash/db";
import {
  AUDIO_LABEL_MAX_MS,
  AUDIO_LABEL_SPAN_MAX_MS,
  type AudioLabel,
  type AudioLabelCreate,
  type AudioLabelPatch,
  type AudioLabelSpan,
  type AudioLabelSpanCreate,
  type AudioLabelSpanPatch,
  type AudioLabelsQuery,
  type AudioMarkers,
  type BarkEpisodeDetail,
  type BarkReview,
  type EpisodeList,
  type EpisodesQuery,
  encodeEpisodeCursor,
  kindPeaksSchema,
  reviewForLabel,
  windowScoresSchema,
} from "@doggodash/shared";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { HttpError } from "../http/errors.js";
import { captionSummariesOf } from "../vlm/queries.js";

const summaryColumns = {
  id: barkEpisodes.id,
  cameraId: barkEpisodes.cameraId,
  startMs: barkEpisodes.startMs,
  endMs: barkEpisodes.endMs,
  kind: barkEpisodes.kind,
  barkCount: barkEpisodes.barkCount,
  confidence: barkEpisodes.confidence,
  peakScore: barkEpisodes.peakScore,
  attribution: barkEpisodes.attribution,
  trackId: barkEpisodes.trackId,
  attributionConfidence: barkEpisodes.attributionConfidence,
  review: barkEpisodes.review,
  duplicateOfId: barkEpisodes.duplicateOfId,
  clipStartMs: barkEpisodes.clipStartMs,
  clipEndMs: barkEpisodes.clipEndMs,
  endReason: barkEpisodes.endReason,
};

export type EpisodeListQuery = Omit<EpisodesQuery, "cursor"> & {
  /** Decoded cursor: rows strictly older than this (startMs, id). */
  after: { startMs: number; id: number } | null;
};

export interface EpisodeListOptions {
  /**
   * Embed each episode's caption (null without one or in held-out time) in one batched query, so
   * the home feed never asks per row. The list routes always pass true: captions already stored
   * are shown whatever the provider or its state (each names its provider and model). False
   * skips all caption work: caption null.
   * A caption never hides or filters an episode.
   */
  captions: boolean;
}

/** Newest first, keyset paged on (start_ms, id); from/to select episodes STARTING in [from, to). */
export function listEpisodes(
  db: Db,
  q: EpisodeListQuery,
  opts: EpisodeListOptions = { captions: false },
): EpisodeList {
  const t = barkEpisodes;
  const where: (SQL | undefined)[] = [
    q.cameraId === undefined ? undefined : eq(t.cameraId, q.cameraId),
    q.kind === undefined ? undefined : eq(t.kind, q.kind),
    q.attribution === undefined ? undefined : eq(t.attribution, q.attribution),
    q.review === undefined ? undefined : eq(t.review, q.review),
    q.from === undefined ? undefined : gte(t.startMs, q.from),
    q.to === undefined ? undefined : lt(t.startMs, q.to),
    q.after === null
      ? undefined
      : or(
          lt(t.startMs, q.after.startMs),
          and(eq(t.startMs, q.after.startMs), lt(t.id, q.after.id)),
        ),
  ];
  const rows = db
    .select(summaryColumns)
    .from(t)
    .where(and(...where))
    .orderBy(desc(t.startMs), desc(t.id))
    .limit(q.limit + 1)
    .all();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  const captions = opts.captions
    ? captionSummariesOf(
        db,
        "bark",
        page.map((r) => r.id),
      )
    : null;
  return {
    items: page.map((row) => ({ ...row, caption: captions?.get(row.id) ?? null })),
    nextCursor: rows.length > q.limit && last ? encodeEpisodeCursor(last) : null,
  };
}

const labelColumns = {
  id: audioLabels.id,
  cameraId: audioLabels.cameraId,
  episodeId: audioLabels.episodeId,
  startMs: audioLabels.startMs,
  endMs: audioLabels.endMs,
  label: audioLabels.label,
  barkCount: audioLabels.barkCount,
  source: audioLabels.source,
  note: audioLabels.note,
  createdMs: audioLabels.createdMs,
  updatedMs: audioLabels.updatedMs,
};

export function getLabel(db: Db, labelId: number): AudioLabel | null {
  return db.select(labelColumns).from(audioLabels).where(eq(audioLabels.id, labelId)).get() ?? null;
}

function parseJson<T>(text: string | null, parse: (value: unknown) => T | null): T | null {
  if (text === null) return null;
  try {
    return parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Candidates (dog tracks) within this window of an episode when none says otherwise. */
export const DEFAULT_ATTRIBUTION_WINDOW_MS = 5_000;
const MAX_CANDIDATES = 10;

/** One episode with its scores, label and the dog tracks that could have made the sound. */
export function episodeDetail(
  db: Db,
  episodeId: number,
  windowMs = DEFAULT_ATTRIBUTION_WINDOW_MS,
): BarkEpisodeDetail | null {
  const row = db
    .select({
      ...summaryColumns,
      peaks: barkEpisodes.peaks,
      scores: barkEpisodes.scores,
      meanScore: barkEpisodes.meanScore,
      peakMs: barkEpisodes.peakMs,
      peakDbfs: barkEpisodes.peakDbfs,
      windows: barkEpisodes.windows,
      positiveWindows: barkEpisodes.positiveWindows,
      tagger: barkEpisodes.tagger,
      headVersion: barkEpisodes.headVersion,
      continuationOfId: barkEpisodes.continuationOfId,
    })
    .from(barkEpisodes)
    .where(eq(barkEpisodes.id, episodeId))
    .get();
  if (!row) return null;
  const { peaks, scores, ...rest } = row;
  const label = db
    .select(labelColumns)
    .from(audioLabels)
    .where(eq(audioLabels.episodeId, episodeId))
    .get();
  const epEnd = row.endMs ?? row.startMs;
  const tracksNear = db
    .select({
      id: tracks.id,
      cameraId: tracks.cameraId,
      startMs: tracks.startMs,
      endMs: tracks.endMs,
      lastSeenMs: tracks.lastSeenMs,
    })
    .from(tracks)
    .where(
      and(
        eq(tracks.class, "dog"),
        lt(tracks.startMs, epEnd + windowMs),
        or(isNull(tracks.endMs), gt(tracks.endMs, row.startMs - windowMs)),
      ),
    )
    .orderBy(asc(tracks.startMs))
    .limit(200)
    .all();
  const span = Math.max(epEnd - row.startMs, 1);
  const candidates = tracksNear
    .map((tr) => {
      const from = Math.max(row.startMs, tr.startMs - windowMs);
      const to = Math.min(Math.max(epEnd, row.startMs + 1), (tr.endMs ?? tr.lastSeenMs) + windowMs);
      return {
        trackId: tr.id,
        cameraId: tr.cameraId,
        overlap: Math.min(1, Math.max(0, (to - from) / span)),
      };
    })
    .filter((c) => c.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap || a.trackId - b.trackId)
    .slice(0, MAX_CANDIDATES);
  return {
    ...rest,
    peaks: parseJson(peaks, (v) => {
      const r = kindPeaksSchema.safeParse(v);
      return r.success ? r.data : null;
    }),
    scores: parseJson(scores, (v) => {
      const r = windowScoresSchema.safeParse(v);
      return r.success ? r.data : null;
    }),
    label: label ?? null,
    candidates,
  };
}

/** Episodes, labels and audio coverage overlapping [from, to), oldest first. */
export function markers(db: Db, cameraId: string, from: number, to: number): AudioMarkers {
  const episodes = db
    .select({
      id: barkEpisodes.id,
      startMs: barkEpisodes.startMs,
      endMs: barkEpisodes.endMs,
      kind: barkEpisodes.kind,
      review: barkEpisodes.review,
    })
    .from(barkEpisodes)
    .where(
      and(
        eq(barkEpisodes.cameraId, cameraId),
        lt(barkEpisodes.startMs, to),
        or(isNull(barkEpisodes.endMs), gt(barkEpisodes.endMs, from)),
      ),
    )
    .orderBy(asc(barkEpisodes.startMs), asc(barkEpisodes.id))
    .all();
  const labels = db
    .select({
      id: audioLabels.id,
      startMs: audioLabels.startMs,
      endMs: audioLabels.endMs,
      label: audioLabels.label,
    })
    .from(audioLabels)
    .where(
      and(
        eq(audioLabels.cameraId, cameraId),
        lt(audioLabels.startMs, to),
        gte(audioLabels.endMs, from),
      ),
    )
    .orderBy(asc(audioLabels.startMs), asc(audioLabels.id))
    .all();
  const coverage = db
    .select({
      startMs: audioCoverage.startMs,
      endMs: audioCoverage.endMs,
      state: audioCoverage.state,
    })
    .from(audioCoverage)
    .where(
      and(
        eq(audioCoverage.cameraId, cameraId),
        lt(audioCoverage.startMs, to),
        gt(audioCoverage.endMs, from),
      ),
    )
    .orderBy(asc(audioCoverage.startMs), asc(audioCoverage.id))
    .all();
  return { episodes, labels, coverage };
}

// ---------------------------------------------------------------------------------------------
// Labels

export function listLabels(db: Db, q: AudioLabelsQuery): AudioLabel[] {
  return db
    .select(labelColumns)
    .from(audioLabels)
    .where(
      and(
        q.cameraId === undefined ? undefined : eq(audioLabels.cameraId, q.cameraId),
        lt(audioLabels.startMs, q.to),
        gte(audioLabels.endMs, q.from),
      ),
    )
    .orderBy(asc(audioLabels.startMs), asc(audioLabels.id))
    .all();
}

function setReview(db: Db, episodeId: number, review: BarkReview): void {
  db.update(barkEpisodes).set({ review }).where(eq(barkEpisodes.id, episodeId)).run();
}

/** The episode a label reviewed changed (SSE bark.updated); null for manual labels. */
export interface LabelChange {
  label: AudioLabel;
  episodeId: number | null;
}

/**
 * Create a label. With an episodeId it upserts that episode's label (one per episode) and sets
 * the episode's review from it.
 */
export function createLabel(db: Db, body: AudioLabelCreate, nowMs: number): LabelChange {
  return db.transaction((tx) => {
    let kind: (typeof barkEpisodes.$inferSelect)["kind"] | null = null;
    if (body.episodeId !== undefined) {
      const ep = tx
        .select({ kind: barkEpisodes.kind, cameraId: barkEpisodes.cameraId })
        .from(barkEpisodes)
        .where(eq(barkEpisodes.id, body.episodeId))
        .get();
      if (!ep) throw new HttpError(404, "not_found", "unknown episode");
      if (ep.cameraId !== body.cameraId) {
        throw new HttpError(400, "invalid_request", "episodeId: belongs to another camera");
      }
      kind = ep.kind;
    }
    const existing =
      body.episodeId === undefined
        ? undefined
        : tx
            .select({ id: audioLabels.id })
            .from(audioLabels)
            .where(eq(audioLabels.episodeId, body.episodeId))
            .get();
    let id: number;
    if (existing) {
      tx.update(audioLabels)
        .set({
          startMs: body.startMs,
          endMs: body.endMs,
          label: body.label,
          barkCount: body.barkCount ?? null,
          note: body.note ?? null,
          updatedMs: nowMs,
        })
        .where(eq(audioLabels.id, existing.id))
        .run();
      id = existing.id;
    } else {
      id = tx
        .insert(audioLabels)
        .values({
          cameraId: body.cameraId,
          episodeId: body.episodeId ?? null,
          startMs: body.startMs,
          endMs: body.endMs,
          label: body.label,
          barkCount: body.barkCount ?? null,
          source: body.episodeId === undefined ? "manual" : "episode",
          note: body.note ?? null,
          createdMs: nowMs,
          updatedMs: nowMs,
        })
        .returning({ id: audioLabels.id })
        .get().id;
    }
    if (body.episodeId !== undefined && kind !== null) {
      setReview(tx, body.episodeId, reviewForLabel(kind, body.label));
    }
    const label = getLabel(tx, id);
    if (!label) throw new Error("label vanished");
    return { label, episodeId: body.episodeId ?? null };
  });
}

/** Patch a label; null: unknown. An episode label's review follows its label. */
export function patchLabel(
  db: Db,
  labelId: number,
  patch: AudioLabelPatch,
  nowMs: number,
): LabelChange | null {
  return db.transaction((tx) => {
    const current = getLabel(tx, labelId);
    if (!current) return null;
    const next = {
      startMs: patch.startMs ?? current.startMs,
      endMs: patch.endMs ?? current.endMs,
      label: patch.label ?? current.label,
      barkCount: patch.barkCount === undefined ? current.barkCount : patch.barkCount,
      note: patch.note === undefined ? current.note : patch.note,
    };
    if (next.endMs < next.startMs) {
      throw new HttpError(400, "invalid_request", "endMs: must not be before startMs");
    }
    if (next.endMs - next.startMs > AUDIO_LABEL_MAX_MS) {
      throw new HttpError(
        400,
        "invalid_request",
        "endMs: must be at most 10 minutes after startMs",
      );
    }
    tx.update(audioLabels)
      .set({ ...next, updatedMs: nowMs })
      .where(eq(audioLabels.id, labelId))
      .run();
    if (current.episodeId !== null) {
      const ep = tx
        .select({ kind: barkEpisodes.kind })
        .from(barkEpisodes)
        .where(eq(barkEpisodes.id, current.episodeId))
        .get();
      if (ep) setReview(tx, current.episodeId, reviewForLabel(ep.kind, next.label));
    }
    const label = getLabel(tx, labelId);
    if (!label) throw new Error("label vanished");
    return { label, episodeId: current.episodeId };
  });
}

/** Delete a label (an episode's returns to unreviewed); null: unknown. */
export function deleteLabel(db: Db, labelId: number): LabelChange | null {
  return db.transaction((tx) => {
    const current = getLabel(tx, labelId);
    if (!current) return null;
    tx.delete(audioLabels).where(eq(audioLabels.id, labelId)).run();
    if (current.episodeId !== null) setReview(tx, current.episodeId, "unreviewed");
    return { label: current, episodeId: current.episodeId };
  });
}

// ---------------------------------------------------------------------------------------------
// Labelled spans

const spanColumns = {
  id: audioLabelSpans.id,
  cameraId: audioLabelSpans.cameraId,
  startMs: audioLabelSpans.startMs,
  endMs: audioLabelSpans.endMs,
  complete: audioLabelSpans.complete,
  heldOut: audioLabelSpans.heldOut,
  note: audioLabelSpans.note,
  createdMs: audioLabelSpans.createdMs,
  updatedMs: audioLabelSpans.updatedMs,
};

type SpanRow = Omit<AudioLabelSpan, "counts">;

/** Episodes starting in the span, the unreviewed ones among them, and labels starting in it. */
export function spanCounts(db: Db, span: Pick<SpanRow, "cameraId" | "startMs" | "endMs">) {
  const inEpisodes = and(
    eq(barkEpisodes.cameraId, span.cameraId),
    gte(barkEpisodes.startMs, span.startMs),
    lt(barkEpisodes.startMs, span.endMs),
  );
  const ep = db
    .select({
      episodes: sql<number>`count(*)`,
      unreviewed: sql<number>`coalesce(sum(${barkEpisodes.review} = 'unreviewed'), 0)`,
    })
    .from(barkEpisodes)
    .where(inEpisodes)
    .get();
  const lb = db
    .select({ labels: sql<number>`count(*)` })
    .from(audioLabels)
    .where(
      and(
        eq(audioLabels.cameraId, span.cameraId),
        gte(audioLabels.startMs, span.startMs),
        lt(audioLabels.startMs, span.endMs),
      ),
    )
    .get();
  return {
    episodes: Number(ep?.episodes ?? 0),
    unreviewed: Number(ep?.unreviewed ?? 0),
    labels: Number(lb?.labels ?? 0),
  };
}

function withCounts(db: Db, row: SpanRow): AudioLabelSpan {
  return { ...row, counts: spanCounts(db, row) };
}

export function getSpan(db: Db, spanId: number): AudioLabelSpan | null {
  const row = db
    .select(spanColumns)
    .from(audioLabelSpans)
    .where(eq(audioLabelSpans.id, spanId))
    .get();
  return row ? withCounts(db, row) : null;
}

export function listSpans(db: Db, cameraId: string | undefined): AudioLabelSpan[] {
  return db
    .select(spanColumns)
    .from(audioLabelSpans)
    .where(cameraId === undefined ? undefined : eq(audioLabelSpans.cameraId, cameraId))
    .orderBy(asc(audioLabelSpans.startMs), asc(audioLabelSpans.id))
    .all()
    .map((row) => withCounts(db, row));
}

/** Spans by id (any of them may be missing from the result). */
export function spansByIds(db: Db, ids: readonly number[]): AudioLabelSpan[] {
  if (ids.length === 0) return [];
  return db
    .select(spanColumns)
    .from(audioLabelSpans)
    .where(inArray(audioLabelSpans.id, [...ids]))
    .orderBy(asc(audioLabelSpans.startMs), asc(audioLabelSpans.id))
    .all()
    .map((row) => withCounts(db, row));
}

export function heldOutSpans(db: Db): AudioLabelSpan[] {
  return db
    .select(spanColumns)
    .from(audioLabelSpans)
    .where(eq(audioLabelSpans.heldOut, true))
    .orderBy(asc(audioLabelSpans.startMs), asc(audioLabelSpans.id))
    .all()
    .map((row) => withCounts(db, row));
}

/**
 * Create a span. Spans of the camera that overlap it merge into the oldest of them (touching
 * spans stay separate, so a day can be marked hour by hour). A merged span that grew is not
 * complete any more; it is held out if any part was.
 */
export function createSpan(db: Db, body: AudioLabelSpanCreate, nowMs: number): AudioLabelSpan {
  return db.transaction((tx) => {
    const overlapping = tx
      .select(spanColumns)
      .from(audioLabelSpans)
      .where(
        and(
          eq(audioLabelSpans.cameraId, body.cameraId),
          lt(audioLabelSpans.startMs, body.endMs),
          gt(audioLabelSpans.endMs, body.startMs),
        ),
      )
      .orderBy(asc(audioLabelSpans.id))
      .all();
    const keep = overlapping[0];
    if (!keep) {
      const id = tx
        .insert(audioLabelSpans)
        .values({
          cameraId: body.cameraId,
          startMs: body.startMs,
          endMs: body.endMs,
          complete: false,
          heldOut: body.heldOut ?? false,
          note: body.note ?? null,
          createdMs: nowMs,
          updatedMs: nowMs,
        })
        .returning({ id: audioLabelSpans.id })
        .get().id;
      const created = getSpan(tx, id);
      if (!created) throw new Error("span vanished");
      return created;
    }
    const startMs = Math.min(body.startMs, ...overlapping.map((s) => s.startMs));
    const endMs = Math.max(body.endMs, ...overlapping.map((s) => s.endMs));
    if (endMs - startMs > AUDIO_LABEL_SPAN_MAX_MS) {
      throw new HttpError(400, "invalid_request", "the merged span would exceed 24 hours");
    }
    const grew = startMs < keep.startMs || endMs > keep.endMs;
    const complete = overlapping.length === 1 && !grew ? keep.complete : false;
    tx.delete(audioLabelSpans)
      .where(
        inArray(
          audioLabelSpans.id,
          overlapping.slice(1).map((s) => s.id),
        ),
      )
      .run();
    tx.update(audioLabelSpans)
      .set({
        startMs,
        endMs,
        complete,
        heldOut: body.heldOut === true || overlapping.some((s) => s.heldOut),
        note: body.note ?? overlapping.find((s) => s.note !== null)?.note ?? null,
        updatedMs: nowMs,
      })
      .where(eq(audioLabelSpans.id, keep.id))
      .run();
    const merged = getSpan(tx, keep.id);
    if (!merged) throw new Error("span vanished");
    return merged;
  });
}

/**
 * Patch a span; null: unknown. complete: true needs every episode inside reviewed (409
 * unreviewed_episodes). Moving an edge clears complete unless the patch sets it.
 */
export function patchSpan(
  db: Db,
  spanId: number,
  patch: AudioLabelSpanPatch,
  nowMs: number,
): AudioLabelSpan | null {
  return db.transaction((tx) => {
    const current = tx
      .select(spanColumns)
      .from(audioLabelSpans)
      .where(eq(audioLabelSpans.id, spanId))
      .get();
    if (!current) return null;
    const startMs = patch.startMs ?? current.startMs;
    const endMs = patch.endMs ?? current.endMs;
    if (endMs <= startMs) {
      throw new HttpError(400, "invalid_request", "endMs: must be after startMs");
    }
    if (endMs - startMs > AUDIO_LABEL_SPAN_MAX_MS) {
      throw new HttpError(400, "invalid_request", "endMs: must be at most 24 hours after startMs");
    }
    const moved = startMs !== current.startMs || endMs !== current.endMs;
    if (moved) {
      const clash = tx
        .select({ id: audioLabelSpans.id })
        .from(audioLabelSpans)
        .where(
          and(
            eq(audioLabelSpans.cameraId, current.cameraId),
            ne(audioLabelSpans.id, spanId),
            lt(audioLabelSpans.startMs, endMs),
            gt(audioLabelSpans.endMs, startMs),
          ),
        )
        .get();
      if (clash) {
        throw new HttpError(409, "span_overlap", "the span would overlap another span");
      }
    }
    const complete = patch.complete ?? (moved ? false : current.complete);
    if (patch.complete === true) {
      const counts = spanCounts(tx, { cameraId: current.cameraId, startMs, endMs });
      if (counts.unreviewed > 0) {
        throw new HttpError(
          409,
          "unreviewed_episodes",
          `${counts.unreviewed} episode(s) in the span are not reviewed yet`,
        );
      }
    }
    tx.update(audioLabelSpans)
      .set({
        startMs,
        endMs,
        complete,
        heldOut: patch.heldOut ?? current.heldOut,
        note: patch.note === undefined ? current.note : patch.note,
        updatedMs: nowMs,
      })
      .where(eq(audioLabelSpans.id, spanId))
      .run();
    return getSpan(tx, spanId);
  });
}

export function deleteSpan(db: Db, spanId: number): AudioLabelSpan | null {
  const span = getSpan(db, spanId);
  if (!span) return null;
  db.delete(audioLabelSpans).where(eq(audioLabelSpans.id, spanId)).run();
  return span;
}

// ---------------------------------------------------------------------------------------------
// Evaluation and export inputs

/** Episodes of the camera starting in [startMs, endMs) (raw detector output, review ignored). */
export function episodesForSpan(db: Db, span: Pick<SpanRow, "cameraId" | "startMs" | "endMs">) {
  return db
    .select({
      id: barkEpisodes.id,
      uuid: barkEpisodes.uuid,
      cameraId: barkEpisodes.cameraId,
      startMs: barkEpisodes.startMs,
      endMs: barkEpisodes.endMs,
      barkCount: barkEpisodes.barkCount,
      duplicateOfId: barkEpisodes.duplicateOfId,
    })
    .from(barkEpisodes)
    .where(
      and(
        eq(barkEpisodes.cameraId, span.cameraId),
        gte(barkEpisodes.startMs, span.startMs),
        lt(barkEpisodes.startMs, span.endMs),
      ),
    )
    .orderBy(asc(barkEpisodes.startMs), asc(barkEpisodes.id))
    .all();
}

/**
 * Episodes and labels of the camera overlapping [fromMs, toMs], wherever they start (an open
 * episode counts as its start instant). The export keeps its negatives clear of these.
 */
export function soundsOverlapping(db: Db, cameraId: string, fromMs: number, toMs: number) {
  const episodes = db
    .select({
      id: barkEpisodes.id,
      uuid: barkEpisodes.uuid,
      startMs: barkEpisodes.startMs,
      endMs: barkEpisodes.endMs,
    })
    .from(barkEpisodes)
    .where(
      and(
        eq(barkEpisodes.cameraId, cameraId),
        lte(barkEpisodes.startMs, toMs),
        sql`coalesce(${barkEpisodes.endMs}, ${barkEpisodes.startMs}) >= ${fromMs}`,
      ),
    )
    .all();
  const labels = db
    .select({ id: audioLabels.id, startMs: audioLabels.startMs, endMs: audioLabels.endMs })
    .from(audioLabels)
    .where(
      and(
        eq(audioLabels.cameraId, cameraId),
        lte(audioLabels.startMs, toMs),
        gte(audioLabels.endMs, fromMs),
      ),
    )
    .all();
  return { episodes, labels };
}

/** Labels of the camera starting in [startMs, endMs). */
export function labelsForSpan(db: Db, span: Pick<SpanRow, "cameraId" | "startMs" | "endMs">) {
  return db
    .select(labelColumns)
    .from(audioLabels)
    .where(
      and(
        eq(audioLabels.cameraId, span.cameraId),
        gte(audioLabels.startMs, span.startMs),
        lt(audioLabels.startMs, span.endMs),
      ),
    )
    .orderBy(asc(audioLabels.startMs), asc(audioLabels.id))
    .all();
}

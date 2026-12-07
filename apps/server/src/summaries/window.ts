// Window summary (docs/summaries-design.md 1.2): what happened on one camera (or every camera)
// in [from, to): recording facts by tier, dogs by dog key, people and other animals, barks,
// behaviours and the notable captions. Used by the timeline's hour sheet and, per camera, by
// the digest.
//
// Rules: barks follow the stats counting rule (stats/sources.ts episodesIn) and are never
// filtered by caption, held-out time or VLM state; dog identity goes through dogKeySql (a track
// starting in a held-out span is key -2, never named); behaviours come from
// listKeyedBehaviourSegments (held-out excluded, dog from the track's dogKeySql too); captions
// are read with captionHeldOutSql in the same statement. Existing captions stay visible whatever vlm.enabled (coordinator decision).
import { cameras, captions, type DbHandle, DOG_KEY_OTHER_ANIMAL } from "@doggodash/db";
import {
  type Behaviour,
  CAPTION_BEHAVIOUR_MIN_SCORE,
  type CaptionHit,
  NOTABLE_CAPTIONS_MAX,
  type Settings,
  type TierMs,
  VLM_BEHAVIOURS,
  type VlmBehaviour,
  type VlmSubjectKind,
  WINDOW_LONGEST_BOUTS,
  type WindowBout,
  type WindowSummary,
} from "@doggodash/shared";
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import { type KeyedBehaviourSegment, listKeyedBehaviourSegments } from "../behaviour/queries.js";
import { RANK_ACTIVE, RANK_QUIET, tierName } from "../retention/tiers.js";
import { clip, type Interval, totalMs, union } from "../stats/intervals.js";
import { dogTrackSpansIn, episodesIn, type SourceEpisode, trackSpansIn } from "../stats/sources.js";
import { captionHeldOutSql } from "../vlm/queries.js";
import { forEachRankedSegment } from "./recording.js";

/** A VLM behaviour score at least this high makes a caption more notable (design 3.4). */
export const NOTABLE_BEHAVIOUR_SCORE = 0.6;
/** Notable captions per camera. */
export const NOTABLE_PER_CAMERA = 2;
const TEN_MIN_MS = 10 * 60_000;

export interface WindowQuery {
  /** null: every camera. */
  cameraId: string | null;
  from: number;
  to: number;
}

export interface WindowContext {
  settings: Settings;
  nowMs: number;
}

const emptyTierMs = (): TierMs => ({ quiet: 0, motion: 0, active: 0, dog: 0, pinned: 0 });

/** The cameras a window covers. */
function camerasOf(handle: DbHandle, cameraId: string | null): string[] {
  if (cameraId !== null) return [cameraId];
  return handle.db
    .select({ id: cameras.id })
    .from(cameras)
    .orderBy(asc(cameras.id))
    .all()
    .map((r) => r.id);
}

/** Recording facts of the segments starting in [from, to). */
async function recordingOf(
  handle: DbHandle,
  ctx: WindowContext,
  q: WindowQuery,
): Promise<WindowSummary["recording"]> {
  const out: WindowSummary["recording"] = {
    recordedMs: 0,
    analysedMs: 0,
    motionMs: 0,
    activeMs: 0,
    quietMs: 0,
    unsummarisedMs: 0,
    tierMs: emptyTierMs(),
  };
  await forEachRankedSegment(
    handle,
    ctx.settings,
    ctx.nowMs,
    { cameraId: q.cameraId, fromMs: q.from, toMs: q.to },
    (rows) => {
      for (const row of rows) {
        if (row.startMs < q.from) continue; // counted by the window it starts in
        const ms = row.endMs - row.startMs;
        out.recordedMs += ms;
        out.analysedMs += row.analysedMs;
        out.motionMs += row.motionMs;
        if (row.rank >= RANK_ACTIVE) out.activeMs += ms;
        if (row.rank === RANK_QUIET) out.quietMs += ms;
        if (!row.summarised) out.unsummarisedMs += ms;
        out.tierMs[tierName(row.rank)] += ms;
      }
    },
  );
  return out;
}

/** Dogs by key, people and other animals of the cameras, clipped to the window. */
function sightingsOf(handle: DbHandle, cameraIds: readonly string[], q: WindowQuery) {
  const conn = handle.db;
  const byKey = new Map<number, Interval[]>();
  const other: Interval[] = [];
  const persons: Interval[] = [];
  let personTracks = 0;
  for (const cameraId of cameraIds) {
    for (const t of dogTrackSpansIn(conn, cameraId, q.from, q.to)) {
      const iv = { start: t.startMs, end: t.endMs };
      if (t.dogKey === DOG_KEY_OTHER_ANIMAL) {
        other.push(iv);
        continue;
      }
      const list = byKey.get(t.dogKey);
      if (list === undefined) byKey.set(t.dogKey, [iv]);
      else list.push(iv);
    }
    for (const t of trackSpansIn(conn, cameraId, ["person", "bird"], q.from, q.to)) {
      const iv = { start: t.startMs, end: t.endMs };
      if (t.class === "person") {
        persons.push(iv);
        personTracks++;
      } else {
        other.push(iv);
      }
    }
  }
  const dogs: WindowSummary["dogs"] = [];
  for (const [dogKey, list] of byKey) {
    const clipped = clip(union(list), q.from, q.to);
    const first = clipped[0];
    const last = clipped[clipped.length - 1];
    if (first === undefined || last === undefined) continue;
    dogs.push({ dogKey, visibleMs: totalMs(clipped), firstMs: first.start, lastMs: last.end });
  }
  // Named dogs first (by key), then unknown (-1), then hidden (-2).
  dogs.sort((a, b) =>
    a.dogKey > 0 !== b.dogKey > 0
      ? a.dogKey > 0
        ? -1
        : 1
      : a.dogKey > 0
        ? a.dogKey - b.dogKey
        : b.dogKey - a.dogKey,
  );
  return {
    dogs,
    people: { visibleMs: totalMs(clip(union(persons), q.from, q.to)), tracks: personTracks },
    otherAnimals: { visibleMs: totalMs(clip(union(other), q.from, q.to)) },
  };
}

/**
 * Barks by the stats counting rule: episodes not rejected and not labelled not_dog / other_dog;
 * a duplicate (another camera's louder copy) is skipped for totals. Bouts are continuation
 * chains whose root starts in the window.
 */
export function barksOf(
  episodes: readonly SourceEpisode[],
  from: number,
  to: number,
): WindowSummary["barks"] {
  const counted = episodes.filter((e) => e.duplicateOfId === null);
  const byId = new Map(counted.map((e) => [e.id, e]));
  const rootOf = (e: SourceEpisode): SourceEpisode => {
    let cur = e;
    const seen = new Set<number>();
    while (cur.continuationOfId !== null && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = byId.get(cur.continuationOfId);
      if (parent === undefined) break;
      cur = parent;
    }
    return cur;
  };
  const bouts = new Map<number, WindowBout>();
  for (const e of counted) {
    const root = rootOf(e);
    if (root.startMs < from || root.startMs >= to) continue;
    const bout = bouts.get(root.id);
    if (bout === undefined) {
      bouts.set(root.id, {
        episodeId: root.id,
        cameraId: root.cameraId,
        startMs: root.startMs,
        durationMs: e.endMs - e.startMs,
        kind: root.kind,
      });
    } else {
      bout.durationMs += e.endMs - e.startMs;
    }
  }
  const longest = [...bouts.values()]
    .sort(
      (a, b) => b.durationMs - a.durationMs || a.startMs - b.startMs || a.episodeId - b.episodeId,
    )
    .slice(0, WINDOW_LONGEST_BOUTS);
  return {
    episodes: counted.filter((e) => e.startMs >= from && e.startMs < to).length,
    totalMs: totalMs(
      clip(
        counted.map((e) => ({ start: e.startMs, end: e.endMs })),
        from,
        to,
      ),
    ),
    longest,
  };
}

/** Milliseconds of a segment inside [from, to). */
function clippedMs(s: { startMs: number; endMs: number }, q: WindowQuery): number {
  return Math.max(0, Math.min(s.endMs, q.to) - Math.max(s.startMs, q.from));
}

function segmentsOf(handle: DbHandle, q: WindowQuery): KeyedBehaviourSegment[] {
  return listKeyedBehaviourSegments(handle.db, {
    from: q.from,
    to: q.to,
    ...(q.cameraId === null ? {} : { cameraId: q.cameraId }),
  });
}

/**
 * Behaviour segments (held-out excluded) grouped by dog and kind, clipped to the window. The dog
 * is the track's dog key (dogKeySql), so a track that started in a held-out span (-2) never
 * names its dog: its behaviours carry dogId null like any dog without an identity.
 */
function behavioursOf(handle: DbHandle, q: WindowQuery) {
  const segments = segmentsOf(handle, q);
  const groups = new Map<string, WindowSummary["behaviours"][number]>();
  for (const s of segments) {
    const key = `${s.dogId ?? ""}\u0000${s.kind}`;
    const ms = clippedMs(s, q);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        dogId: s.dogId,
        kind: s.kind,
        count: 1,
        totalMs: ms,
        firstStartMs: s.startMs,
      });
    } else {
      group.count++;
      group.totalMs += ms;
      group.firstStartMs = Math.min(group.firstStartMs, s.startMs);
    }
  }
  return {
    segments,
    behaviours: [...groups.values()].sort(
      (a, b) => a.firstStartMs - b.firstStartMs || a.kind.localeCompare(b.kind),
    ),
  };
}

export type BehaviourTotals = Map<Behaviour, { count: number; totalMs: number }>;

/**
 * Behaviour totals of the window by the track's dog key (> 0 a dog, -1 unknown, -2 hidden,
 * -3 other animal), clipped like the window summary's. The digest uses it so a hidden track's
 * behaviours stay apart from the unknown dog's.
 */
export function behaviourTotalsByKey(
  handle: DbHandle,
  q: WindowQuery,
): Map<number, BehaviourTotals> {
  const out = new Map<number, BehaviourTotals>();
  for (const s of segmentsOf(handle, q)) {
    let byKind = out.get(s.dogKey);
    if (byKind === undefined) {
      byKind = new Map();
      out.set(s.dogKey, byKind);
    }
    const t = byKind.get(s.kind) ?? { count: 0, totalMs: 0 };
    t.count += 1;
    t.totalMs += clippedMs(s, q);
    byKind.set(s.kind, t);
  }
  return out;
}

/** The behaviour the VLM scored highest when that is at least CAPTION_BEHAVIOUR_MIN_SCORE. */
export function topBehaviourOf(scores: Partial<Record<VlmBehaviour, number>>): {
  top: VlmBehaviour | null;
  score: number;
} {
  let top: VlmBehaviour | null = null;
  let best = 0;
  for (const b of VLM_BEHAVIOURS) {
    const v = scores[b] ?? 0;
    if (v > best) {
      best = v;
      top = b;
    }
  }
  return { top: best >= CAPTION_BEHAVIOUR_MIN_SCORE ? top : null, score: best };
}

function parseScores(json: string): Partial<Record<VlmBehaviour, number>> {
  try {
    const value: unknown = JSON.parse(json);
    if (value === null || typeof value !== "object") return {};
    const out: Partial<Record<VlmBehaviour, number>> = {};
    for (const b of VLM_BEHAVIOURS) {
      const v = (value as Record<string, unknown>)[b];
      if (typeof v === "number" && Number.isFinite(v)) out[b] = v;
    }
    return out;
  } catch {
    return {};
  }
}

interface CaptionCandidate {
  hit: CaptionHit;
  bestScore: number;
}

/** Visible (not held-out) captions whose subject starts in the window, oldest first. */
function visibleCaptions(handle: DbHandle, q: WindowQuery): CaptionCandidate[] {
  const c = captions;
  const out: CaptionCandidate[] = [];
  for (const kind of ["track", "bark"] as const satisfies readonly VlmSubjectKind[]) {
    const rows = handle.db
      .select({
        id: c.id,
        text: c.text,
        model: c.model,
        createdMs: c.createdMs,
        provider: c.provider,
        subjectKind: c.subjectKind,
        subjectId: c.subjectId,
        cameraId: c.cameraId,
        startMs: c.startMs,
        endMs: c.endMs,
        promptVersion: c.promptVersion,
        behaviours: c.behaviours,
      })
      .from(c)
      .where(
        and(
          eq(c.subjectKind, kind),
          q.cameraId === null ? undefined : eq(c.cameraId, q.cameraId),
          gte(c.startMs, q.from),
          lt(c.startMs, q.to),
          sql`NOT ${captionHeldOutSql(kind, c.cameraId, c.startMs, c.endMs)}`,
        ),
      )
      .all();
    for (const { behaviours, ...row } of rows) {
      const { top, score } = topBehaviourOf(parseScores(behaviours));
      out.push({ hit: { ...row, topBehaviour: top }, bestScore: score });
    }
  }
  return out.sort((a, b) => a.hit.startMs - b.hit.startMs || a.hit.id - b.hit.id);
}

/**
 * Notable captions (design 3.4): bark +2; a VLM behaviour score >= 0.6 +2; overlaps a behaviour
 * segment of the same track +1; plus min(1, duration / 10 min). Score desc, start asc, id asc;
 * at most NOTABLE_PER_CAMERA per camera and NOTABLE_CAPTIONS_MAX in all. Selection never removes
 * anything else from the summary.
 */
export function notableCaptions(
  candidates: readonly CaptionCandidate[],
  segments: readonly { trackId: number; startMs: number; endMs: number }[],
): CaptionHit[] {
  const scored = candidates.map(({ hit, bestScore }) => {
    let score = Math.min(1, (hit.endMs - hit.startMs) / TEN_MIN_MS);
    if (hit.subjectKind === "bark") score += 2;
    if (bestScore >= NOTABLE_BEHAVIOUR_SCORE) score += 2;
    if (
      hit.subjectKind === "track" &&
      segments.some(
        (s) => s.trackId === hit.subjectId && s.startMs < hit.endMs && s.endMs > hit.startMs,
      )
    ) {
      score += 1;
    }
    return { hit, score };
  });
  scored.sort((a, b) => b.score - a.score || a.hit.startMs - b.hit.startMs || a.hit.id - b.hit.id);
  const perCamera = new Map<string, number>();
  const out: CaptionHit[] = [];
  for (const { hit } of scored) {
    if (out.length >= NOTABLE_CAPTIONS_MAX) break;
    const n = perCamera.get(hit.cameraId) ?? 0;
    if (n >= NOTABLE_PER_CAMERA) continue;
    perCamera.set(hit.cameraId, n + 1);
    out.push(hit);
  }
  return out;
}

/** GET /api/summaries/window, and the digest's per-camera block. */
export async function windowSummary(
  handle: DbHandle,
  ctx: WindowContext,
  q: WindowQuery,
): Promise<WindowSummary> {
  const recording = await recordingOf(handle, ctx, q);
  const cameraIds = camerasOf(handle, q.cameraId);
  const { dogs, people, otherAnimals } = sightingsOf(handle, cameraIds, q);
  const barks = barksOf(episodesIn(handle.db, q.cameraId, q.from, q.to), q.from, q.to);
  const { segments, behaviours } = behavioursOf(handle, q);
  const candidates = visibleCaptions(handle, q);
  return {
    fromMs: q.from,
    toMs: q.to,
    cameraId: q.cameraId,
    recording,
    dogs,
    people,
    otherAnimals,
    barks,
    behaviours,
    captions: notableCaptions(candidates, segments),
    captionCount: candidates.length,
  };
}

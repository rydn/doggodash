// Identity evaluation and the threshold sweep (design-8). The prediction of every track is
// recomputed here with the current gallery, never read from the stored auto identity, so a stale
// gallery revision cannot leak into the score. The gallery never holds held-out content, and the
// track's own gallery vectors are left out (leave-one-out), so labelled tracks are not scored
// in-sample. The sweep only reads tracks and embeddings outside every held-out span.
import type { Db } from "@doggodash/db";
import {
  EMBEDDING_COUNT_BUCKETS,
  type EvaluationClass,
  type IdentityEvaluation,
  type IdentitySpan,
  type IdentityTuning,
  type TuningRow,
} from "@doggodash/shared";
import { or, type SQL } from "drizzle-orm";
import {
  type ClassKey,
  dogIdOf,
  type GalleryItem,
  type MatcherSettings,
  matchEmbedding,
  type PreparedGallery,
  prepareGallery,
  voteTrack,
} from "./matcher.js";
import {
  type EvalTrack,
  evalTracks,
  type GallerySnapshot,
  startsInSpan,
  tunableTracks,
} from "./queries.js";
import { type EvalItem, evaluate, type Prediction, type TruthLabel } from "./scoring.js";

/** At most this many tracks are scored per request. */
export const MAX_EVAL_TRACKS = 20_000;

export const DEFAULT_MIN_SCORES = [0.3, 0.4, 0.5, 0.6, 0.7] as const;
export const DEFAULT_MIN_MARGINS = [0, 0.02, 0.05, 0.1, 0.15] as const;

function truthOf(t: EvalTrack): TruthLabel | null {
  if (t.correction === "dog" && t.correctionDogId !== null) return `dog:${t.correctionDogId}`;
  return t.correction === "not_ours" ? "not_ours" : null;
}

/** The gallery prepared without the track's own gallery vectors (shared when it has none). */
function looPrepared(
  t: EvalTrack,
  snapshot: GallerySnapshot,
  shared: PreparedGallery,
): PreparedGallery {
  // The identity service knows exactly which vectors it put in the gallery; else the rules.
  const removed: GalleryItem[] = t.embeddings.flatMap((e) => {
    const classKey = snapshot.members ? snapshot.members.get(e.embeddingId) : e.inGallery;
    return classKey ? [{ vector: e.vector, lighting: e.lighting, classKey }] : [];
  });
  if (removed.length === 0) return shared;
  return prepareGallery(snapshot.gallery, snapshot.activeDogIds, snapshot.settings, removed);
}

function predictTrack(
  t: EvalTrack,
  prepared: PreparedGallery,
  settings: MatcherSettings,
): Prediction {
  const p = prepared.settings === settings ? prepared : { ...prepared, settings };
  const verdict = voteTrack(
    t.embeddings.map((e) => matchEmbedding(p, e)),
    { settings, open: false },
  );
  if (verdict.status === "dog" && verdict.dogId !== null) return `dog:${verdict.dogId}`;
  return verdict.status === "not_ours" ? "not_ours" : "unknown";
}

/** The lighting most of the track's embeddings have (ties: day); null without embeddings. */
function majorityLighting(t: EvalTrack): "day" | "ir" | null {
  if (t.embeddings.length === 0) return null;
  const ir = t.embeddings.filter((e) => e.lighting === "ir").length;
  return ir * 2 > t.embeddings.length ? "ir" : "day";
}

function classOrder(a: string, b: string): number {
  const rank = (k: string) => (k === "unknown" ? 2 : k === "not_ours" ? 1 : 0);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  return rank(a) === 0 ? Number(a.slice(4)) - Number(b.slice(4)) : 0;
}

function evalClass(key: string): EvaluationClass {
  if (key === "unknown" || key === "not_ours") return key;
  return dogIdOf(key as ClassKey) as number;
}

/** The evaluation of the complete spans among `spans` (design-8). */
export function evaluateSpans(
  db: Db,
  spans: readonly IdentitySpan[],
  snapshot: GallerySnapshot,
  opts: { target: number; galleryFromCorrections: boolean },
): IdentityEvaluation {
  const complete = spans.filter((s) => s.complete);
  const where = complete.length === 0 ? null : (or(...complete.map(startsInSpan)) as SQL);
  const tracks =
    where === null
      ? []
      : evalTracks(db, where, snapshot.model, opts.galleryFromCorrections, MAX_EVAL_TRACKS);
  const shared = prepareGallery(snapshot.gallery, snapshot.activeDogIds, snapshot.settings);
  const excluded = { mixed: 0, notADog: 0, unlabelled: 0 };
  const items: EvalItem[] = [];
  for (const t of tracks) {
    const truth = truthOf(t);
    if (truth === null) {
      if (t.correction === "mixed") excluded.mixed += 1;
      else if (t.correction === "not_a_dog") excluded.notADog += 1;
      else excluded.unlabelled += 1;
      continue;
    }
    items.push({
      truth,
      predicted: predictTrack(t, looPrepared(t, snapshot, shared), snapshot.settings),
      lighting: majorityLighting(t),
      embeddings: t.embeddings.length,
    });
  }
  const ev = evaluate(items, opts.target);
  const keys = [
    ...new Set([...items.map((i) => i.truth as string), ...items.map((i) => i.predicted)]),
  ].sort(classOrder);
  return {
    spanIds: complete.map((s) => s.id),
    n: ev.n,
    excluded,
    accuracy: ev.accuracy,
    coverage: ev.coverage,
    accuracyIdentified: ev.accuracyOnIdentified,
    perClass: Object.entries(ev.perClass)
      .sort(([a], [b]) => classOrder(a, b))
      .map(([key, c]) => ({
        class: evalClass(key) as number | "not_ours",
        support: c.support,
        precision: c.precision,
        recall: c.recall,
      })),
    confusion: {
      labels: keys.map(evalClass),
      matrix: keys.map((truth) => keys.map((pred) => ev.confusion[truth]?.[pred] ?? 0)),
    },
    byLighting: (["day", "ir", "none"] as const).flatMap((lighting) => {
      const g = ev.byLighting[lighting];
      return g ? [{ lighting, n: g.n, accuracy: g.accuracy }] : [];
    }),
    byEmbeddings: EMBEDDING_COUNT_BUCKETS.map((bucket) => ({
      bucket,
      n: ev.byEmbeddings[bucket].n,
      accuracy: ev.byEmbeddings[bucket].accuracy,
    })),
    galleryRev: snapshot.rev,
    thresholds: {
      minScore: snapshot.settings.minScore,
      minMargin: snapshot.settings.minMargin,
      minVotes: snapshot.settings.minVotes,
      minShare: snapshot.settings.minShare,
    },
    target: ev.target,
    pass: ev.pass,
  };
}

/**
 * The leave-one-out sweep over (minScore, minMargin) on tracks with a dog / not_ours correction
 * outside every held-out span; their embeddings inside a held-out span are not read either.
 */
export function tuneThresholds(
  db: Db,
  snapshot: GallerySnapshot,
  opts: {
    galleryFromCorrections: boolean;
    minScores?: readonly number[] | undefined;
    minMargins?: readonly number[] | undefined;
  },
): IdentityTuning {
  const tracks = evalTracks(
    db,
    tunableTracks(),
    snapshot.model,
    opts.galleryFromCorrections,
    MAX_EVAL_TRACKS,
    true,
  );
  const shared = prepareGallery(snapshot.gallery, snapshot.activeDogIds, snapshot.settings);
  const scored = tracks.flatMap((t) => {
    const truth = truthOf(t);
    return truth === null ? [] : [{ t, truth, prepared: looPrepared(t, snapshot, shared) }];
  });
  const minScores = [...new Set(opts.minScores ?? DEFAULT_MIN_SCORES)].sort((a, b) => a - b);
  const minMargins = [...new Set(opts.minMargins ?? DEFAULT_MIN_MARGINS)].sort((a, b) => a - b);
  const n = scored.length;
  const rows: TuningRow[] = [];
  for (const minScore of minScores) {
    for (const minMargin of minMargins) {
      const settings = { ...snapshot.settings, minScore, minMargin };
      let correct = 0;
      let identified = 0;
      for (const s of scored) {
        const predicted = predictTrack(s.t, s.prepared, settings);
        if (predicted !== "unknown") identified += 1;
        if (predicted === s.truth) correct += 1;
      }
      rows.push({
        minScore,
        minMargin,
        accuracy: n === 0 ? null : correct / n,
        coverage: n === 0 ? null : identified / n,
        n,
      });
    }
  }
  let best: TuningRow | null = null;
  for (const r of rows) {
    if (r.accuracy === null) continue;
    if (
      best === null ||
      r.accuracy > (best.accuracy ?? -1) ||
      (r.accuracy === best.accuracy && (r.coverage ?? 0) > (best.coverage ?? 0))
    ) {
      best = r;
    }
  }
  return { rows, best, n };
}

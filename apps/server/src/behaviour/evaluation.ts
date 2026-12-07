// Behaviour evaluation on held-out spans (phase 6, docs/phase6-design.md s3.3). Inside every
// held-out identity span, each window scored by the current head that a user label covers
// (not_visible excluded) is one comparison: the truth is the label, the prediction the behaviour
// segment of the window's track covering the window's middle (the best-scoring kind when several
// do), else "other". Precision, recall and F1 per behaviour; null where undefined. Held-out spans
// are never exported and never shown with guesses, so these numbers are honest.
import { behaviourSegments, behaviourWindows, type Db, tracks } from "@doggodash/db";
import {
  BEHAVIOURS,
  type Behaviour,
  type BehaviourClass,
  type BehaviourEvaluation,
} from "@doggodash/shared";
import { and, eq, sql } from "drizzle-orm";
import { type LabelSpan, labelOfWindow, trackLabelSpans } from "./labels.js";
import { heldOutSpanList } from "./queries.js";

export interface Comparison {
  truth: BehaviourClass;
  predicted: BehaviourClass;
}

/** Metrics per behaviour from the comparisons. */
export function classMetrics(comparisons: readonly Comparison[]): BehaviourEvaluation["classes"] {
  return BEHAVIOURS.map((kind) => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let support = 0;
    for (const c of comparisons) {
      if (c.truth === kind) support++;
      if (c.predicted === kind && c.truth === kind) tp++;
      else if (c.predicted === kind) fp++;
      else if (c.truth === kind) fn++;
    }
    const precision = tp + fp > 0 ? tp / (tp + fp) : null;
    const recall = tp + fn > 0 ? tp / (tp + fn) : null;
    const f1 =
      precision !== null && recall !== null && precision + recall > 0
        ? (2 * precision * recall) / (precision + recall)
        : precision !== null && recall !== null
          ? 0
          : null;
    return { kind, precision, recall, f1, support };
  });
}

interface SegRow {
  kind: Behaviour;
  startMs: number;
  endMs: number;
  confidence: number;
}

/** The prediction at `mid` from the track's segments (best confidence), else "other". */
export function predictionAt(segments: readonly SegRow[], mid: number): BehaviourClass {
  let best: SegRow | null = null;
  for (const s of segments) {
    if (s.startMs <= mid && mid < s.endMs && (best === null || s.confidence > best.confidence)) {
      best = s;
    }
  }
  return best?.kind ?? "other";
}

/** Evaluate the head `headSha` (null: no head, nothing compared). */
export function evaluateBehaviour(
  db: Db,
  headSha: string | null,
  nowMs: number,
): BehaviourEvaluation {
  const empty: BehaviourEvaluation = {
    headSha,
    computedMs: headSha === null ? null : nowMs,
    spans: 0,
    windows: 0,
    classes: classMetrics([]),
  };
  if (headSha === null) return empty;
  const comparisons: Comparison[] = [];
  const seen = new Set<string>();
  const labelCache = new Map<number, LabelSpan[]>();
  const segCache = new Map<number, SegRow[]>();
  let spans = 0;
  for (const span of heldOutSpanList(db)) {
    const windows = db
      .select({
        trackId: behaviourWindows.trackId,
        cameraId: tracks.cameraId,
        startMs: behaviourWindows.startMs,
        endMs: behaviourWindows.endMs,
      })
      .from(behaviourWindows)
      .innerJoin(tracks, eq(tracks.id, behaviourWindows.trackId))
      .where(
        and(
          eq(behaviourWindows.headSha, headSha),
          span.cameraId === null ? undefined : eq(tracks.cameraId, span.cameraId),
          sql`(${behaviourWindows.startMs} + ${behaviourWindows.endMs}) / 2.0 >= ${span.startMs}`,
          sql`(${behaviourWindows.startMs} + ${behaviourWindows.endMs}) / 2.0 < ${span.endMs}`,
        ),
      )
      .all();
    let used = false;
    for (const w of windows) {
      const key = `${w.trackId}:${w.startMs}`;
      if (seen.has(key)) continue;
      let labels = labelCache.get(w.trackId);
      if (!labels) {
        labels = trackLabelSpans(
          db,
          { id: w.trackId, cameraId: w.cameraId },
          0,
          Number.MAX_SAFE_INTEGER,
        );
        labelCache.set(w.trackId, labels);
      }
      const label = labelOfWindow(labels, w);
      if (label === null || label === "not_visible") continue;
      seen.add(key);
      let segs = segCache.get(w.trackId);
      if (!segs) {
        segs = db
          .select({
            kind: behaviourSegments.kind,
            startMs: behaviourSegments.startMs,
            endMs: behaviourSegments.endMs,
            confidence: behaviourSegments.confidence,
          })
          .from(behaviourSegments)
          .where(
            and(eq(behaviourSegments.trackId, w.trackId), eq(behaviourSegments.headSha, headSha)),
          )
          .all();
        segCache.set(w.trackId, segs);
      }
      comparisons.push({ truth: label, predicted: predictionAt(segs, (w.startMs + w.endMs) / 2) });
      used = true;
    }
    if (used) spans++;
  }
  return { ...empty, spans, windows: comparisons.length, classes: classMetrics(comparisons) };
}

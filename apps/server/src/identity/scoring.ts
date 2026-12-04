// Pure evaluation metrics for the identity matcher. No DB access.

/** `dog:<id>` or `not_ours`. */
export type TruthLabel = `dog:${number}` | "not_ours";
export type Prediction = TruthLabel | "unknown";

export interface EvalItem {
  truth: TruthLabel;
  predicted: Prediction;
  /** Track lighting, grouped as given ("day", "ir", "mixed", ...); missing -> "none". */
  lighting?: string | null;
  /** Embeddings the track had. */
  embeddings: number;
}

export interface GroupScore {
  n: number;
  correct: number;
  /** correct / n, null when n is 0. Unknown counts as wrong. */
  accuracy: number | null;
  /** Share of tracks that got a non-unknown prediction. */
  coverage: number | null;
}

export interface ClassScore {
  /** Tracks whose truth is this class. */
  support: number;
  /** Tracks predicted as this class. */
  predicted: number;
  truePositives: number;
  precision: number | null;
  recall: number | null;
}

export interface Evaluation extends GroupScore {
  identified: number;
  /** Accuracy among the tracks that got a prediction (unknown excluded). */
  accuracyOnIdentified: number | null;
  perClass: Record<string, ClassScore>;
  /** confusion[truth][predicted] (predicted may be "unknown"). */
  confusion: Record<string, Record<string, number>>;
  byLighting: Record<string, GroupScore>;
  byEmbeddings: Record<EmbeddingBucket, GroupScore>;
  target: number;
  /** accuracy >= target; false when there are no items. */
  pass: boolean;
}

export type EmbeddingBucket = "0" | "1" | "2-4" | "5+";
export const EMBEDDING_BUCKETS: readonly EmbeddingBucket[] = ["0", "1", "2-4", "5+"];

export function embeddingBucket(n: number): EmbeddingBucket {
  if (n <= 0) return "0";
  if (n === 1) return "1";
  if (n <= 4) return "2-4";
  return "5+";
}

function ratio(a: number, b: number): number | null {
  return b === 0 ? null : a / b;
}

function groupScore(items: readonly EvalItem[]): GroupScore {
  let correct = 0;
  let identified = 0;
  for (const i of items) {
    if (i.predicted === i.truth) correct += 1;
    if (i.predicted !== "unknown") identified += 1;
  }
  return {
    n: items.length,
    correct,
    accuracy: ratio(correct, items.length),
    coverage: ratio(identified, items.length),
  };
}

export const DEFAULT_EVAL_TARGET = 0.9;

export function evaluate(items: readonly EvalItem[], target = DEFAULT_EVAL_TARGET): Evaluation {
  const head = groupScore(items);
  const identified = items.filter((i) => i.predicted !== "unknown");
  const identifiedCorrect = identified.filter((i) => i.predicted === i.truth).length;

  const confusion: Record<string, Record<string, number>> = {};
  const perClass: Record<string, ClassScore> = {};
  const cls = (k: string): ClassScore => {
    let c = perClass[k];
    if (!c) {
      c = { support: 0, predicted: 0, truePositives: 0, precision: null, recall: null };
      perClass[k] = c;
    }
    return c;
  };
  for (const i of items) {
    const row = confusion[i.truth] ?? {};
    row[i.predicted] = (row[i.predicted] ?? 0) + 1;
    confusion[i.truth] = row;
    cls(i.truth).support += 1;
    if (i.predicted !== "unknown") cls(i.predicted).predicted += 1;
    if (i.predicted === i.truth) cls(i.truth).truePositives += 1;
  }
  for (const c of Object.values(perClass)) {
    c.precision = ratio(c.truePositives, c.predicted);
    c.recall = ratio(c.truePositives, c.support);
  }

  const byLighting: Record<string, GroupScore> = {};
  const groups = new Map<string, EvalItem[]>();
  for (const i of items) {
    const k = i.lighting ?? "none";
    const g = groups.get(k);
    if (g) g.push(i);
    else groups.set(k, [i]);
  }
  for (const k of [...groups.keys()].sort()) byLighting[k] = groupScore(groups.get(k) ?? []);

  const byEmbeddings = {} as Record<EmbeddingBucket, GroupScore>;
  for (const b of EMBEDDING_BUCKETS) {
    byEmbeddings[b] = groupScore(items.filter((i) => embeddingBucket(i.embeddings) === b));
  }

  return {
    ...head,
    identified: identified.length,
    accuracyOnIdentified: ratio(identifiedCorrect, identified.length),
    perClass,
    confusion,
    byLighting,
    byEmbeddings,
    target,
    pass: head.accuracy !== null && head.accuracy >= target,
  };
}

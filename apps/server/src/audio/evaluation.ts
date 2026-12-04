// Evaluation of the bark detector against a person's labels (design-6): pure functions, no
// database. Manual episodes come from labels (merged when closer than AUDIO_EVAL_MERGE_GAP_MS),
// detected ones from the daemon's episodes; both are counted per UTC hour inside complete spans.
import {
  AUDIO_EVAL_LABELS,
  AUDIO_EVAL_MERGE_GAP_MS,
  AUDIO_EVAL_MIN_COVERED_MS,
  type AudioEvaluation,
} from "@doggodash/shared";

const HOUR_MS = 3_600_000;

export interface EvalSpan {
  cameraId: string;
  startMs: number;
  endMs: number;
}

export interface EvalEpisode {
  cameraId: string;
  startMs: number;
  /** null while open. */
  endMs: number | null;
  barkCount: number | null;
  duplicateOfId: number | null;
}

export interface EvalLabel {
  cameraId: string;
  startMs: number;
  endMs: number;
  label: string;
  barkCount: number | null;
}

export interface EvaluationInput {
  spans: readonly EvalSpan[];
  episodes: readonly EvalEpisode[];
  labels: readonly EvalLabel[];
  tolerancePct: number;
  toleranceAbs: number;
  dedupe: boolean;
  incompleteSpans: number;
  unreviewed: number;
}

interface Item {
  cameraId: string;
  startMs: number;
  endMs: number;
  barks: number;
}

const labelKinds: ReadonlySet<string> = new Set(AUDIO_EVAL_LABELS);

/** Overlapping spans of each camera merged into disjoint ones, oldest first. */
export function mergeSpans(spans: readonly EvalSpan[]): EvalSpan[] {
  const sorted = [...spans].sort(
    (a, b) => a.cameraId.localeCompare(b.cameraId) || a.startMs - b.startMs,
  );
  const out: EvalSpan[] = [];
  for (const span of sorted) {
    const last = out.at(-1);
    if (last && last.cameraId === span.cameraId && span.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, span.endMs);
    } else {
      out.push({ ...span });
    }
  }
  return out;
}

/** Manual labels of dog sounds, merged per camera when the gap is under AUDIO_EVAL_MERGE_GAP_MS. */
export function manualItems(labels: readonly EvalLabel[]): Item[] {
  const sorted = labels
    .filter((l) => labelKinds.has(l.label))
    .sort((a, b) => a.cameraId.localeCompare(b.cameraId) || a.startMs - b.startMs);
  const out: Item[] = [];
  for (const l of sorted) {
    const barks = l.barkCount ?? 1;
    const last = out.at(-1);
    if (last && last.cameraId === l.cameraId && l.startMs - last.endMs < AUDIO_EVAL_MERGE_GAP_MS) {
      last.endMs = Math.max(last.endMs, l.endMs);
      last.barks += barks;
    } else {
      out.push({ cameraId: l.cameraId, startMs: l.startMs, endMs: l.endMs, barks });
    }
  }
  return out;
}

function overlap(a: Item, b: Item): number {
  // An instant counts as 1 ms so that a zero-length episode can still match.
  const aEnd = Math.max(a.endMs, a.startMs + 1);
  const bEnd = Math.max(b.endMs, b.startMs + 1);
  return Math.min(aEnd, bEnd) - Math.max(a.startMs, b.startMs);
}

/** Greedy one-to-one matching by largest overlap (> 0), same camera only; returns the count. */
export function matchCount(manual: readonly Item[], detected: readonly Item[]): number {
  const pairs: { m: number; d: number; ov: number }[] = [];
  manual.forEach((m, mi) => {
    detected.forEach((d, di) => {
      if (m.cameraId !== d.cameraId) return;
      const ov = overlap(m, d);
      if (ov > 0) pairs.push({ m: mi, d: di, ov });
    });
  });
  pairs.sort((a, b) => b.ov - a.ov || a.m - b.m || a.d - b.d);
  const usedM = new Set<number>();
  const usedD = new Set<number>();
  for (const p of pairs) {
    if (usedM.has(p.m) || usedD.has(p.d)) continue;
    usedM.add(p.m);
    usedD.add(p.d);
  }
  return usedM.size;
}

function inSpans(spans: readonly EvalSpan[], item: Item): boolean {
  return spans.some(
    (s) => s.cameraId === item.cameraId && item.startMs >= s.startMs && item.startMs < s.endMs,
  );
}

function ratio(num: number, den: number): number | null {
  return den === 0 ? null : num / den;
}

export function evaluate(input: EvaluationInput): AudioEvaluation {
  const spans = mergeSpans(input.spans);
  const manual = manualItems(input.labels).filter((m) => inSpans(spans, m));
  const detected: Item[] = input.episodes
    .filter((e) => !(input.dedupe && e.duplicateOfId !== null))
    .map((e) => ({
      cameraId: e.cameraId,
      startMs: e.startMs,
      endMs: e.endMs ?? e.startMs,
      barks: e.barkCount ?? 1,
    }))
    .filter((d) => inSpans(spans, d));

  const hourKey = (cameraId: string, ms: number) =>
    `${cameraId}\u0000${Math.floor(ms / HOUR_MS) * HOUR_MS}`;
  const hours = new Map<
    string,
    { cameraId: string; hourStartMs: number; coveredMs: number; manual: Item[]; detected: Item[] }
  >();
  const hourOf = (cameraId: string, hourStartMs: number) => {
    const key = `${cameraId}\u0000${hourStartMs}`;
    let h = hours.get(key);
    if (!h) {
      h = { cameraId, hourStartMs, coveredMs: 0, manual: [], detected: [] };
      hours.set(key, h);
    }
    return h;
  };
  for (const s of spans) {
    for (let h = Math.floor(s.startMs / HOUR_MS) * HOUR_MS; h < s.endMs; h += HOUR_MS) {
      const covered = Math.min(s.endMs, h + HOUR_MS) - Math.max(s.startMs, h);
      if (covered > 0) hourOf(s.cameraId, h).coveredMs += covered;
    }
  }
  for (const m of manual) hours.get(hourKey(m.cameraId, m.startMs))?.manual.push(m);
  for (const d of detected) hours.get(hourKey(d.cameraId, d.startMs))?.detected.push(d);

  const counted = [...hours.values()]
    .filter((h) => h.coveredMs >= AUDIO_EVAL_MIN_COVERED_MS)
    .sort((a, b) => a.hourStartMs - b.hourStartMs || a.cameraId.localeCompare(b.cameraId));

  const rows = counted.map((h) => {
    const man = h.manual.length;
    const det = h.detected.length;
    return {
      cameraId: h.cameraId,
      hourStartMs: h.hourStartMs,
      coveredMs: h.coveredMs,
      manualEpisodes: man,
      detectedEpisodes: det,
      manualBarks: h.manual.reduce((n, i) => n + i.barks, 0),
      detectedBarks: h.detected.reduce((n, i) => n + i.barks, 0),
      withinTolerance:
        Math.abs(det - man) <= Math.max(input.toleranceAbs, (man * input.tolerancePct) / 100),
    };
  });

  const countedManual = counted.flatMap((h) => h.manual);
  const countedDetected = counted.flatMap((h) => h.detected);
  const matched = matchCount(countedManual, countedDetected);
  const precision = ratio(matched, countedDetected.length);
  const recall = ratio(matched, countedManual.length);
  const f1 =
    precision === null || recall === null || precision + recall === 0
      ? null
      : (2 * precision * recall) / (precision + recall);
  return {
    hours: rows,
    totals: {
      hours: rows.length,
      hoursWithin: rows.filter((r) => r.withinTolerance).length,
      manualEpisodes: countedManual.length,
      detectedEpisodes: countedDetected.length,
      matched,
      precision,
      recall,
      f1,
      manualBarks: rows.reduce((n, r) => n + r.manualBarks, 0),
      detectedBarks: rows.reduce((n, r) => n + r.detectedBarks, 0),
    },
    incompleteSpans: input.incompleteSpans,
    unreviewed: input.unreviewed,
  };
}

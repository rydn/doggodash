// Pure interval arithmetic over half-open [start, end) ranges of UTC ms. No DB, no services.
// Every function accepts unsorted, overlapping input and returns a normalized list: sorted,
// non-empty, and with no two intervals overlapping or touching.

export interface Interval {
  start: number;
  end: number;
}

function valid(i: Interval): boolean {
  return Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start;
}

/** Sorted union of one list: drops empty or non-finite ranges, merges overlapping and touching ones. */
export function normalize(list: readonly Interval[]): Interval[] {
  const sorted = list.filter(valid).sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const { start, end } of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && start <= last.end) {
      if (end > last.end) last.end = end;
    } else {
      out.push({ start, end });
    }
  }
  return out;
}

/** Union of any number of lists. */
export function union(...lists: ReadonlyArray<readonly Interval[]>): Interval[] {
  return normalize(lists.flat());
}

/** Instants covered by both a and b. */
export function intersect(a: readonly Interval[], b: readonly Interval[]): Interval[] {
  const x = normalize(a);
  const y = normalize(b);
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    const p = x[i] as Interval;
    const q = y[j] as Interval;
    const start = Math.max(p.start, q.start);
    const end = Math.min(p.end, q.end);
    if (end > start) out.push({ start, end });
    if (p.end < q.end) i++;
    else j++;
  }
  return out;
}

/** Instants covered by a but not by b. */
export function subtract(a: readonly Interval[], b: readonly Interval[]): Interval[] {
  const cut = normalize(b);
  const out: Interval[] = [];
  for (const p of normalize(a)) {
    let start = p.start;
    for (const q of cut) {
      if (q.end <= start) continue;
      if (q.start >= p.end) break;
      if (q.start > start) out.push({ start, end: q.start });
      start = Math.max(start, q.end);
      if (start >= p.end) break;
    }
    if (start < p.end) out.push({ start, end: p.end });
  }
  return out;
}

/** The parts of list inside [from, to). */
export function clip(list: readonly Interval[], from: number, to: number): Interval[] {
  return intersect(list, [{ start: from, end: to }]);
}

/** Length of the union of list (overlaps count once). */
export function totalMs(list: readonly Interval[]): number {
  let sum = 0;
  for (const i of normalize(list)) sum += i.end - i.start;
  return sum;
}

/** Length of the union of list inside [from, to). */
export function overlapMs(list: readonly Interval[], from: number, to: number): number {
  return totalMs(clip(list, from, to));
}

/** Union of list with every gap of at most maxGapMs filled in. */
export function bridge(list: readonly Interval[], maxGapMs: number): Interval[] {
  const out: Interval[] = [];
  for (const { start, end } of normalize(list)) {
    const last = out[out.length - 1];
    if (last !== undefined && start - last.end <= maxGapMs) last.end = end;
    else out.push({ start, end });
  }
  return out;
}

/**
 * Longest run of list after bridging gaps of at most maxGapMs (bridged gaps count towards the
 * run's length). The earliest run wins a tie; null for an empty list.
 */
export function longestRun(list: readonly Interval[], maxGapMs = 0): Interval | null {
  let best: Interval | null = null;
  for (const run of bridge(list, maxGapMs)) {
    if (best === null || run.end - run.start > best.end - best.start) best = run;
  }
  return best;
}

/**
 * Instants covered by at least k of the lists (each list is unioned first, so one list never
 * counts twice). atLeast(perDog, 2) is "two or more dogs visible at once".
 */
export function atLeast(lists: ReadonlyArray<readonly Interval[]>, k: number): Interval[] {
  if (k <= 0) throw new RangeError("atLeast needs k >= 1");
  const edges: Array<[number, number]> = [];
  for (const list of lists) {
    for (const i of normalize(list)) edges.push([i.start, 1], [i.end, -1]);
  }
  edges.sort((a, b) => a[0] - b[0]);
  const out: Interval[] = [];
  let depth = 0;
  let openAt: number | null = null;
  let n = 0;
  while (n < edges.length) {
    const t = (edges[n] as [number, number])[0];
    while (n < edges.length && (edges[n] as [number, number])[0] === t) {
      depth += (edges[n] as [number, number])[1];
      n++;
    }
    if (depth >= k && openAt === null) openAt = t;
    else if (depth < k && openAt !== null) {
      out.push({ start: openAt, end: t });
      openAt = null;
    }
  }
  return normalize(out);
}

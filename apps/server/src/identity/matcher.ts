// Pure dog-identity matcher: nearest centroid per class and lighting, a minimum
// score and margin per embedding, then a majority vote per track. No DB access.

export type Lighting = "day" | "ir";
export type ClassKey = `dog:${number}` | "not_ours";
export type Vote = ClassKey | "unknown";

export interface MatcherSettings {
  /** A class needs at least this many gallery vectors (per lighting) to have a centroid. */
  minGallery: number;
  /** Minimum cosine similarity to the best centroid. */
  minScore: number;
  /** Minimum gap between the best and the second best centroid. */
  minMargin: number;
  /** Minimum confident votes for a track verdict. */
  minVotes: number;
  /** Minimum share of the confident votes the winner needs. */
  minShare: number;
}

export const DEFAULT_MATCHER_SETTINGS: MatcherSettings = {
  minGallery: 3,
  minScore: 0.5,
  minMargin: 0.05,
  minVotes: 2,
  minShare: 0.6,
};

export interface GalleryItem {
  vector: Float32Array;
  lighting: Lighting;
  classKey: ClassKey;
}

interface ClassSum {
  sum: Float64Array;
  n: number;
}

export interface Gallery {
  dim: number | null;
  byLighting: Map<Lighting, Map<ClassKey, ClassSum>>;
}

export function dogKey(dogId: number): ClassKey {
  return `dog:${dogId}`;
}

/** Dog id of a class key, null for "not_ours". */
export function dogIdOf(key: ClassKey): number | null {
  return key === "not_ours" ? null : Number(key.slice(4));
}

export function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] as number) * (b[i] as number);
  return s;
}

/** Unit-length copy; the zero vector stays zero. */
export function normalize(v: ArrayLike<number>): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += (v[i] as number) ** 2;
  n = Math.sqrt(n);
  const out = new Float32Array(v.length);
  if (n === 0) return out;
  for (let i = 0; i < v.length; i++) out[i] = (v[i] as number) / n;
  return out;
}

export function createGallery(): Gallery {
  return { dim: null, byLighting: new Map() };
}

function accumulate(sum: Float64Array, v: ArrayLike<number>, sign: 1 | -1): void {
  const u = normalize(v);
  for (let i = 0; i < u.length; i++) sum[i] = (sum[i] as number) + sign * (u[i] as number);
}

/** Add one labelled vector (stored unit-length). Zero vectors are ignored. */
export function addToGallery(g: Gallery, item: GalleryItem): void {
  if (item.vector.length === 0) throw new RangeError("empty vector");
  if (g.dim === null) g.dim = item.vector.length;
  else if (g.dim !== item.vector.length) throw new RangeError("vector dimension mismatch");
  if (!item.vector.some((x) => x !== 0)) return;
  let classes = g.byLighting.get(item.lighting);
  if (!classes) {
    classes = new Map();
    g.byLighting.set(item.lighting, classes);
  }
  let entry = classes.get(item.classKey);
  if (!entry) {
    entry = { sum: new Float64Array(g.dim), n: 0 };
    classes.set(item.classKey, entry);
  }
  accumulate(entry.sum, item.vector, 1);
  entry.n += 1;
}

export function buildGallery(items: Iterable<GalleryItem>): Gallery {
  const g = createGallery();
  for (const it of items) addToGallery(g, it);
  return g;
}

/** Number of vectors per lighting and class (diagnostics, UI). */
export function galleryCounts(g: Gallery): Record<Lighting, Record<string, number>> {
  const out: Record<Lighting, Record<string, number>> = { day: {}, ir: {} };
  for (const [lighting, classes] of g.byLighting) {
    for (const [key, e] of classes) out[lighting][key] = e.n;
  }
  return out;
}

interface Centroid {
  key: ClassKey;
  vec: Float32Array;
}

export interface PreparedGallery {
  dim: number | null;
  /** Centroids per lighting, dogs by ascending id then not_ours. */
  centroids: Record<Lighting, Centroid[]>;
  /** A lighting is decisive when every active dog has a centroid in it. */
  decisive: Record<Lighting, boolean>;
  /** Active dogs without a centroid, per lighting. */
  missing: Record<Lighting, number[]>;
  settings: MatcherSettings;
}

function classOrder(a: ClassKey, b: ClassKey): number {
  if (a === b) return 0;
  if (a === "not_ours") return 1;
  if (b === "not_ours") return -1;
  return (dogIdOf(a) as number) - (dogIdOf(b) as number);
}

/**
 * Computes the centroids once. `removed` are gallery vectors to leave out
 * (leave-one-out): they must be vectors that were added with the same class and
 * lighting. Classes of archived dogs (not in `activeDogIds`) are ignored.
 */
export function prepareGallery(
  g: Gallery,
  activeDogIds: readonly number[],
  settings: MatcherSettings = DEFAULT_MATCHER_SETTINGS,
  removed: readonly GalleryItem[] = [],
): PreparedGallery {
  const active = new Set(activeDogIds);
  const centroids: Record<Lighting, Centroid[]> = { day: [], ir: [] };
  const decisive: Record<Lighting, boolean> = { day: false, ir: false };
  const missing: Record<Lighting, number[]> = { day: [], ir: [] };
  for (const lighting of ["day", "ir"] as const) {
    const classes = g.byLighting.get(lighting) ?? new Map<ClassKey, ClassSum>();
    const out: Centroid[] = [];
    for (const [key, e] of classes) {
      const dogId = dogIdOf(key);
      if (dogId !== null && !active.has(dogId)) continue;
      let sum = e.sum;
      let n = e.n;
      const gone = removed.filter((r) => r.lighting === lighting && r.classKey === key);
      if (gone.length > 0) {
        sum = Float64Array.from(e.sum);
        for (const r of gone) {
          if (r.vector.length === sum.length) {
            accumulate(sum, r.vector, -1);
            n -= 1;
          }
        }
      }
      if (n < settings.minGallery) continue;
      const vec = normalize(sum);
      if (!vec.some((x) => x !== 0)) continue;
      out.push({ key, vec });
    }
    out.sort((a, b) => classOrder(a.key, b.key));
    centroids[lighting] = out;
    const have = new Set(out.map((c) => c.key));
    missing[lighting] = [...active].filter((id) => !have.has(dogKey(id))).sort((a, b) => a - b);
    decisive[lighting] = active.size > 0 && missing[lighting].length === 0;
  }
  return { dim: g.dim, centroids, decisive, missing, settings };
}

export type UnknownReason = "gallery_incomplete" | "dim_mismatch" | "low_score" | "low_margin";

export interface EmbeddingMatch {
  vote: Vote;
  /** Best class (null when the lighting is not decisive). */
  c1: ClassKey | null;
  /** Best similarity, null when the lighting is not decisive. */
  s1: number | null;
  /** Best similarity of the other classes, -1 when there is none. */
  s2: number;
  reason?: UnknownReason;
}

/** Ties go to the earlier class (lower dog id first, not_ours last). */
export function matchEmbedding(
  p: PreparedGallery,
  e: { vector: Float32Array; lighting: Lighting },
): EmbeddingMatch {
  if (!p.decisive[e.lighting]) {
    return { vote: "unknown", c1: null, s1: null, s2: -1, reason: "gallery_incomplete" };
  }
  const cs = p.centroids[e.lighting];
  const q = normalize(e.vector);
  if (p.dim !== null && q.length !== p.dim) {
    return { vote: "unknown", c1: null, s1: null, s2: -1, reason: "dim_mismatch" };
  }
  let c1: ClassKey | null = null;
  let s1 = Number.NEGATIVE_INFINITY;
  let s2 = Number.NEGATIVE_INFINITY;
  for (const c of cs) {
    const s = dot(q, c.vec);
    if (s > s1) {
      s2 = s1;
      s1 = s;
      c1 = c.key;
    } else if (s > s2) {
      s2 = s;
    }
  }
  if (c1 === null) {
    return { vote: "unknown", c1: null, s1: null, s2: -1, reason: "gallery_incomplete" };
  }
  if (!Number.isFinite(s2)) s2 = -1;
  const { minScore, minMargin } = p.settings;
  if (s1 < minScore) return { vote: "unknown", c1, s1, s2, reason: "low_score" };
  if (s1 - s2 < minMargin) return { vote: "unknown", c1, s1, s2, reason: "low_margin" };
  return { vote: c1, c1, s1, s2 };
}

export interface VoteSummary {
  dogs: Record<string, number>;
  notOurs: number;
  unknown: number;
  total: number;
  reason?: string;
}

export type TrackStatus = "pending" | "dog" | "not_ours" | "unknown";

export interface TrackVerdict {
  status: TrackStatus;
  dogId: number | null;
  /** Share of the confident votes for the winner, 0 when not decided. */
  confidence: number;
  votes: VoteSummary;
}

export interface VoteInput {
  vote: Vote;
  reason?: UnknownReason | undefined;
}

export function voteTrack(
  votes: readonly VoteInput[],
  opts: { open?: boolean; settings?: MatcherSettings } = {},
): TrackVerdict {
  const s = opts.settings ?? DEFAULT_MATCHER_SETTINGS;
  const counts = new Map<ClassKey, number>();
  let unknown = 0;
  let incomplete = 0;
  for (const v of votes) {
    if (v.vote === "unknown") {
      unknown += 1;
      if (v.reason === "gallery_incomplete") incomplete += 1;
    } else counts.set(v.vote, (counts.get(v.vote) ?? 0) + 1);
  }
  const summary: VoteSummary = { dogs: {}, notOurs: 0, unknown, total: votes.length };
  let confident = 0;
  for (const [key, n] of counts) {
    confident += n;
    if (key === "not_ours") summary.notOurs = n;
    else summary.dogs[String(dogIdOf(key))] = n;
  }
  const undecided = (status: TrackStatus, reason: string): TrackVerdict => ({
    status,
    dogId: null,
    confidence: 0,
    votes: { ...summary, reason },
  });
  if (votes.length === 0) {
    return opts.open
      ? undecided("pending", "no_embeddings")
      : undecided("unknown", "no_embeddings");
  }
  if (confident < s.minVotes) {
    return undecided("unknown", incomplete > 0 ? "gallery_incomplete" : "too_few_votes");
  }
  let winner: ClassKey | null = null;
  let best = 0;
  for (const key of [...counts.keys()].sort(classOrder)) {
    const n = counts.get(key) as number;
    if (n > best) {
      best = n;
      winner = key;
    }
  }
  const share = best / confident;
  if (winner === null || share < s.minShare) return undecided("unknown", "split");
  const dogId = dogIdOf(winner);
  return {
    status: dogId === null ? "not_ours" : "dog",
    dogId,
    confidence: share,
    votes: summary,
  };
}

export interface TrackEmbedding {
  vector: Float32Array;
  lighting: Lighting;
  /** Set when this vector is part of the gallery (labelled), for leave-one-out. */
  inGallery?: ClassKey | undefined;
}

export interface TrackMatch extends TrackVerdict {
  matches: EmbeddingMatch[];
}

/**
 * Matches every embedding of a track and votes. With `leaveOneOut` the track's
 * own labelled vectors (`inGallery`) are removed from the centroids first.
 */
export function matchTrack(
  embeddings: readonly TrackEmbedding[],
  gallery: Gallery,
  activeDogIds: readonly number[],
  opts: { settings?: MatcherSettings; leaveOneOut?: boolean; open?: boolean } = {},
): TrackMatch {
  const settings = opts.settings ?? DEFAULT_MATCHER_SETTINGS;
  const removed: GalleryItem[] = opts.leaveOneOut
    ? embeddings.flatMap((e) =>
        e.inGallery ? [{ vector: e.vector, lighting: e.lighting, classKey: e.inGallery }] : [],
      )
    : [];
  const prepared = prepareGallery(gallery, activeDogIds, settings, removed);
  const matches = embeddings.map((e) => matchEmbedding(prepared, e));
  const verdict = voteTrack(matches, {
    settings,
    ...(opts.open !== undefined ? { open: opts.open } : {}),
  });
  return { ...verdict, matches };
}

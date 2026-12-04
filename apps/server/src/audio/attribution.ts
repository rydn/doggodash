// Bark attribution and cross-camera duplicates (design-5). An episode is attributed to the dog
// track that best overlaps it on its own camera ("visible"), else it is marked heard while a dog
// was seen on another camera ("other_camera"), else "unattributed". Tracks that start or end
// later re-run the attribution of recent episodes that are not visible yet. Two cameras often
// hear the same bark: the quieter (lower peak score) episode becomes a duplicate of the other.
import { barkEpisodes, type DbHandle, tracks } from "@doggodash/db";
import type { BarkAttribution, ServerEvent } from "@doggodash/shared";
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { TRACK_LOOKBACK_MS } from "../analytics/retention-policy.js";

/** A track's extent is padded by this much when measuring its overlap with an episode. */
export const ATTRIBUTION_PAD_MS = 1000;
/** Overlap is measured against at least this much episode. */
const MIN_EPISODE_MS = 1000;
/** An episode overlapping this share of the shorter of two is the same sound. */
export const DUPLICATE_OVERLAP = 0.5;

export interface EpisodeSpan {
  cameraId: string;
  startMs: number;
  endMs: number;
}

/** A dog track; endMs is its end, or its last sighting while open. */
export interface TrackCandidate {
  trackId: number;
  cameraId: string;
  startMs: number;
  endMs: number;
}

export interface Attribution {
  attribution: Exclude<BarkAttribution, "pending">;
  trackId: number | null;
  /** 0..1. */
  confidence: number;
  /** Dog tracks (any camera) within the window of the episode. */
  candidates: number;
}

/** |[track - 1 s, track + 1 s] ∩ episode| / max(episode, 1 s), 0..1. */
export function trackOverlap(ep: Omit<EpisodeSpan, "cameraId">, track: TrackCandidate): number {
  const from = Math.max(ep.startMs, track.startMs - ATTRIBUTION_PAD_MS);
  const to = Math.min(ep.endMs, track.endMs + ATTRIBUTION_PAD_MS);
  const duration = Math.max(ep.endMs - ep.startMs, MIN_EPISODE_MS);
  return Math.min(1, Math.max(0, to - from) / duration);
}

/** True when the track, widened by `windowMs` on both sides, touches the episode. */
export function withinWindow(ep: EpisodeSpan, track: TrackCandidate, windowMs: number): boolean {
  return track.startMs - windowMs <= ep.endMs && track.endMs + windowMs >= ep.startMs;
}

/** The candidate with the largest overlap (ties: the lower track id). */
function best(ep: EpisodeSpan, candidates: TrackCandidate[]): [TrackCandidate, number] {
  let top: [TrackCandidate, number] | null = null;
  for (const track of candidates) {
    const overlap = trackOverlap(ep, track);
    if (
      top === null ||
      overlap > top[1] ||
      (overlap === top[1] && track.trackId < top[0].trackId)
    ) {
      top = [track, overlap];
    }
  }
  if (top === null) throw new Error("no candidates");
  return top;
}

const round = (v: number) => Math.round(v * 1e6) / 1e6;

/**
 * Pure attribution of an episode to the dog tracks in `candidates` (those outside the window
 * are ignored):
 * - same-camera tracks: visible, the one with the largest overlap,
 *   confidence min(0.9, 0.6 + 0.3 · overlap) / sqrt(same-camera tracks);
 * - else other-camera tracks: other_camera, confidence 0.3 · overlap;
 * - else unattributed, confidence 0.
 */
export function attribute(
  ep: EpisodeSpan,
  candidates: readonly TrackCandidate[],
  windowMs: number,
): Attribution {
  const near = candidates.filter((t) => withinWindow(ep, t, windowMs));
  const same = near.filter((t) => t.cameraId === ep.cameraId);
  if (same.length > 0) {
    const [track, overlap] = best(ep, same);
    return {
      attribution: "visible",
      trackId: track.trackId,
      confidence: round(Math.min(0.9, 0.6 + 0.3 * overlap) / Math.sqrt(same.length)),
      candidates: near.length,
    };
  }
  if (near.length > 0) {
    const [track, overlap] = best(ep, near);
    return {
      attribution: "other_camera",
      trackId: track.trackId,
      confidence: round(0.3 * overlap),
      candidates: near.length,
    };
  }
  return { attribution: "unattributed", trackId: null, confidence: 0, candidates: 0 };
}

type Tx = Parameters<Parameters<DbHandle["db"]["transaction"]>[0]>[0];

const trackEnd = sql<number>`coalesce(${tracks.endMs}, ${tracks.lastSeenMs})`;

/** Dog tracks of any camera within `windowMs` of [fromMs, toMs]. */
export function dogTracksNear(
  tx: Tx,
  fromMs: number,
  toMs: number,
  windowMs: number,
): TrackCandidate[] {
  return tx
    .select({
      trackId: tracks.id,
      cameraId: tracks.cameraId,
      startMs: tracks.startMs,
      endMs: trackEnd,
    })
    .from(tracks)
    .where(
      and(
        eq(tracks.class, "dog"),
        lte(tracks.startMs, toMs + windowMs),
        // Bounds the index range: no stored track is longer than TRACK_LOOKBACK_MS.
        gte(tracks.startMs, fromMs - windowMs - TRACK_LOOKBACK_MS),
        gte(trackEnd, fromMs - windowMs),
      ),
    )
    .orderBy(asc(tracks.id))
    .all();
}

/** Attribute a closed episode and store the result. */
export function attributeEpisode(
  tx: Tx,
  episode: { id: number } & EpisodeSpan,
  windowMs: number,
): Attribution {
  const result = attribute(
    episode,
    dogTracksNear(tx, episode.startMs, episode.endMs, windowMs),
    windowMs,
  );
  tx.update(barkEpisodes)
    .set({
      attribution: result.attribution,
      trackId: result.trackId,
      attributionConfidence: result.confidence,
      attributionCandidates: result.candidates,
    })
    .where(eq(barkEpisodes.id, episode.id))
    .run();
  return result;
}

/**
 * A dog track started or ended: re-attribute the closed episodes that are not visible yet and
 * ended at most `windowMs` before the track started. Returns bark.updated events for the
 * episodes whose attribution changed.
 */
export function reattributeForTrack(
  tx: Tx,
  track: { startMs: number },
  windowMs: number,
): ServerEvent[] {
  const episodes = tx
    .select({
      id: barkEpisodes.id,
      cameraId: barkEpisodes.cameraId,
      startMs: barkEpisodes.startMs,
      endMs: barkEpisodes.endMs,
      attribution: barkEpisodes.attribution,
      trackId: barkEpisodes.trackId,
      confidence: barkEpisodes.attributionConfidence,
      candidates: barkEpisodes.attributionCandidates,
    })
    .from(barkEpisodes)
    .where(
      and(
        isNotNull(barkEpisodes.endMs),
        gte(barkEpisodes.endMs, track.startMs - windowMs),
        inArray(barkEpisodes.attribution, ["pending", "unattributed", "other_camera"]),
      ),
    )
    .all();
  const events: ServerEvent[] = [];
  for (const ep of episodes) {
    if (ep.endMs === null) continue;
    const result = attributeEpisode(tx, { ...ep, endMs: ep.endMs }, windowMs);
    if (
      result.attribution !== ep.attribution ||
      result.trackId !== ep.trackId ||
      result.confidence !== ep.confidence ||
      result.candidates !== ep.candidates
    ) {
      events.push({ type: "bark.updated", episodeId: ep.id });
    }
  }
  return events;
}

/** Share of the shorter of two intervals that they have in common (a point inside: 1). */
export function sharedFraction(
  a: { startMs: number; endMs: number },
  b: { startMs: number; endMs: number },
): number {
  const common = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs);
  if (common < 0) return 0;
  const shorter = Math.min(a.endMs - a.startMs, b.endMs - b.startMs);
  return shorter <= 0 ? 1 : Math.min(1, common / shorter);
}

/**
 * A closed episode: find other cameras' closed episodes that share at least DUPLICATE_OVERLAP
 * of the shorter one. Of each pair the one with the lower peak score (on a tie, the newer one)
 * becomes a duplicate of the other, unless it is a duplicate already. Returns bark.updated
 * events for other episodes it changed (the episode itself is announced by its caller).
 */
export function markDuplicates(tx: Tx, episodeId: number): ServerEvent[] {
  const ep = tx
    .select({
      id: barkEpisodes.id,
      cameraId: barkEpisodes.cameraId,
      startMs: barkEpisodes.startMs,
      endMs: barkEpisodes.endMs,
      peakScore: barkEpisodes.peakScore,
      duplicateOfId: barkEpisodes.duplicateOfId,
    })
    .from(barkEpisodes)
    .where(eq(barkEpisodes.id, episodeId))
    .get();
  if (!ep || ep.endMs === null) return [];
  const self = { ...ep, endMs: ep.endMs };
  const others = tx
    .select({
      id: barkEpisodes.id,
      startMs: barkEpisodes.startMs,
      endMs: barkEpisodes.endMs,
      peakScore: barkEpisodes.peakScore,
      duplicateOfId: barkEpisodes.duplicateOfId,
    })
    .from(barkEpisodes)
    .where(
      and(
        ne(barkEpisodes.cameraId, ep.cameraId),
        isNotNull(barkEpisodes.endMs),
        lte(barkEpisodes.startMs, self.endMs),
        gte(barkEpisodes.endMs, self.startMs),
        // Bounds the index range: no episode is longer than a day.
        gte(barkEpisodes.startMs, self.startMs - TRACK_LOOKBACK_MS),
      ),
    )
    .orderBy(asc(barkEpisodes.id))
    .all();
  const events: ServerEvent[] = [];
  let selfDuplicateOf = self.duplicateOfId;
  for (const other of others) {
    if (other.endMs === null) continue;
    if (sharedFraction(self, { startMs: other.startMs, endMs: other.endMs }) < DUPLICATE_OVERLAP) {
      continue;
    }
    const selfPeak = self.peakScore ?? 0;
    const otherPeak = other.peakScore ?? 0;
    // Ties: the episode being closed now (the newer one) is the duplicate.
    if (selfPeak <= otherPeak) {
      if (selfDuplicateOf === null && other.duplicateOfId !== self.id) {
        tx.update(barkEpisodes)
          .set({ duplicateOfId: other.id })
          .where(and(eq(barkEpisodes.id, self.id), isNull(barkEpisodes.duplicateOfId)))
          .run();
        selfDuplicateOf = other.id;
      }
    } else if (other.duplicateOfId === null && selfDuplicateOf !== other.id) {
      tx.update(barkEpisodes)
        .set({ duplicateOfId: self.id })
        .where(and(eq(barkEpisodes.id, other.id), isNull(barkEpisodes.duplicateOfId)))
        .run();
      events.push({ type: "bark.updated", episodeId: other.id });
    }
  }
  return events;
}

// Per-track identities (design-4): the matcher's verdict is stored in auto_*, the user's
// correction beside it (never overwriting auto_*), and effective_* = correction ?? auto. When
// the effective dog changes, the track's derived activity moves with it in the same
// transaction (activity/derive.ts).
import { dogs, trackEmbeddings, trackIdentities } from "@doggodash/db";
import type { CropPrediction, ServerEvent } from "@doggodash/shared";
import { and, asc, eq } from "drizzle-orm";
import { applyIdentityChange, type Conn, isDogGroup, loadTrack } from "../activity/derive.js";
import { type GalleryState, vectorFromBlob } from "./gallery.js";
import {
  dogIdOf,
  type EmbeddingMatch,
  type Lighting,
  type MatcherSettings,
  matchEmbedding,
  type TrackVerdict,
  voteTrack,
} from "./matcher.js";
import type { DeriveSettings } from "./settings.js";

export type EffectiveStatus = "pending" | "dog" | "not_ours" | "unknown" | "mixed" | "not_a_dog";
export type CorrectionKind = "dog" | "not_ours" | "mixed" | "not_a_dog";

export interface Effective {
  status: EffectiveStatus;
  dogId: number | null;
}

export interface Correction {
  kind: CorrectionKind;
  /** Required for "dog", else ignored. */
  dogId?: number | null;
}

export type IdentityErrorCode =
  | "not_found"
  | "not_dog_group"
  | "unknown_dog"
  | "archived_dog"
  | "bad_request";

export class IdentityError extends Error {
  override name = "IdentityError";
  readonly code: IdentityErrorCode;
  constructor(code: IdentityErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The dog of an effective identity (NULL unless one of the user's dogs). */
export const dogOf = (e: Effective | null): number | null => (e?.status === "dog" ? e.dogId : null);

export interface StoredEmbedding {
  id: number;
  tsMs: number;
  lighting: Lighting;
  vector: Float32Array;
}

/** The track's embeddings of `model` (others are never compared with the gallery). */
export function trackEmbeddingsOf(
  conn: Conn,
  trackId: number,
  model: string | null,
): StoredEmbedding[] {
  if (model === null) return [];
  return conn
    .select({
      id: trackEmbeddings.id,
      tsMs: trackEmbeddings.tsMs,
      lighting: trackEmbeddings.lighting,
      vector: trackEmbeddings.vector,
    })
    .from(trackEmbeddings)
    .where(and(eq(trackEmbeddings.trackId, trackId), eq(trackEmbeddings.model, model)))
    .orderBy(asc(trackEmbeddings.tsMs), asc(trackEmbeddings.id))
    .all()
    .map((r) => ({ ...r, vector: vectorFromBlob(r.vector) }));
}

/** API shape of one embedding's match (null when its lighting's gallery is not decisive). */
export function cropPrediction(m: EmbeddingMatch): CropPrediction | null {
  if (m.s1 === null || m.c1 === null) return null;
  const clamp = (v: number) => Math.min(1, Math.max(-1, v));
  const voteDog = m.vote === "unknown" ? null : dogIdOf(m.vote);
  return {
    vote: m.vote === "unknown" ? "unknown" : m.vote === "not_ours" ? "not_ours" : "dog",
    dogId: voteDog,
    s1: clamp(m.s1),
    s2: clamp(m.s2),
  };
}

export interface AutoResult {
  verdict: TrackVerdict;
  embeddings: number;
}

/** The matcher's verdict over the track's embeddings with the current gallery. */
export function computeAuto(
  conn: Conn,
  trackId: number,
  open: boolean,
  gallery: GalleryState,
  settings: MatcherSettings,
): AutoResult {
  const embeddings = trackEmbeddingsOf(conn, trackId, gallery.model);
  const matches = embeddings.map((e) => matchEmbedding(gallery.prepared, e));
  return { verdict: voteTrack(matches, { open, settings }), embeddings: embeddings.length };
}

interface IdentityRow {
  autoStatus: "pending" | "dog" | "not_ours" | "unknown";
  autoDogId: number | null;
  correction: CorrectionKind | null;
  correctionDogId: number | null;
  effectiveStatus: EffectiveStatus;
  effectiveDogId: number | null;
}

function readRow(conn: Conn, trackId: number): IdentityRow | undefined {
  return conn
    .select({
      autoStatus: trackIdentities.autoStatus,
      autoDogId: trackIdentities.autoDogId,
      correction: trackIdentities.correction,
      correctionDogId: trackIdentities.correctionDogId,
      effectiveStatus: trackIdentities.effectiveStatus,
      effectiveDogId: trackIdentities.effectiveDogId,
    })
    .from(trackIdentities)
    .where(eq(trackIdentities.trackId, trackId))
    .get();
}

function effectiveOf(
  row: Pick<IdentityRow, "autoStatus" | "autoDogId" | "correction" | "correctionDogId">,
): Effective {
  if (row.correction !== null) {
    return {
      status: row.correction,
      dogId: row.correction === "dog" ? row.correctionDogId : null,
    };
  }
  return { status: row.autoStatus, dogId: row.autoStatus === "dog" ? row.autoDogId : null };
}

export interface IdentityWrite {
  auto?: { result: AutoResult; galleryRev: number; nowMs: number };
  /** undefined: keep; null: clear; else set. */
  correction?: { value: Correction | null; nowMs: number };
}

export interface IdentityChange {
  trackId: number;
  cameraId: string;
  before: Effective;
  after: Effective;
  changed: boolean;
}

/**
 * Writes auto_* and/or the correction of one dog-group track and recomputes effective_*.
 * auto_* and the correction never overwrite each other.
 */
export function writeIdentity(conn: Conn, trackId: number, write: IdentityWrite): IdentityChange {
  const track = loadTrack(conn, trackId);
  if (!track) throw new IdentityError("not_found", "no such track");
  if (!isDogGroup(track.class)) throw new IdentityError("not_dog_group", "not a dog or cat track");
  conn.insert(trackIdentities).values({ trackId }).onConflictDoNothing().run();
  const row = readRow(conn, trackId) as IdentityRow;
  const before: Effective = { status: row.effectiveStatus, dogId: row.effectiveDogId };
  const next = { ...row };
  const set: Partial<typeof trackIdentities.$inferInsert> = {};
  if (write.auto) {
    const { verdict } = write.auto.result;
    next.autoStatus = verdict.status;
    next.autoDogId = verdict.status === "dog" ? verdict.dogId : null;
    set.autoStatus = next.autoStatus;
    set.autoDogId = next.autoDogId;
    set.autoConfidence =
      verdict.status === "dog" || verdict.status === "not_ours"
        ? Math.min(1, Math.max(0, verdict.confidence))
        : null;
    set.autoVotes = JSON.stringify(verdict.votes);
    set.embeddings = write.auto.result.embeddings;
    set.galleryRev = write.auto.galleryRev;
    set.computedMs = write.auto.nowMs;
  }
  if (write.correction) {
    const c = write.correction.value;
    next.correction = c?.kind ?? null;
    next.correctionDogId = c?.kind === "dog" ? (c.dogId ?? null) : null;
    set.correction = next.correction;
    set.correctionDogId = next.correctionDogId;
    set.correctedMs = c === null ? null : write.correction.nowMs;
  }
  const after = effectiveOf(next);
  set.effectiveStatus = after.status;
  set.effectiveDogId = after.dogId;
  conn.update(trackIdentities).set(set).where(eq(trackIdentities.trackId, trackId)).run();
  return {
    trackId,
    cameraId: track.cameraId,
    before,
    after,
    changed: before.status !== after.status || before.dogId !== after.dogId,
  };
}

/** The SSE event of an effective identity change. */
export function identityEvent(change: IdentityChange): ServerEvent {
  return {
    type: "track.identity",
    trackId: change.trackId,
    cameraId: change.cameraId,
    status: change.after.status,
    dogId: change.after.dogId,
  };
}

/**
 * Applies an identity change to the track's derived rows (same transaction) and collects the
 * events. Returns true when the track has derived rows that moved.
 */
export function propagateChange(
  conn: Conn,
  change: IdentityChange,
  derive: DeriveSettings,
  events: ServerEvent[],
): boolean {
  if (!change.changed) return false;
  events.push(identityEvent(change));
  const oldDog = dogOf(change.before);
  const newDog = dogOf(change.after);
  if (oldDog === newDog) return false;
  return applyIdentityChange(conn, change.trackId, oldDog, newDog, derive);
}

/** Checks the dog of a "dog" correction: it exists and is not archived. */
export function checkCorrection(conn: Conn, c: Correction): Correction {
  if (c.kind !== "dog") return { kind: c.kind, dogId: null };
  if (c.dogId === undefined || c.dogId === null) {
    throw new IdentityError("bad_request", "a dog correction needs a dogId");
  }
  const dog = conn
    .select({ archivedMs: dogs.archivedMs })
    .from(dogs)
    .where(eq(dogs.id, c.dogId))
    .get();
  if (!dog) throw new IdentityError("unknown_dog", "no such dog");
  if (dog.archivedMs !== null) throw new IdentityError("archived_dog", "the dog is archived");
  return { kind: "dog", dogId: c.dogId };
}

// Identity read and write queries for the routes (design-4/6/8): dogs, crops and their labels,
// track identities, identity spans and the blind review list. Pure over the database: no file
// access, no HTTP. Held-out content is filtered in the SQL (NOT EXISTS over held-out spans), so
// nothing above this module can forget it.
import {
  cropLabels,
  type Db,
  dogs,
  identitySpans,
  trackEmbeddings,
  trackIdentities,
  tracks,
} from "@doggodash/db";
import {
  analyticsRoutes,
  apiPath,
  type Crop,
  type CropLabel,
  type CropLabelRefusal,
  type CropPrediction,
  type CropsQuery,
  DOG_COLOR_PRESETS,
  type Dog,
  type DogCreate,
  type DogPatch,
  IDENTITY_REASONS,
  type IdentityCorrection,
  type IdentityLabel,
  type IdentitySpan,
  type IdentitySpanCreate,
  type IdentitySpanPatch,
  type Lighting,
  type Posture,
  postureProbsSchema,
  REVIEW_CROPS_PER_TRACK,
  type ReviewList,
  type TrackIdentity,
} from "@doggodash/shared";
import { and, asc, desc, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import { validCropPath } from "./crops.js";
import {
  buildGallery,
  type ClassKey,
  dogIdOf,
  dogKey,
  type Gallery,
  type GalleryItem,
  type MatcherSettings,
  matchEmbedding,
  type PreparedGallery,
  prepareGallery,
} from "./matcher.js";

/** Track classes that get identities, activity and the review (design-5). */
export const DOG_GROUP = ["dog", "cat"] as const;
const DOG_GROUP_SQL = sql.raw(`(${DOG_GROUP.map((c) => `'${c}'`).join(", ")})`);

/**
 * True when `ts` of camera `camera` lies inside a held-out identity span (camera_id NULL covers
 * every camera). The one held-out predicate of the identity area: every query that must never
 * see evaluation data uses it.
 */
export function heldOutAt(camera: unknown, ts: unknown): SQL {
  return sql`EXISTS (SELECT 1 FROM identity_spans hs WHERE hs.held_out = 1
    AND (hs.camera_id IS NULL OR hs.camera_id = ${camera})
    AND ${ts} >= hs.start_ms AND ${ts} < hs.end_ms)`;
}

/** f32 little-endian BLOB -> Float32Array (copied: the Buffer may be unaligned). */
export function vectorOf(blob: Buffer): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

// ---------------------------------------------------------------------------------------------
// Dogs

type DogRow = typeof dogs.$inferSelect;

function toDog(row: DogRow): Dog {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    sortOrder: row.sortOrder,
    archived: row.archivedMs !== null,
    createdMs: row.createdMs,
  };
}

/** Active dogs first, then by sortOrder and id. */
export function listDogs(db: Db): Dog[] {
  return db
    .select()
    .from(dogs)
    .orderBy(sql`${dogs.archivedMs} IS NOT NULL`, asc(dogs.sortOrder), asc(dogs.id))
    .all()
    .map(toDog);
}

/** Ids of the active (not archived) dogs, ascending. */
export function activeDogIds(db: Db): number[] {
  return db
    .select({ id: dogs.id })
    .from(dogs)
    .where(isNull(dogs.archivedMs))
    .orderBy(asc(dogs.id))
    .all()
    .map((r) => r.id);
}

/** "active", "archived", or null for an unknown dog id. */
export function dogState(db: Db, dogId: number): "active" | "archived" | null {
  const row = db.select({ a: dogs.archivedMs }).from(dogs).where(eq(dogs.id, dogId)).get();
  if (!row) return null;
  return row.a === null ? "active" : "archived";
}

/** Why a dog id cannot be used for a new label or correction, or null when it can. */
export function dogRefusal(db: Db, dogId: number): "unknown_dog" | "archived_dog" | null {
  const state = dogState(db, dogId);
  if (state === null) return "unknown_dog";
  return state === "archived" ? "archived_dog" : null;
}

/** An active dog (other than `exceptId`) already has the name (case-insensitive column). */
function activeNameTaken(db: Db, name: string, exceptId: number | null): boolean {
  const row = db
    .select({ id: dogs.id })
    .from(dogs)
    .where(
      and(
        eq(dogs.name, name),
        isNull(dogs.archivedMs),
        exceptId === null ? undefined : ne(dogs.id, exceptId),
      ),
    )
    .get();
  return row !== undefined;
}

export function createDog(db: Db, body: DogCreate, nowMs: number): Dog | "duplicate_name" {
  if (activeNameTaken(db, body.name, null)) return "duplicate_name";
  const used = new Set(
    db
      .select({ color: dogs.color })
      .from(dogs)
      .where(isNull(dogs.archivedMs))
      .all()
      .map((r) => r.color),
  );
  const next = db
    .select({ n: sql<number>`coalesce(max(${dogs.sortOrder}) + 1, 0)` })
    .from(dogs)
    .get();
  const color =
    body.color ??
    DOG_COLOR_PRESETS.find((c) => !used.has(c)) ??
    (DOG_COLOR_PRESETS[used.size % DOG_COLOR_PRESETS.length] as string);
  const row = db
    .insert(dogs)
    .values({
      name: body.name,
      color,
      sortOrder: next?.n ?? 0,
      createdMs: nowMs,
      updatedMs: nowMs,
    })
    .returning()
    .get();
  return toDog(row);
}

/** null: unknown dog. Un-archiving needs the name to be free among the active dogs. */
export function patchDog(
  db: Db,
  dogId: number,
  patch: DogPatch,
  nowMs: number,
): Dog | "duplicate_name" | null {
  const row = db.select().from(dogs).where(eq(dogs.id, dogId)).get();
  if (!row) return null;
  const name = patch.name ?? row.name;
  const archivedMs =
    patch.archived === undefined
      ? row.archivedMs
      : patch.archived
        ? (row.archivedMs ?? nowMs)
        : null;
  if (archivedMs === null && activeNameTaken(db, name, dogId)) return "duplicate_name";
  const set: Partial<typeof dogs.$inferInsert> = { updatedMs: nowMs, archivedMs, name };
  if (patch.color !== undefined) set.color = patch.color;
  if (patch.sortOrder !== undefined) set.sortOrder = patch.sortOrder;
  const updated = db.update(dogs).set(set).where(eq(dogs.id, dogId)).returning().get();
  return updated ? toDog(updated) : null;
}

// ---------------------------------------------------------------------------------------------
// Gallery membership and predictions

/** What predictions are computed against: the current gallery and its embedder model. */
export interface PredictionContext {
  model: string | null;
  prepared: PreparedGallery;
}

/**
 * The gallery class an embedding contributes (design-4), or null. Its own crop label wins
 * (dog / not_ours; unsure and bad_crop keep it out); without an identity label, a track
 * corrected to a dog or not_ours lends its class when `fromCorrections`. Held-out embeddings
 * and corrections of tracks starting in a held-out span never count. Archived dogs' classes
 * are dropped later by prepareGallery.
 */
export function galleryClassOf(
  row: {
    identity: IdentityLabel | null;
    labelDogId: number | null;
    correction: IdentityCorrection | null;
    correctionDogId: number | null;
    heldOut: boolean;
    trackHeldOut: boolean;
  },
  fromCorrections: boolean,
): ClassKey | null {
  if (row.heldOut) return null;
  if (row.identity !== null) {
    if (row.identity === "dog" && row.labelDogId !== null) return dogKey(row.labelDogId);
    return row.identity === "not_ours" ? "not_ours" : null;
  }
  if (!fromCorrections || row.trackHeldOut) return null;
  if (row.correction === "dog" && row.correctionDogId !== null) {
    return dogKey(row.correctionDogId);
  }
  return row.correction === "not_ours" ? "not_ours" : null;
}

const e = trackEmbeddings;

const membershipColumns = {
  identity: cropLabels.identity,
  labelDogId: cropLabels.dogId,
  correction: trackIdentities.correction,
  correctionDogId: trackIdentities.correctionDogId,
  heldOut: sql<number>`${heldOutAt(e.cameraId, e.tsMs)}`,
  trackHeldOut: sql<number>`${heldOutAt(tracks.cameraId, tracks.startMs)}`,
};

/** Gallery items of `model` built from the database with the design-4 rules. */
export function galleryItems(db: Db, model: string, fromCorrections: boolean): GalleryItem[] {
  const rows = db
    .select({ lighting: e.lighting, vector: e.vector, ...membershipColumns })
    .from(e)
    .innerJoin(tracks, eq(tracks.id, e.trackId))
    .leftJoin(cropLabels, eq(cropLabels.embeddingId, e.id))
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, e.trackId))
    .where(
      and(
        eq(e.model, model),
        sql`(${cropLabels.identity} IN ('dog', 'not_ours') OR (${cropLabels.identity} IS NULL AND ${trackIdentities.correction} IN ('dog', 'not_ours')))`,
      ),
    )
    .all();
  const items: GalleryItem[] = [];
  for (const r of rows) {
    const classKey = galleryClassOf(
      { ...r, heldOut: r.heldOut === 1, trackHeldOut: r.trackHeldOut === 1 },
      fromCorrections,
    );
    if (classKey !== null)
      items.push({ vector: vectorOf(r.vector), lighting: r.lighting, classKey });
  }
  return items;
}

/** The model of the newest embedding (the gallery's model when the identity service has none). */
export function latestModel(db: Db): string | null {
  return db.select({ model: e.model }).from(e).orderBy(desc(e.id)).limit(1).get()?.model ?? null;
}

/** Labelled crops of another model than the current one (gallery warning model_changed). */
export function labelsOfOtherModels(db: Db, model: string): boolean {
  return (
    db
      .select({ one: sql`1` })
      .from(cropLabels)
      .innerJoin(e, eq(e.id, cropLabels.embeddingId))
      .where(and(ne(e.model, model), inArray(cropLabels.identity, ["dog", "not_ours"])))
      .limit(1)
      .get() !== undefined
  );
}

/** The current gallery as the routes use it (the identity service's gallery view). */
export interface GallerySnapshot {
  rev: number;
  /** The embedder model the gallery is built for; null before the daemon's first hello. */
  model: string | null;
  /** Raw class sums per lighting (current model only, held-out content excluded). */
  gallery: Gallery;
  activeDogIds: number[];
  settings: MatcherSettings;
  /** Embedding id -> class of every gallery vector, when the identity service provides it. */
  members?: ReadonlyMap<number, ClassKey>;
}

/** A snapshot built straight from the database (when no identity service provides one). */
export function databaseSnapshot(
  db: Db,
  settings: MatcherSettings & { galleryFromCorrections: boolean },
  rev = 0,
): GallerySnapshot {
  const model = latestModel(db);
  return {
    rev,
    model,
    gallery: buildGallery(
      model === null ? [] : galleryItems(db, model, settings.galleryFromCorrections),
    ),
    activeDogIds: activeDogIds(db),
    settings: {
      minGallery: settings.minGallery,
      minScore: settings.minScore,
      minMargin: settings.minMargin,
      minVotes: settings.minVotes,
      minShare: settings.minShare,
    },
  };
}

export function predictionContext(snapshot: GallerySnapshot): PredictionContext {
  return {
    model: snapshot.model,
    prepared: prepareGallery(snapshot.gallery, snapshot.activeDogIds, snapshot.settings),
  };
}

/** A crop's prediction against the current gallery; null when not decisive or another model. */
export function predict(
  ctx: PredictionContext | null,
  row: { model: string; lighting: Lighting; vector: Buffer },
): CropPrediction | null {
  if (ctx === null || ctx.model === null || row.model !== ctx.model) return null;
  const m = matchEmbedding(ctx.prepared, { vector: vectorOf(row.vector), lighting: row.lighting });
  if (m.s1 === null) return null;
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  const dogId = m.vote === "unknown" ? null : dogIdOf(m.vote);
  return {
    vote: m.vote === "unknown" ? "unknown" : dogId === null ? "not_ours" : "dog",
    dogId,
    s1: clamp(m.s1),
    s2: clamp(m.s2),
  };
}

// ---------------------------------------------------------------------------------------------
// Crops

const cropColumns = {
  id: e.id,
  trackId: e.trackId,
  cameraId: e.cameraId,
  tsMs: e.tsMs,
  lighting: e.lighting,
  pxH: e.pxH,
  source: e.source,
  x: e.x,
  y: e.y,
  w: e.w,
  h: e.h,
  model: e.model,
  vector: e.vector,
  cropPath: e.cropPath,
  identity: cropLabels.identity,
  labelDogId: cropLabels.dogId,
  posture: cropLabels.posture,
  hasLabel: sql<number>`${cropLabels.embeddingId} IS NOT NULL`,
  heldOut: sql<number>`${heldOutAt(e.cameraId, e.tsMs)}`,
};

type CropRow = {
  id: number;
  trackId: number;
  cameraId: string;
  tsMs: number;
  lighting: Lighting;
  pxH: number;
  source: "sub" | "main";
  x: number;
  y: number;
  w: number;
  h: number;
  model: string;
  vector: Buffer;
  cropPath: string | null;
  identity: IdentityLabel | null;
  labelDogId: number | null;
  posture: Posture | null;
  hasLabel: number;
  heldOut: number;
};

function labelOf(row: Pick<CropRow, "hasLabel" | "identity" | "labelDogId" | "posture">) {
  if (!row.hasLabel) return null;
  return { identity: row.identity, dogId: row.labelDogId, posture: row.posture } as CropLabel;
}

function toCrop(row: CropRow, ctx: PredictionContext | null): Crop {
  const heldOut = row.heldOut === 1;
  return {
    embeddingId: row.id,
    trackId: row.trackId,
    cameraId: row.cameraId,
    tsMs: row.tsMs,
    lighting: row.lighting,
    pxH: row.pxH,
    source: row.source,
    box: { x: row.x, y: row.y, w: row.w, h: row.h },
    // Held-out crops are evaluation data: the model's guess stays hidden (blind).
    prediction: heldOut ? null : predict(ctx, row),
    label: labelOf(row),
    heldOut,
    hasImage: validCropPath(row.cropPath),
  };
}

function cropSelect(db: Db) {
  return db
    .select(cropColumns)
    .from(e)
    .leftJoin(cropLabels, eq(cropLabels.embeddingId, e.id))
    .$dynamic();
}

/** One crop, or null. */
export function cropById(db: Db, embeddingId: number, ctx: PredictionContext | null): Crop | null {
  const row = cropSelect(db).where(eq(e.id, embeddingId)).get() as CropRow | undefined;
  return row ? toCrop(row, ctx) : null;
}

/** Uncertain order: candidates scored per page (newest first) before sorting by margin. */
export const UNCERTAIN_CANDIDATES = 5_000;
const NO_MARGIN = 2_000_001;

function marginKey(prediction: CropPrediction | null): number {
  return prediction === null ? NO_MARGIN : Math.round((prediction.s1 - prediction.s2) * 1e6);
}

function parseCursor(cursor: string | undefined, tag: string, parts: number): number[] | null {
  if (cursor === undefined) return null;
  const fields = cursor.split("~");
  if (fields[0] !== tag || fields.length !== parts + 1) return null;
  const nums = fields.slice(1).map(Number);
  return nums.every((n) => Number.isSafeInteger(n) && n >= 0) ? nums : null;
}

export class BadCursorError extends Error {}

/**
 * A page of crops (design-6). Unlabelled and labelled lists leave held-out crops out; "all"
 * returns them flagged. spread: round-robin over tracks (rank of the crop within its track over
 * the camera/time/lighting selection, then newest track first), so a page covers many tracks and
 * labelling a page never shifts the next one; uncertain: smallest margin first; time: newest.
 */
export function listCrops(
  db: Db,
  q: CropsQuery,
  ctx: PredictionContext | null,
): { items: Crop[]; nextCursor: string | null } {
  const base: (SQL | undefined)[] = [
    q.cameraId === undefined ? undefined : eq(e.cameraId, q.cameraId),
    q.from === undefined ? undefined : sql`${e.tsMs} >= ${q.from}`,
    q.to === undefined ? undefined : sql`${e.tsMs} < ${q.to}`,
    q.lighting === undefined ? undefined : eq(e.lighting, q.lighting),
    q.trackId === undefined ? undefined : eq(e.trackId, q.trackId),
  ];
  const status: (SQL | undefined)[] = [
    q.status === "unlabelled" ? sql`${cropLabels.embeddingId} IS NULL` : undefined,
    q.status === "labelled" ? sql`${cropLabels.embeddingId} IS NOT NULL` : undefined,
    q.status === "all" ? undefined : sql`NOT ${heldOutAt(e.cameraId, e.tsMs)}`,
  ];

  if (q.order === "time") {
    const after = parseCursor(q.cursor, "t", 2);
    if (q.cursor !== undefined && after === null) throw new BadCursorError();
    const rows = cropSelect(db)
      .where(
        and(
          ...base,
          ...status,
          after === null
            ? undefined
            : sql`(${e.tsMs} < ${after[0]} OR (${e.tsMs} = ${after[0]} AND ${e.id} < ${after[1]}))`,
        ),
      )
      .orderBy(desc(e.tsMs), desc(e.id))
      .limit(q.limit + 1)
      .all() as CropRow[];
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => toCrop(r, ctx)),
      nextCursor: rows.length > q.limit && last ? `t~${last.tsMs}~${last.id}` : null,
    };
  }

  if (q.order === "uncertain") {
    const after = parseCursor(q.cursor, "u", 2);
    if (q.cursor !== undefined && after === null) throw new BadCursorError();
    const rows = cropSelect(db)
      .where(and(...base, ...status))
      .orderBy(desc(e.tsMs), desc(e.id))
      .limit(UNCERTAIN_CANDIDATES)
      .all() as CropRow[];
    const scored = rows
      .map((r) => {
        const crop = toCrop(r, ctx);
        return { crop, key: marginKey(crop.prediction) };
      })
      .sort((a, b) => a.key - b.key || a.crop.embeddingId - b.crop.embeddingId)
      .filter(
        (s) =>
          after === null ||
          s.key > (after[0] as number) ||
          (s.key === after[0] && s.crop.embeddingId > (after[1] as number)),
      );
    const page = scored.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map((s) => s.crop),
      nextCursor: scored.length > q.limit && last ? `u~${last.key}~${last.crop.embeddingId}` : null,
    };
  }

  // spread
  const after = parseCursor(q.cursor, "s", 3);
  if (q.cursor !== undefined && after === null) throw new BadCursorError();
  const ranked = db
    .select({
      id: e.id,
      rank: sql<number>`row_number() OVER (PARTITION BY ${e.trackId} ORDER BY ${e.tsMs}, ${e.id})`.as(
        "rank",
      ),
    })
    .from(e)
    .where(and(...base))
    .as("ranked");
  const rows = db
    .select({ ...cropColumns, rank: ranked.rank, trackStartMs: tracks.startMs })
    .from(ranked)
    .innerJoin(e, eq(e.id, ranked.id))
    .innerJoin(tracks, eq(tracks.id, e.trackId))
    .leftJoin(cropLabels, eq(cropLabels.embeddingId, e.id))
    .where(
      and(
        ...status,
        after === null
          ? undefined
          : sql`(${ranked.rank} > ${after[0]} OR (${ranked.rank} = ${after[0]} AND (${tracks.startMs} < ${after[1]} OR (${tracks.startMs} = ${after[1]} AND ${tracks.id} < ${after[2]}))))`,
      ),
    )
    .orderBy(asc(ranked.rank), desc(tracks.startMs), desc(tracks.id))
    .limit(q.limit + 1)
    .all() as (CropRow & { rank: number; trackStartMs: number })[];
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => toCrop(r, ctx)),
    nextCursor:
      rows.length > q.limit && last ? `s~${last.rank}~${last.trackStartMs}~${last.trackId}` : null,
  };
}

export interface CropLabelInput {
  identity: IdentityLabel | null;
  dogId?: number | null | undefined;
  posture?: Posture | null | undefined;
}

/**
 * Put one crop label (design-6): refused for an unknown crop, a crop inside a held-out span, or
 * an unknown / archived dog. A label left with neither identity nor posture is deleted.
 */
export function putCropLabel(
  db: Db,
  embeddingId: number,
  input: CropLabelInput,
  nowMs: number,
): CropLabelRefusal | null {
  const row = db
    .select({
      heldOut: sql<number>`${heldOutAt(e.cameraId, e.tsMs)}`,
      posture: cropLabels.posture,
      created: cropLabels.createdMs,
    })
    .from(e)
    .leftJoin(cropLabels, eq(cropLabels.embeddingId, e.id))
    .where(eq(e.id, embeddingId))
    .get();
  if (!row) return "not_found";
  if (row.heldOut === 1) return "held_out_span";
  const dogId = input.identity === "dog" ? (input.dogId ?? null) : null;
  if (dogId !== null) {
    const refusal = dogRefusal(db, dogId);
    if (refusal) return refusal;
  }
  const posture = input.posture === undefined ? row.posture : input.posture;
  if (input.identity === null && posture === null) {
    db.delete(cropLabels).where(eq(cropLabels.embeddingId, embeddingId)).run();
    return null;
  }
  const values = { identity: input.identity, dogId, posture, updatedMs: nowMs };
  db.insert(cropLabels)
    .values({ embeddingId, ...values, createdMs: nowMs })
    .onConflictDoUpdate({ target: cropLabels.embeddingId, set: values })
    .run();
  return null;
}

/** false: no such crop. Deleting a label is allowed anywhere (it never adds data). */
export function deleteCropLabel(db: Db, embeddingId: number): boolean {
  const exists = db.select({ id: e.id }).from(e).where(eq(e.id, embeddingId)).get();
  if (!exists) return false;
  db.delete(cropLabels).where(eq(cropLabels.embeddingId, embeddingId)).run();
  return true;
}

// ---------------------------------------------------------------------------------------------
// Track identities

const PARSE_REASONS: ReadonlySet<string> = new Set(IDENTITY_REASONS);

function parseVotes(json: string | null) {
  if (json === null) return { votes: null, reason: null };
  try {
    const v = JSON.parse(json) as {
      dogs?: Record<string, number>;
      notOurs?: number;
      unknown?: number;
      total?: number;
      reason?: string;
    };
    return {
      votes: {
        dogs: v.dogs ?? {},
        notOurs: v.notOurs ?? 0,
        unknown: v.unknown ?? 0,
        total: v.total ?? 0,
      },
      reason:
        typeof v.reason === "string" && PARSE_REASONS.has(v.reason)
          ? (v.reason as TrackIdentity["auto"]["reason"])
          : null,
    };
  } catch {
    return { votes: null, reason: null };
  }
}

function parsePosture(json: string | null) {
  if (json === null) return null;
  try {
    const parsed = postureProbsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Whether a track starts inside a held-out span covering its camera; null: no such track. */
export function trackHeldOut(db: Db, trackId: number): boolean | null {
  const row = db
    .select({ h: sql<number>`${heldOutAt(tracks.cameraId, tracks.startMs)}` })
    .from(tracks)
    .where(eq(tracks.id, trackId))
    .get();
  return row ? row.h === 1 : null;
}

/**
 * The identity detail of a track (pending defaults without a row); null: no such track. A
 * held-out track without a correction is under blind review: like held-out crops (toCrop), the
 * model's guess stays hidden, so auto and effective read as pending and no crop has a prediction.
 */
export function trackIdentityDetail(
  db: Db,
  trackId: number,
  ctx: PredictionContext | null,
): TrackIdentity | null {
  const heldOut = trackHeldOut(db, trackId);
  if (heldOut === null) return null;
  const stored = db
    .select()
    .from(trackIdentities)
    .where(eq(trackIdentities.trackId, trackId))
    .get();
  const blind = heldOut && !(stored?.correction && stored.correctedMs !== null);
  const row = blind ? undefined : stored;
  const embeddings = db
    .select({ ...cropColumns, postureProbs: e.posture })
    .from(e)
    .leftJoin(cropLabels, eq(cropLabels.embeddingId, e.id))
    .where(eq(e.trackId, trackId))
    .orderBy(asc(e.tsMs), asc(e.id))
    .all() as (CropRow & { postureProbs: string | null })[];
  const { votes, reason } = parseVotes(row?.autoVotes ?? null);
  return {
    trackId,
    auto: {
      status: row?.autoStatus ?? "pending",
      dogId: row?.autoDogId ?? null,
      confidence: row?.autoConfidence ?? null,
      votes,
      galleryRev: row?.galleryRev ?? null,
      reason,
      computedMs: row?.computedMs ?? null,
    },
    correction:
      row?.correction && row.correctedMs !== null
        ? { kind: row.correction, dogId: row.correctionDogId, correctedMs: row.correctedMs }
        : null,
    effective: { status: row?.effectiveStatus ?? "pending", dogId: row?.effectiveDogId ?? null },
    embeddings: embeddings.map((r) => ({
      embeddingId: r.id,
      tsMs: r.tsMs,
      lighting: r.lighting,
      source: r.source,
      prediction: blind ? null : predict(ctx, r),
      posture: parsePosture(r.postureProbs),
      label: labelOf(r),
      hasImage: validCropPath(r.cropPath),
    })),
    heldOut,
  };
}

/**
 * Write a correction straight into track_identities (used only when the identity service is not
 * there to do it): effective = correction ?? auto. Returns the new effective identity.
 */
export function writeCorrection(
  db: Db,
  trackId: number,
  correction: { kind: IdentityCorrection; dogId: number | null } | null,
  nowMs: number,
): { status: TrackIdentity["effective"]["status"]; dogId: number | null } {
  return db.transaction((tx) => {
    tx.insert(trackIdentities).values({ trackId }).onConflictDoNothing().run();
    const row = tx.select().from(trackIdentities).where(eq(trackIdentities.trackId, trackId)).get();
    const effective = correction
      ? { status: correction.kind, dogId: correction.kind === "dog" ? correction.dogId : null }
      : { status: row?.autoStatus ?? "pending", dogId: row?.autoDogId ?? null };
    tx.update(trackIdentities)
      .set({
        correction: correction?.kind ?? null,
        correctionDogId: correction?.kind === "dog" ? correction.dogId : null,
        correctedMs: correction ? nowMs : null,
        effectiveStatus: effective.status,
        effectiveDogId: effective.dogId,
      })
      .where(eq(trackIdentities.trackId, trackId))
      .run();
    return effective;
  });
}

// ---------------------------------------------------------------------------------------------
// Spans

type SpanRow = typeof identitySpans.$inferSelect;

/** The camera condition of a span over `camera` (NULL span camera: every camera). */
function spanCamera(span: { cameraId: string | null }, camera: unknown): SQL | undefined {
  return span.cameraId === null ? undefined : sql`${camera} = ${span.cameraId}`;
}

function spanCounts(db: Db, span: SpanRow): IdentitySpan["counts"] {
  const t = tracks;
  const inSpan = and(
    sql`${t.class} IN ${DOG_GROUP_SQL}`,
    sql`${t.startMs} >= ${span.startMs} AND ${t.startMs} < ${span.endMs}`,
    spanCamera(span, t.cameraId),
  );
  const trackCounts = db
    .select({
      tracks: sql<number>`count(*)`,
      labelled: sql<number>`coalesce(sum(${trackIdentities.correction} IS NOT NULL), 0)`,
    })
    .from(t)
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, t.id))
    .where(inSpan)
    .get();
  const labels = db
    .select({ n: sql<number>`count(*)` })
    .from(cropLabels)
    .innerJoin(e, eq(e.id, cropLabels.embeddingId))
    .where(
      and(
        sql`${e.tsMs} >= ${span.startMs} AND ${e.tsMs} < ${span.endMs}`,
        spanCamera(span, e.cameraId),
      ),
    )
    .get();
  return {
    tracks: trackCounts?.tracks ?? 0,
    labelled: trackCounts?.labelled ?? 0,
    cropLabels: labels?.n ?? 0,
  };
}

function toSpan(db: Db, row: SpanRow): IdentitySpan {
  return {
    id: row.id,
    cameraId: row.cameraId,
    startMs: row.startMs,
    endMs: row.endMs,
    complete: row.complete,
    heldOut: row.heldOut,
    note: row.note,
    createdMs: row.createdMs,
    updatedMs: row.updatedMs,
    counts: spanCounts(db, row),
  };
}

/** Newest first. */
export function listSpans(db: Db): IdentitySpan[] {
  return db
    .select()
    .from(identitySpans)
    .orderBy(desc(identitySpans.startMs), desc(identitySpans.id))
    .all()
    .map((r) => toSpan(db, r));
}

export function getSpan(db: Db, spanId: number): IdentitySpan | null {
  const row = db.select().from(identitySpans).where(eq(identitySpans.id, spanId)).get();
  return row ? toSpan(db, row) : null;
}

/** The spans with these ids (any order; missing ids are left out). */
export function spansByIds(db: Db, ids: readonly number[]): IdentitySpan[] {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(identitySpans)
    .where(inArray(identitySpans.id, [...ids]))
    .orderBy(asc(identitySpans.id))
    .all()
    .map((r) => toSpan(db, r));
}

export function heldOutSpans(db: Db): IdentitySpan[] {
  return db
    .select()
    .from(identitySpans)
    .where(eq(identitySpans.heldOut, true))
    .orderBy(asc(identitySpans.id))
    .all()
    .map((r) => toSpan(db, r));
}

/** Held-out spans overlapping [fromMs, toMs) of the camera (null: any camera). */
export function heldOutOverlapping(
  db: Db,
  cameraId: string | null,
  fromMs: number,
  toMs: number,
): number[] {
  return db
    .select({ id: identitySpans.id })
    .from(identitySpans)
    .where(
      and(
        eq(identitySpans.heldOut, true),
        sql`${identitySpans.startMs} < ${toMs} AND ${identitySpans.endMs} > ${fromMs}`,
        cameraId === null
          ? undefined
          : sql`(${identitySpans.cameraId} IS NULL OR ${identitySpans.cameraId} = ${cameraId})`,
      ),
    )
    .all()
    .map((r) => r.id);
}

export function createSpan(db: Db, body: IdentitySpanCreate, nowMs: number): IdentitySpan {
  const row = db
    .insert(identitySpans)
    .values({ ...body, createdMs: nowMs, updatedMs: nowMs })
    .returning()
    .get();
  return toSpan(db, row);
}

/**
 * Apply a patch; null: unknown span; "invalid_times" when the merged times break the span
 * limits. Moving the span (times or camera) clears complete unless the patch sets it.
 */
export function patchSpan(
  db: Db,
  spanId: number,
  patch: IdentitySpanPatch,
  nowMs: number,
): { before: IdentitySpan; after: IdentitySpan } | "invalid_times" | null {
  const row = db.select().from(identitySpans).where(eq(identitySpans.id, spanId)).get();
  if (!row) return null;
  const startMs = patch.startMs ?? row.startMs;
  const endMs = patch.endMs ?? row.endMs;
  if (endMs <= startMs || endMs - startMs > 8 * 24 * 3_600_000) return "invalid_times";
  const moved =
    startMs !== row.startMs ||
    endMs !== row.endMs ||
    (patch.cameraId !== undefined && patch.cameraId !== row.cameraId);
  const set: Partial<typeof identitySpans.$inferInsert> = { startMs, endMs, updatedMs: nowMs };
  if (patch.cameraId !== undefined) set.cameraId = patch.cameraId;
  if (patch.heldOut !== undefined) set.heldOut = patch.heldOut;
  if (patch.note !== undefined) set.note = patch.note;
  if (patch.complete !== undefined) set.complete = patch.complete;
  else if (moved) set.complete = false;
  const updated = db
    .update(identitySpans)
    .set(set)
    .where(eq(identitySpans.id, spanId))
    .returning()
    .get();
  if (!updated) return null;
  return { before: toSpan(db, row), after: toSpan(db, updated) };
}

export function deleteSpan(db: Db, spanId: number): void {
  db.delete(identitySpans).where(eq(identitySpans.id, spanId)).run();
}

// ---------------------------------------------------------------------------------------------
// Review (blind for held-out spans)

/** Up to `k` evenly spaced elements of `items` (all of them when there are at most k). */
export function spreadPick<T>(items: readonly T[], k: number): T[] {
  if (items.length <= k) return [...items];
  if (k <= 1) return items.slice(0, Math.max(0, k));
  const out: T[] = [];
  for (let i = 0; i < k; i++) out.push(items[Math.round((i * (items.length - 1)) / (k - 1))] as T);
  return out;
}

/** Dog-group tracks starting in the span, oldest first, keyset paged on (startMs, id). */
export function reviewList(
  db: Db,
  span: IdentitySpan,
  q: { cursor?: string | undefined; limit: number },
): ReviewList {
  const after = parseCursor(q.cursor, "r", 2);
  if (q.cursor !== undefined && after === null) throw new BadCursorError();
  const t = tracks;
  const rows = db
    .select({
      id: t.id,
      cameraId: t.cameraId,
      startMs: t.startMs,
      endMs: t.endMs,
      thumbState: t.thumbState,
      thumbPath: t.thumbPath,
      autoStatus: trackIdentities.autoStatus,
      autoDogId: trackIdentities.autoDogId,
      autoConfidence: trackIdentities.autoConfidence,
      correction: trackIdentities.correction,
      correctionDogId: trackIdentities.correctionDogId,
    })
    .from(t)
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, t.id))
    .where(
      and(
        sql`${t.class} IN ${DOG_GROUP_SQL}`,
        sql`${t.startMs} >= ${span.startMs} AND ${t.startMs} < ${span.endMs}`,
        spanCamera(span, t.cameraId),
        after === null
          ? undefined
          : sql`(${t.startMs} > ${after[0]} OR (${t.startMs} = ${after[0]} AND ${t.id} > ${after[1]}))`,
      ),
    )
    .orderBy(asc(t.startMs), asc(t.id))
    .limit(q.limit + 1)
    .all();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  const items = page.map((r) => {
    const crops = spreadPick(
      db
        .select({ id: e.id, cropPath: e.cropPath })
        .from(e)
        .where(eq(e.trackId, r.id))
        .orderBy(asc(e.tsMs), asc(e.id))
        .all()
        .filter((c) => validCropPath(c.cropPath))
        .map((c) => c.id),
      REVIEW_CROPS_PER_TRACK,
    );
    const thumb = r.thumbState === "done" && r.thumbPath !== null;
    return {
      trackId: r.id,
      cameraId: r.cameraId,
      startMs: r.startMs,
      endMs: r.endMs,
      crops,
      thumbnailUrl:
        crops.length === 0 && thumb
          ? apiPath(analyticsRoutes.thumbnail.path, { trackId: r.id })
          : null,
      truth: r.correction ? { kind: r.correction, dogId: r.correctionDogId } : null,
      // Blind review: a held-out span never shows the model's guess.
      ...(span.heldOut
        ? {}
        : {
            prediction: {
              status: r.autoStatus ?? "pending",
              dogId: r.autoDogId ?? null,
              confidence: r.autoConfidence ?? null,
            },
          }),
    };
  });
  return {
    heldOut: span.heldOut,
    items,
    nextCursor: rows.length > q.limit && last ? `r~${last.startMs}~${last.id}` : null,
    counts: { tracks: span.counts.tracks, labelled: span.counts.labelled },
  };
}

// ---------------------------------------------------------------------------------------------
// Tracks with their embeddings (evaluation and the sweep)

export interface EvalEmbedding {
  embeddingId: number;
  vector: Float32Array;
  lighting: Lighting;
  /** The gallery class this vector contributes (leave-one-out removes it). */
  inGallery?: ClassKey | undefined;
}

export interface EvalTrack {
  id: number;
  correction: IdentityCorrection | null;
  correctionDogId: number | null;
  embeddings: EvalEmbedding[];
}

/**
 * Dog-group tracks with their embeddings of `model`, each marked with the gallery class it
 * contributes. `where` selects the tracks (over `tracks` and `track_identities`).
 */
export function evalTracks(
  db: Db,
  where: SQL | undefined,
  model: string | null,
  fromCorrections: boolean,
  limit: number,
  skipHeldOutEmbeddings = false,
): EvalTrack[] {
  const rows = db
    .select({
      id: tracks.id,
      correction: trackIdentities.correction,
      correctionDogId: trackIdentities.correctionDogId,
    })
    .from(tracks)
    .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
    .where(and(sql`${tracks.class} IN ${DOG_GROUP_SQL}`, where))
    .orderBy(asc(tracks.startMs), asc(tracks.id))
    .limit(limit)
    .all();
  if (rows.length === 0 || model === null) {
    return rows.map((r) => ({ ...r, embeddings: [] }));
  }
  const byTrack = new Map<number, EvalEmbedding[]>();
  const ids = rows.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const embs = db
      .select({
        id: e.id,
        trackId: e.trackId,
        lighting: e.lighting,
        vector: e.vector,
        ...membershipColumns,
      })
      .from(e)
      .innerJoin(tracks, eq(tracks.id, e.trackId))
      .leftJoin(cropLabels, eq(cropLabels.embeddingId, e.id))
      .leftJoin(trackIdentities, eq(trackIdentities.trackId, e.trackId))
      .where(
        and(
          inArray(e.trackId, chunk),
          eq(e.model, model),
          skipHeldOutEmbeddings ? sql`NOT ${heldOutAt(e.cameraId, e.tsMs)}` : undefined,
        ),
      )
      .orderBy(asc(e.tsMs), asc(e.id))
      .all();
    for (const r of embs) {
      const list = byTrack.get(r.trackId) ?? [];
      byTrack.set(r.trackId, list);
      const inGallery = galleryClassOf(
        { ...r, heldOut: r.heldOut === 1, trackHeldOut: r.trackHeldOut === 1 },
        fromCorrections,
      );
      list.push({
        embeddingId: r.id,
        vector: vectorOf(r.vector),
        lighting: r.lighting,
        ...(inGallery ? { inGallery } : {}),
      });
    }
  }
  return rows.map((r) => ({ ...r, embeddings: byTrack.get(r.id) ?? [] }));
}

/** Tracks starting inside the span (camera matched), as a condition over `tracks`. */
export function startsInSpan(span: Pick<IdentitySpan, "cameraId" | "startMs" | "endMs">): SQL {
  return and(
    sql`${tracks.startMs} >= ${span.startMs} AND ${tracks.startMs} < ${span.endMs}`,
    spanCamera(span, tracks.cameraId),
  ) as SQL;
}

/** Tracks with a dog / not_ours correction that start outside every held-out span. */
export function tunableTracks(): SQL {
  return sql`${trackIdentities.correction} IN ('dog', 'not_ours') AND NOT ${heldOutAt(tracks.cameraId, tracks.startMs)}`;
}

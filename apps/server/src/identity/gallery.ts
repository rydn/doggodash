// The identity gallery (design-4): labelled crops (crop_labels identity dog / not_ours) and,
// when galleryFromCorrections is on, the embeddings of corrected tracks that have no identity
// label of their own (a crop label wins; unsure / bad_crop keeps the crop out). Only embeddings
// of the current model count, and held-out data (queries.heldOutAt: an embedding inside a
// held-out span of its camera, or a correction of a track starting in one) is excluded in the
// SQL itself, so held-out truth never reaches the matcher.
import { dogs } from "@doggodash/db";
import type { Gallery as GalleryView, GalleryWarning } from "@doggodash/shared";
import { asc, isNull, sql } from "drizzle-orm";
import type { Conn } from "../activity/derive.js";
import {
  addToGallery,
  type ClassKey,
  createGallery,
  dogIdOf,
  dogKey,
  dot,
  type Gallery,
  galleryCounts,
  type Lighting,
  type MatcherSettings,
  normalize,
  type PreparedGallery,
  prepareGallery,
} from "./matcher.js";
import { heldOutAt } from "./queries.js";

export interface GalleryState {
  rev: number;
  /** Model key the gallery was built for; null when no embedding was ever stored. */
  model: string | null;
  gallery: Gallery;
  prepared: PreparedGallery;
  /** Active (non-archived) dogs by sort order, then id. */
  activeDogIds: number[];
  /** Embedding id -> class, for every vector in the gallery (leave-one-out, predictions). */
  members: Map<number, ClassKey>;
  view: GalleryView;
  builtMs: number;
}

/** Little-endian f32 blob -> vector. */
export function vectorFromBlob(buf: Uint8Array): Float32Array {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Float32Array(Math.floor(buf.byteLength / 4));
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

/** Vector -> little-endian f32 blob. */
export function blobFromVector(v: ArrayLike<number>): Buffer {
  const buf = Buffer.alloc(v.length * 4);
  for (let i = 0; i < v.length; i++) buf.writeFloatLE(v[i] as number, i * 4);
  return buf;
}

/** The model of the newest stored embedding (the gallery's model before the daemon's hello). */
export function latestModel(conn: Conn): string | null {
  const row = conn.get<{ model: string } | undefined>(
    sql`SELECT model FROM track_embeddings ORDER BY ts_ms DESC, id DESC LIMIT 1`,
  );
  return row?.model ?? null;
}

interface GalleryRow {
  id: number;
  vector: Buffer;
  lighting: Lighting;
  identity: "dog" | "not_ours";
  dog_id: number | null;
}

/**
 * The gallery's vectors, with the held-out rule of queries.galleryClassOf (one predicate,
 * heldOutAt): no row comes from an embedding inside a held-out span of its camera (or of every
 * camera), and a correction lends no vectors when its track STARTS in a held-out span (a
 * blind-review answer is evaluation truth even for the track's crops after the span ends).
 * Exported for the held-out exclusion tests.
 */
export function galleryRows(conn: Conn, model: string, fromCorrections: boolean): GalleryRow[] {
  return conn.all<GalleryRow>(sql`
    SELECT e.id AS id, e.vector AS vector, e.lighting AS lighting,
      CASE WHEN l.embedding_id IS NOT NULL THEN l.identity ELSE ti.correction END AS identity,
      CASE WHEN l.embedding_id IS NOT NULL THEN l.dog_id ELSE ti.correction_dog_id END AS dog_id
    FROM track_embeddings e
    JOIN tracks t ON t.id = e.track_id
    LEFT JOIN crop_labels l ON l.embedding_id = e.id AND l.identity IS NOT NULL
    LEFT JOIN track_identities ti ON ti.track_id = e.track_id
    WHERE e.model = ${model}
      AND (
        l.identity IN ('dog', 'not_ours')
        OR (${fromCorrections ? 1 : 0} = 1 AND l.embedding_id IS NULL
            AND ti.correction IN ('dog', 'not_ours')
            AND NOT ${heldOutAt(sql`t.camera_id`, sql`t.start_ms`)})
      )
      AND NOT ${heldOutAt(sql`e.camera_id`, sql`e.ts_ms`)}
    ORDER BY e.id
  `);
}

/** Identity-labelled crops of another model (the gallery lost them when the model changed). */
function otherModelLabels(conn: Conn, model: string): boolean {
  const row = conn.get<{ n: number }>(sql`
    SELECT count(*) AS n FROM crop_labels l JOIN track_embeddings e ON e.id = l.embedding_id
    WHERE l.identity IN ('dog', 'not_ours') AND e.model <> ${model}
  `);
  return (row?.n ?? 0) > 0;
}

export function activeDogIds(conn: Conn): number[] {
  return conn
    .select({ id: dogs.id })
    .from(dogs)
    .where(isNull(dogs.archivedMs))
    .orderBy(asc(dogs.sortOrder), asc(dogs.id))
    .all()
    .map((d) => d.id);
}

export interface BuildGalleryInput {
  rev: number;
  /** Current model key; null: the newest stored embedding's model. */
  model: string | null;
  fromCorrections: boolean;
  settings: MatcherSettings;
  nowMs: number;
}

export function loadGallery(conn: Conn, input: BuildGalleryInput): GalleryState {
  const model = input.model ?? latestModel(conn);
  const gallery = createGallery();
  const members = new Map<number, ClassKey>();
  const items: { vector: Float32Array; lighting: Lighting; classKey: ClassKey }[] = [];
  if (model !== null) {
    for (const row of galleryRows(conn, model, input.fromCorrections)) {
      const classKey: ClassKey =
        row.identity === "dog" && row.dog_id !== null ? dogKey(row.dog_id) : "not_ours";
      if (row.identity === "dog" && row.dog_id === null) continue;
      const vector = vectorFromBlob(row.vector);
      if (gallery.dim !== null && vector.length !== gallery.dim) continue;
      const item = { vector, lighting: row.lighting, classKey };
      addToGallery(gallery, item);
      items.push(item);
      members.set(row.id, classKey);
    }
  }
  const active = activeDogIds(conn);
  const prepared = prepareGallery(gallery, active, input.settings);
  const view = galleryView(input.rev, model, gallery, prepared, active, items, conn);
  return {
    rev: input.rev,
    model,
    gallery,
    prepared,
    activeDogIds: active,
    members,
    view,
    builtMs: input.nowMs,
  };
}

function galleryView(
  rev: number,
  model: string | null,
  gallery: Gallery,
  prepared: PreparedGallery,
  active: number[],
  items: readonly { vector: Float32Array; lighting: Lighting; classKey: ClassKey }[],
  conn: Conn,
): GalleryView {
  const counts = galleryCounts(gallery);
  // Cohesion: mean similarity of a class's vectors to their own centroid (per lighting).
  const centroidOf = new Map<string, Float32Array>();
  for (const lighting of ["day", "ir"] as const) {
    for (const c of prepared.centroids[lighting]) centroidOf.set(`${lighting}|${c.key}`, c.vec);
  }
  const cohesion = new Map<ClassKey, { sum: number; n: number }>();
  for (const it of items) {
    const centroid = centroidOf.get(`${it.lighting}|${it.classKey}`);
    if (!centroid) continue;
    const acc = cohesion.get(it.classKey) ?? { sum: 0, n: 0 };
    acc.sum += dot(normalize(it.vector), centroid);
    acc.n += 1;
    cohesion.set(it.classKey, acc);
  }
  const row = (key: ClassKey) => {
    const c = cohesion.get(key);
    const mean = c && c.n > 0 ? Math.min(1, Math.max(-1, c.sum / c.n)) : null;
    return {
      dogId: key === "not_ours" ? ("not_ours" as const) : (dogIdOf(key) as number),
      day: counts.day[key] ?? 0,
      ir: counts.ir[key] ?? 0,
      cohesion: mean,
    };
  };
  const perDog = [...active.map((id) => row(dogKey(id))), row("not_ours")];
  const warnings: GalleryWarning[] = [];
  if (active.length === 0) warnings.push("no_dogs");
  else {
    if (!prepared.decisive.day) warnings.push("no_day_gallery");
    if (!prepared.decisive.ir) warnings.push("no_ir_gallery");
    if (perDog.some((d) => d.dogId !== "not_ours" && d.day + d.ir === 0)) {
      warnings.push("dog_without_crops");
    }
  }
  if (model !== null && otherModelLabels(conn, model)) warnings.push("model_changed");
  return {
    rev,
    model,
    perDog,
    decisive: { day: prepared.decisive.day, ir: prepared.decisive.ir },
    warnings,
  };
}

// Identity dataset export (design-6/8): <data>/exports/identity-dataset-<UTC stamp>/ with
// embeddings.jsonl ({embeddingId, trackId, model, lighting, vector (base64 f32 LE),
// identityLabel, dogId, postureLabel, crop, heldOut: false}) and crops/<embeddingId>.jpg.
// Held-out content is refused twice: the route answers 400 before calling this, and the exporter
// throws HeldOutSpanError for a held-out selection and selects rows with NOT EXISTS over the
// held-out spans, so nothing inside one is ever written. File names are built from numbers only;
// crop files are copied from validated paths under the crops dir; nothing leaves the machine.
import { existsSync } from "node:fs";
import { copyFile, mkdir, open, rename } from "node:fs/promises";
import { join, relative } from "node:path";
import { cropLabels, type Db, trackEmbeddings } from "@doggodash/db";
import type { IdentityExportResult } from "@doggodash/shared";
import { and, asc, eq, gt, or, type SQL, sql } from "drizzle-orm";
import { exportStamp } from "../audio/export.js";
import type { Logger } from "../log.js";
import { cropFile } from "./crops.js";
import { heldOutAt, heldOutOverlapping } from "./queries.js";

const BATCH = 500;

export class HeldOutSpanError extends Error {
  readonly spanIds: readonly number[];

  constructor(spanIds: readonly number[]) {
    super(`held-out span(s) ${spanIds.join(", ")} cannot be exported`);
    this.name = "HeldOutSpanError";
    this.spanIds = spanIds;
  }
}

export class ExportBusyError extends Error {
  constructor() {
    super("an export is already running");
    this.name = "ExportBusyError";
  }
}

export interface ExportRegion {
  /** null: every camera. */
  cameraId: string | null;
  startMs: number;
  endMs: number;
  /** A held-out span itself (refused). */
  heldOut?: boolean;
  spanId?: number;
}

export interface IdentityExporterOptions {
  db: Db;
  exportsDir: string;
  dataDir: string;
  cropsDir: string;
  log: Logger;
  now: () => number;
}

/**
 * The held-out spans a selection touches: the held-out spans among the regions, and every
 * held-out span overlapping a region on its camera (a NULL-camera span covers every camera).
 */
export function heldOutInSelection(db: Db, regions: readonly ExportRegion[]): number[] {
  const ids = new Set<number>();
  for (const r of regions) {
    if (r.heldOut && r.spanId !== undefined) ids.add(r.spanId);
    for (const id of heldOutOverlapping(db, r.cameraId, r.startMs, r.endMs)) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}

/** Base model name for the trainer ("dinov2-s:<sha12>" -> "dinov2-s"). */
function modelName(model: string): string {
  return model.split(":")[0] ?? model;
}

export class IdentityExporter {
  readonly #o: IdentityExporterOptions;
  #busy = false;

  constructor(options: IdentityExporterOptions) {
    this.#o = options;
  }

  /**
   * Write the embeddings (of `model` when given) inside the regions. Throws HeldOutSpanError
   * when the selection touches a held-out span and ExportBusyError while another export runs.
   */
  async export(
    regions: readonly ExportRegion[],
    model: string | null,
  ): Promise<IdentityExportResult> {
    const heldOut = heldOutInSelection(this.#o.db, regions);
    if (heldOut.length > 0) throw new HeldOutSpanError(heldOut);
    if (this.#busy) throw new ExportBusyError();
    this.#busy = true;
    try {
      return await this.#write(regions, model);
    } finally {
      this.#busy = false;
    }
  }

  async #write(regions: readonly ExportRegion[], model: string | null) {
    const { db } = this.#o;
    const e = trackEmbeddings;
    const inRegions = or(
      ...regions.map((r) =>
        and(
          sql`${e.tsMs} >= ${r.startMs} AND ${e.tsMs} < ${r.endMs}`,
          r.cameraId === null ? undefined : eq(e.cameraId, r.cameraId),
        ),
      ),
    ) as SQL;
    let dir = join(this.#o.exportsDir, `identity-dataset-${exportStamp(this.#o.now())}`);
    for (let i = 2; existsSync(dir) || existsSync(`${dir}.part`); i++) {
      dir = join(this.#o.exportsDir, `identity-dataset-${exportStamp(this.#o.now())}-${i}`);
    }
    const tmp = `${dir}.part`;
    await mkdir(join(tmp, "crops"), { recursive: true, mode: 0o700 });
    const out = await open(join(tmp, "embeddings.jsonl"), "w", 0o600);
    let crops = 0;
    let labelled = 0;
    try {
      let afterId = 0;
      for (;;) {
        const rows = db
          .select({
            id: e.id,
            trackId: e.trackId,
            model: e.model,
            lighting: e.lighting,
            vector: e.vector,
            cropPath: e.cropPath,
            hasLabel: sql<number>`${cropLabels.embeddingId} IS NOT NULL`,
            identity: cropLabels.identity,
            dogId: cropLabels.dogId,
            posture: cropLabels.posture,
          })
          .from(e)
          .leftJoin(cropLabels, eq(cropLabels.embeddingId, e.id))
          .where(
            and(
              gt(e.id, afterId),
              inRegions,
              model === null ? undefined : eq(e.model, model),
              // Never anything inside a held-out span, whatever the caller checked.
              sql`NOT ${heldOutAt(e.cameraId, e.tsMs)}`,
            ),
          )
          .orderBy(asc(e.id))
          .limit(BATCH)
          .all();
        if (rows.length === 0) break;
        afterId = rows.at(-1)?.id ?? afterId;
        const lines: string[] = [];
        for (const r of rows) {
          const src = cropFile(this.#o.cropsDir, r.cropPath);
          let crop: string | null = null;
          if (src !== null) {
            crop = `crops/${r.id}.jpg`;
            try {
              await copyFile(src, join(tmp, crop));
            } catch {
              crop = null;
            }
          }
          if (r.hasLabel) labelled += 1;
          lines.push(
            JSON.stringify({
              embeddingId: r.id,
              trackId: r.trackId,
              model: modelName(r.model),
              lighting: r.lighting,
              vector: Buffer.from(r.vector).toString("base64"),
              identityLabel: r.identity,
              dogId: r.dogId,
              postureLabel: r.posture,
              crop,
              heldOut: false,
            }),
          );
          crops += 1;
        }
        await out.write(`${lines.join("\n")}\n`);
      }
    } finally {
      await out.close();
    }
    await rename(tmp, dir);
    this.#o.log.info({ crops, labelled }, "identity dataset exported");
    return { path: relative(this.#o.dataDir, dir).split("\\").join("/"), crops, labelled };
  }
}

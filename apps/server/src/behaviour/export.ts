// Behaviour dataset export (phase 6, docs/phase6-design.md s3.3; row format: blackboard
// "behaviour-head" / tools/behaviour-head README). Writes <data>/exports/behaviour-<UTC stamp>/
// windows.jsonl, one labelled window per line:
//   {windowId, trackId, cameraId, day, startMs, endMs, model, poseModel, windowSteps, stepHz,
//    label, labelSource, heldOut: false, steps: [{tMs, vector (base64 f16 LE), pose, kinematics}]}
// Only labelled windows are written (a user label, else a VLM weak label when includeWeak).
// Windows inside a held-out identity span are never written, whatever their label: they are
// counted in heldOutRefused (the evaluation uses them). All windows share one embedding model
// (the newest sample's; samples of another model are left out) and one pose model (a pose of
// another pose model counts as none). The directory
// is written as <name>.part and renamed when complete; nothing leaves the machine.
import { existsSync } from "node:fs";
import { mkdir, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { behaviourSamples, type Db, tracks } from "@doggodash/db";
import type { BehaviourExportRequest, BehaviourExportResult } from "@doggodash/shared";
import { and, asc, desc, gt, sql } from "drizzle-orm";
import { exportStamp } from "../audio/export.js";
import type { Logger } from "../log.js";
import { halfBlob } from "./codec.js";
import { isSlowWindow, labelOfWindow, trackLabelSpans, weakBehaviourOfTrack } from "./labels.js";
import { heldOutSpanList, inHeldOut, trackSamplesForWindows } from "./queries.js";
import { assembleWindows, type WindowShape, windowId } from "./windows.js";

const TRACK_BATCH = 200;

export class BehaviourExportBusyError extends Error {
  constructor() {
    super("a behaviour export is already running");
    this.name = "BehaviourExportBusyError";
  }
}

export interface BehaviourExporterOptions {
  db: Db;
  exportsDir: string;
  log: Logger;
  now: () => number;
  /** The window shape (the loaded head's, else 6 steps at 2 Hz). */
  shape: () => WindowShape;
  /** VLM scores at or above this become weak labels. */
  weakLabelMinScore: () => number;
}

/** "dinov2-s:<sha12>" -> "dinov2-s" (the trainer compares base names). */
export function baseModel(model: string): string {
  return model.split(":")[0] ?? model;
}

/** Local calendar day of `ms` (YYYY-MM-DD), the trainer's split key with the track. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class BehaviourExporter {
  readonly #o: BehaviourExporterOptions;
  #busy = false;

  constructor(options: BehaviourExporterOptions) {
    this.#o = options;
  }

  async export(request: BehaviourExportRequest): Promise<BehaviourExportResult> {
    if (this.#busy) throw new BehaviourExportBusyError();
    this.#busy = true;
    try {
      return await this.#write(request);
    } finally {
      this.#busy = false;
    }
  }

  async #write(request: BehaviourExportRequest): Promise<BehaviourExportResult> {
    const { db } = this.#o;
    const fromMs = request.from ?? 0;
    const toMs = request.to ?? Number.MAX_SAFE_INTEGER;
    const shape = this.#o.shape();
    const weakMin = this.#o.weakLabelMinScore();
    const newest = db
      .select({ model: behaviourSamples.model })
      .from(behaviourSamples)
      .orderBy(desc(behaviourSamples.tsMs))
      .limit(1)
      .get();
    const model = newest?.model ?? null;
    const newestPose = db
      .select({ poseModel: behaviourSamples.poseModel })
      .from(behaviourSamples)
      .where(sql`${behaviourSamples.poseModel} IS NOT NULL`)
      .orderBy(desc(behaviourSamples.tsMs))
      .limit(1)
      .get();
    const poseModel = newestPose?.poseModel ?? null;
    const heldOutSpans = heldOutSpanList(db);

    const stamp = exportStamp(this.#o.now());
    let name = `behaviour-${stamp}`;
    for (
      let i = 2;
      existsSync(join(this.#o.exportsDir, name)) ||
      existsSync(join(this.#o.exportsDir, `${name}.part`));
      i++
    ) {
      name = `behaviour-${stamp}-${i}`;
    }
    const dir = join(this.#o.exportsDir, name);
    const tmp = `${dir}.part`;
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    const out = await open(join(tmp, "windows.jsonl"), "w", 0o600);
    const result: BehaviourExportResult = {
      name,
      windows: 0,
      userLabels: 0,
      weakLabels: 0,
      heldOutRefused: 0,
    };
    try {
      let afterId = 0;
      for (;;) {
        const trackRows =
          model === null
            ? []
            : db
                .select({ id: tracks.id, cameraId: tracks.cameraId })
                .from(tracks)
                .where(
                  and(
                    gt(tracks.id, afterId),
                    sql`EXISTS (SELECT 1 FROM behaviour_samples s WHERE s.track_id = ${tracks.id}
                      AND s.ts_ms >= ${fromMs} AND s.ts_ms < ${toMs})`,
                  ),
                )
                .orderBy(asc(tracks.id))
                .limit(TRACK_BATCH)
                .all();
        if (trackRows.length === 0) break;
        afterId = trackRows.at(-1)?.id ?? afterId;
        const lines: string[] = [];
        for (const track of trackRows) {
          // One embedding model per dataset; a pose of another pose model counts as none.
          const samples = trackSamplesForWindows(db, track.id, fromMs, toMs)
            .filter((s) => s.model === model)
            .map((s) => (s.poseModel === poseModel ? s : { ...s, pose: null }));
          if (samples.length === 0) continue;
          const first = samples[0]?.tsMs ?? fromMs;
          const last = samples.at(-1)?.tsMs ?? toMs;
          const spans = trackLabelSpans(db, track, first - 10_000, last + 10_000);
          const weak = request.includeWeak ? weakBehaviourOfTrack(db, track.id, weakMin) : null;
          if (spans.length === 0 && weak === null) continue;
          const windows = assembleWindows(samples, shape, { fromMs, toMs });
          for (const w of windows) {
            const user = labelOfWindow(spans, w);
            const label = user ?? (weak !== null && isSlowWindow(w) ? weak : null);
            if (label === null) continue;
            if (inHeldOut(heldOutSpans, track.cameraId, w.startMs, w.endMs)) {
              result.heldOutRefused++;
              continue;
            }
            lines.push(
              JSON.stringify({
                windowId: windowId(track.id, w.startMs),
                trackId: track.id,
                cameraId: track.cameraId,
                day: localDay(w.startMs),
                startMs: w.startMs,
                endMs: w.endMs,
                model: baseModel(model as string),
                // The dataset-level pose model on every row, posed or not: the trainer refuses a file
                // that mixes pose models, and a window without poses becomes zeros (design 3.1).
                poseModel: poseModel !== null ? baseModel(poseModel) : null,
                windowSteps: shape.windowSteps,
                stepHz: shape.stepHz,
                label,
                labelSource: user !== null ? "user" : "vlm",
                heldOut: false,
                steps: w.steps.map((s) => ({
                  tMs: s.tMs,
                  vector: halfBlob(s.vector).toString("base64"),
                  pose: s.pose,
                  kinematics: s.kinematics,
                })),
              }),
            );
            result.windows++;
            if (user !== null) result.userLabels++;
            else result.weakLabels++;
          }
        }
        if (lines.length > 0) await out.write(`${lines.join("\n")}\n`);
      }
    } finally {
      await out.close();
    }
    await rename(tmp, dir);
    this.#o.log.info(
      {
        windows: result.windows,
        userLabels: result.userLabels,
        weakLabels: result.weakLabels,
        heldOutRefused: result.heldOutRefused,
      },
      "behaviour dataset exported",
    );
    return result;
  }
}

// Digest builder (docs/summaries-design.md 3.3): one local day (stats timezone) from data that
// already exists. Dog numbers come from the rollup (stats/queries.ts overview: dog cards, household,
// quality, baseline flags); per-camera recording facts, behaviours and notable captions come from
// the window summary of each camera over the day, with a setImmediate between cameras.
//
// Rules: barks follow the stats counting rule (rollup and window) and are never filtered;
// overview already hides named cards on a day whose rollup may carry held-out identities and gives
// key -2 to hidden tracks; behaviours are only attached to the dog cards overview shows, by the
// track's dog key (held-out segments are excluded by listBehaviourSegments); captions are the window summary's visible
// (not held-out) ones. The prose is not built here (prose.ts).
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { cameras, captions, type DbHandle, dogs } from "@doggodash/db";
import {
  BEHAVIOURS,
  type CaptionHit,
  type Digest,
  type Settings,
  VLM_BEHAVIOURS,
  type VlmBehaviour,
  type WindowSummary,
} from "@doggodash/shared";
import { inArray } from "drizzle-orm";
import { listBehaviourSegments } from "../behaviour/queries.js";
import { overview, qualityOf, type ReadContext } from "../stats/queries.js";
import { addDays, type DayKey, dayBounds, localDayOf } from "../stats/time.js";
import {
  type BehaviourTotals,
  behaviourTotalsByKey,
  notableCaptions,
  topBehaviourOf,
  windowSummary,
} from "../summaries/window.js";
import { type DigestFacts, type DigestNames, type DigestText, digestText } from "./text.js";

export interface DigestContext {
  settings: Settings;
  nowMs: number;
  /** IANA zone of the local stats days. */
  timezone: string;
}

/** A built digest (prose still null), its wording and the names it used. */
export interface BuiltDigest {
  digest: Digest;
  text: DigestText;
  names: DigestNames;
  /** The clock when it was built (stored prose made from it carries this time). */
  nowMs: number;
}

/** The cameras of a digest: every camera not archived, plus any with a rollup row that day. */
function digestCameras(handle: DbHandle, extra: readonly string[]): Map<string, string> {
  const rows = handle.db
    .select({ id: cameras.id, name: cameras.name, archivedMs: cameras.archivedMs })
    .from(cameras)
    .all();
  const wanted = new Set(extra);
  const out = new Map<string, string>();
  for (const r of rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (r.archivedMs === null || wanted.has(r.id)) out.set(r.id, r.name);
  }
  return out;
}

function dogNames(handle: DbHandle, keys: readonly number[]): Map<number, string> {
  const ids = keys.filter((k) => k > 0);
  if (ids.length === 0) return new Map();
  return new Map(
    handle.db
      .select({ id: dogs.id, name: dogs.name })
      .from(dogs)
      .where(inArray(dogs.id, ids))
      .all()
      .map((r) => [r.id, r.name]),
  );
}

/** Every dog name (archived ones too): the prose blindness check looks for all of them. */
export function allDogNames(handle: DbHandle): Map<number, string> {
  return new Map(
    handle.db
      .select({ id: dogs.id, name: dogs.name })
      .from(dogs)
      .all()
      .map((r) => [r.id, r.name]),
  );
}

function parseBestScore(json: string): number {
  try {
    const value: unknown = JSON.parse(json);
    if (value === null || typeof value !== "object") return 0;
    const scores: Partial<Record<VlmBehaviour, number>> = {};
    for (const b of VLM_BEHAVIOURS) {
      const v = (value as Record<string, unknown>)[b];
      if (typeof v === "number" && Number.isFinite(v)) scores[b] = v;
    }
    return topBehaviourOf(scores).score;
  } catch {
    return 0;
  }
}

/**
 * The household's notable captions (design 3.4) from the cameras' notable ones: every caption
 * the household would pick is among its camera's top NOTABLE_PER_CAMERA, so re-scoring their union
 * gives the same answer as one pass over the whole day.
 */
function householdCaptions(
  handle: DbHandle,
  perCamera: readonly CaptionHit[],
  from: number,
  to: number,
): CaptionHit[] {
  if (perCamera.length === 0) return [];
  const rows = handle.db
    .select({ id: captions.id, behaviours: captions.behaviours })
    .from(captions)
    .where(
      inArray(
        captions.id,
        perCamera.map((h) => h.id),
      ),
    )
    .all();
  const best = new Map(rows.map((r) => [r.id, parseBestScore(r.behaviours)]));
  const segments = listBehaviourSegments(handle.db, { from, to });
  return notableCaptions(
    perCamera.map((hit) => ({ hit, bestScore: best.get(hit.id) ?? 0 })),
    segments,
  );
}

/** Behaviour totals of every camera merged by the track's dog key (window behaviourTotalsByKey). */
function mergeBehaviours(
  perCamera: readonly Map<number, BehaviourTotals>[],
): Map<number, BehaviourTotals> {
  const out = new Map<number, BehaviourTotals>();
  for (const byKey of perCamera) {
    for (const [dogKey, totals] of byKey) {
      let byKind = out.get(dogKey);
      if (byKind === undefined) {
        byKind = new Map();
        out.set(dogKey, byKind);
      }
      for (const [kind, t] of totals) {
        const sum = byKind.get(kind) ?? { count: 0, totalMs: 0 };
        sum.count += t.count;
        sum.totalMs += t.totalMs;
        byKind.set(kind, sum);
      }
    }
  }
  return out;
}

function behaviourList(totals: BehaviourTotals | undefined) {
  if (totals === undefined) return [];
  return BEHAVIOURS.flatMap((kind) => {
    const t = totals.get(kind);
    return t === undefined ? [] : [{ kind, count: t.count, totalMs: t.totalMs }];
  });
}

/** buildDigest(db, ctx, day): the digest of one local day, prose null. */
export async function buildDigest(
  handle: DbHandle,
  ctx: DigestContext,
  day: DayKey,
): Promise<BuiltDigest> {
  const tz = ctx.timezone;
  const rc: ReadContext = {
    timezone: tz,
    nowMs: ctx.nowMs,
    anomaly: ctx.settings.stats.anomaly,
    night: ctx.settings.stats.night,
  };
  const ov = overview(handle.db, day, rc);
  const bounds = dayBounds(day, tz);
  const cameraNames = digestCameras(
    handle,
    ov.cameras.map((c) => c.cameraId),
  );

  const windows: WindowSummary[] = [];
  const behaviourTotals: Map<number, BehaviourTotals>[] = [];
  for (const cameraId of cameraNames.keys()) {
    if (windows.length > 0) await yieldToLoop();
    const q = { cameraId, from: bounds.startMs, to: bounds.endMs };
    windows.push(await windowSummary(handle, { settings: ctx.settings, nowMs: ctx.nowMs }, q));
    behaviourTotals.push(behaviourTotalsByKey(handle, q));
  }
  await yieldToLoop();

  // By the track's dog key, never the segment's stored dog: a track that started in a held-out
  // span is -2 and its behaviours go on no card (the hidden card shows no numbers).
  const behaviours = mergeBehaviours(behaviourTotals);
  const dogRows = ov.dogs.map((d) => ({
    ...d,
    behaviours: d.dogKey > 0 || d.dogKey === -1 ? behaviourList(behaviours.get(d.dogKey)) : [],
  }));
  const cameraRows = windows.map((w) => {
    const cameraId = w.cameraId ?? "";
    return {
      cameraId,
      recording: w.recording,
      dogMs: w.dogs.reduce((sum, d) => sum + d.visibleMs, 0),
      quality:
        ov.cameras.find((c) => c.cameraId === cameraId)?.quality ??
        qualityOf(undefined, "analysed", tz),
    };
  });
  const notable = householdCaptions(
    handle,
    windows.flatMap((w) => w.captions),
    bounds.startMs,
    bounds.endMs,
  );

  const names: DigestNames = {
    dogs: dogNames(
      handle,
      dogRows.map((d) => d.dogKey),
    ),
    cameras: cameraNames,
  };
  const today = localDayOf(ctx.nowMs, tz);
  const facts: DigestFacts = {
    day,
    partial: day >= today,
    yesterday: day === addDays(today, -1),
    household: ov.household,
    dogs: dogRows,
    cameras: cameraRows,
    captions: notable,
    quality: ov.quality,
  };
  const text = digestText(facts, names, tz);

  const digest: Digest = {
    day,
    timezone: tz,
    partial: facts.partial,
    builtMs: ov.builtMs,
    headline: text.headline,
    lines: text.lines,
    household: {
      barkEpisodes: ov.household.barkEpisodes,
      barkMs: ov.household.barkMs,
      longestBout: ov.household.longestBout,
      togetherMs: ov.household.togetherMs,
      personMs: ov.household.personMs,
      otherAnimalMs: ov.household.otherAnimalMs,
    },
    dogs: dogRows.map((d, i) => ({
      dogKey: d.dogKey,
      line: text.dogLines[i] ?? "",
      day: d.day,
      flags: d.flags,
      behaviours: d.behaviours,
    })),
    cameras: cameraRows.map((c, i) => ({
      cameraId: c.cameraId,
      line: text.cameraLines[i] ?? "",
      recording: c.recording,
      quality: c.quality,
    })),
    captions: notable,
    quality: ov.quality,
    prose: null,
  };
  return { digest, text, names, nowMs: ctx.nowMs };
}

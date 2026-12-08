// Behaviour review queue (phase 6, docs/phase6-design.md s3.5): candidate windows of the current
// head the user has not labelled yet (no user label covers the window's middle), mixed:
//   vlm        windows of a track whose caption claims a behaviour (>= weakLabelMinScore),
//   uncertain  windows whose best behaviour score is in [0.4, 0.7),
//   random     about 10 % of the other windows (so negatives are not only the model's mistakes).
// vlm and uncertain windows are taken every 3 s (non-overlapping cards). Without a head (the
// first labels, before anything can be trained) the candidates are the 3 s slices of the slow-dog
// behaviour samples instead, all of them (reason "random" unless a caption claims a behaviour),
// with no scores. Inside a held-out
// identity span the queue is blind: its windows are chosen without looking at any guess (every
// 3 s, reason "random") and come without scores, caption or dog, like the blind bark review.
import type { DbHandle } from "@doggodash/db";
import type { BehaviourReviewList, behaviourReviewQuerySchema } from "@doggodash/shared";
import type { z } from "zod";

type BehaviourReviewQuery = z.output<typeof behaviourReviewQuerySchema>;

import { trackCaption } from "./labels.js";
import { parseScores } from "./segments.js";
import { DEFAULT_WINDOW_SHAPE } from "./windows.js";

export const UNCERTAIN_LOW = 0.4;
/** One card: the window length of the default head shape (6 steps at 2 Hz = 3 s). */
const WINDOW_MS = Math.round(
  (DEFAULT_WINDOW_SHAPE.windowSteps / DEFAULT_WINDOW_SHAPE.stepHz) * 1000,
);
export const UNCERTAIN_HIGH = 0.7;

const maxPositive = (col: string) =>
  `max(coalesce(json_extract(${col}, '$.eating'), 0), coalesce(json_extract(${col}, '$.digging'), 0), coalesce(json_extract(${col}, '$.toileting'), 0))`;

/** The head's scored windows. */
const HEAD_WINDOWS = `SELECT track_id, start_ms, end_ms, scores FROM behaviour_windows
  WHERE head_sha = @headSha`;
/** No head yet: 3 s slices of the behaviour samples with at least two samples (some movement). */
const SAMPLE_WINDOWS = `SELECT track_id, (ts_ms / ${WINDOW_MS}) * ${WINDOW_MS} AS start_ms,
    (ts_ms / ${WINDOW_MS}) * ${WINDOW_MS} + ${WINDOW_MS} AS end_ms, '{}' AS scores
  FROM behaviour_samples GROUP BY track_id, ts_ms / ${WINDOW_MS} HAVING count(*) >= 2`;

const candidates = (noHead: boolean) => `
WITH c AS (
  SELECT w.track_id AS trackId, t.camera_id AS cameraId, w.start_ms AS startMs, w.end_ms AS endMs,
    w.scores AS scores, ti.effective_status AS status, ti.effective_dog_id AS dogId,
    EXISTS (SELECT 1 FROM identity_spans hs WHERE hs.held_out = 1
      AND (hs.camera_id IS NULL OR hs.camera_id = t.camera_id)
      AND hs.start_ms < w.end_ms AND hs.end_ms > w.start_ms) AS blind,
    EXISTS (SELECT 1 FROM captions cp WHERE cp.subject_kind = 'track' AND cp.subject_id = w.track_id
      AND ${maxPositive("cp.behaviours")} >= @weakMin) AS claimed,
    ${maxPositive("w.scores")} AS best
  FROM (${noHead ? SAMPLE_WINDOWS : HEAD_WINDOWS}) w
  JOIN tracks t ON t.id = w.track_id
  LEFT JOIN track_identities ti ON ti.track_id = w.track_id
  WHERE (@cameraId IS NULL OR t.camera_id = @cameraId)
    AND NOT EXISTS (SELECT 1 FROM behaviour_labels l
      WHERE l.camera_id = t.camera_id AND (l.track_id IS NULL OR l.track_id = w.track_id)
        AND l.start_ms <= (w.start_ms + w.end_ms) / 2.0 AND l.end_ms > (w.start_ms + w.end_ms) / 2.0)
), r AS (
  SELECT *, CASE
    WHEN blind THEN CASE WHEN (startMs / 1000) % 3 = 0 THEN 'random' END
    WHEN claimed AND (startMs / 1000) % 3 = 0 THEN 'vlm'
    WHEN NOT claimed AND best >= ${UNCERTAIN_LOW} AND best < ${UNCERTAIN_HIGH}
      AND (startMs / 1000) % 3 = 0 THEN 'uncertain'
    WHEN NOT claimed AND ${noHead ? "1" : "((startMs / 1000) + trackId) % 10 = 0"} THEN 'random'
  END AS reason
  FROM c
)`;

interface CandidateRow {
  trackId: number;
  cameraId: string;
  startMs: number;
  endMs: number;
  scores: string;
  status: string | null;
  dogId: number | null;
  blind: number;
  reason: "vlm" | "uncertain" | "random";
}

const unit = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/** The dog's box at `mid` (nearest behaviour sample, else the track's best box). */
function boxAt(handle: DbHandle, trackId: number, mid: number) {
  const row = handle.sqlite
    .prepare(
      `SELECT x, y, w, h FROM behaviour_samples WHERE track_id = ?
       ORDER BY abs(ts_ms - ?) LIMIT 1`,
    )
    .get(trackId, mid) as { x: number; y: number; w: number; h: number } | undefined;
  if (row) return { x: unit(row.x), y: unit(row.y), w: unit(row.w), h: unit(row.h) };
  const best = handle.sqlite
    .prepare("SELECT best_x AS x, best_y AS y, best_w AS w, best_h AS h FROM tracks WHERE id = ?")
    .get(trackId) as { x: number; y: number; w: number; h: number } | undefined;
  return best
    ? { x: unit(best.x), y: unit(best.y), w: unit(best.w), h: unit(best.h) }
    : { x: 0, y: 0, w: 1, h: 1 };
}

export function reviewQueue(
  handle: DbHandle,
  q: BehaviourReviewQuery,
  headSha: string | null,
  weakLabelMinScore: number,
): BehaviourReviewList {
  const noHead = headSha === null;
  const CANDIDATES = candidates(noHead);
  const params = {
    ...(noHead ? {} : { headSha }),
    cameraId: q.cameraId ?? null,
    weakMin: weakLabelMinScore,
  };
  const total = (
    handle.sqlite
      .prepare(`${CANDIDATES} SELECT count(*) AS n FROM r WHERE reason IS NOT NULL`)
      .get(params) as { n: number }
  ).n;
  const rows = handle.sqlite
    .prepare(
      `${CANDIDATES} SELECT trackId, cameraId, startMs, endMs, scores, status, dogId, blind, reason
       FROM r WHERE reason IS NOT NULL
       ORDER BY CASE reason WHEN 'vlm' THEN 0 WHEN 'uncertain' THEN 1 ELSE 2 END, startMs DESC, trackId
       LIMIT @limit`,
    )
    .all({ ...params, limit: q.limit }) as CandidateRow[];
  const items = rows.map((r) => {
    const blind = r.blind === 1;
    const s = parseScores(r.scores);
    return {
      trackId: r.trackId,
      cameraId: r.cameraId,
      startMs: r.startMs,
      endMs: r.endMs,
      box: boxAt(handle, r.trackId, (r.startMs + r.endMs) / 2),
      reason: r.reason,
      blind,
      scores:
        blind || noHead
          ? null
          : {
              eating: unit(s["eating"] ?? 0),
              digging: unit(s["digging"] ?? 0),
              toileting: unit(s["toileting"] ?? 0),
              other: unit(s["other"] ?? 0),
            },
      caption: blind ? null : trackCaption(handle.db, r.trackId),
      dogId: blind || r.status !== "dog" ? null : r.dogId,
    };
  });
  return { items, remaining: Math.max(0, total - items.length) };
}

// Behaviour prune (phase 6, docs/phase6-design.md s2.5/s3.3): behaviour samples older than
// sampleRetentionDays are deleted, except those inside (or within LABEL_MARGIN_MS of) a behaviour label span (training data:
// same camera, the label's track or a whole-frame label). Windows, segments and labels are not
// pruned here: windows and segments go with their track (FK cascade) and labels are the user's
// truth, kept forever. Batched so the write lock is never held long.
import type { DbHandle } from "@doggodash/db";
import type { BehaviourSettings } from "@doggodash/shared";
import type { Logger } from "../log.js";

export const BEHAVIOUR_PRUNE_INTERVAL_MS = 60 * 60_000;
export const BEHAVIOUR_PRUNE_DELAY_MS = 7 * 60_000;
const BATCH = 2000;
/** Samples this close to a label are kept too, so the windows at its edges stay whole. */
export const LABEL_MARGIN_MS = 4000;
const DAY_MS = 86_400_000;

export interface BehaviourPruneOptions {
  db: DbHandle;
  nowMs: number;
  settings: Pick<BehaviourSettings, "sampleRetentionDays">;
  log: Logger;
}

/** Deletes old unlabelled behaviour samples; returns how many. */
export function pruneBehaviour(o: BehaviourPruneOptions): number {
  const cutoff = o.nowMs - o.settings.sampleRetentionDays * DAY_MS;
  const stmt = o.db.sqlite.prepare(
    `DELETE FROM behaviour_samples WHERE id IN (
       SELECT s.id FROM behaviour_samples s
       WHERE s.ts_ms < ?
         AND NOT EXISTS (
           SELECT 1 FROM behaviour_labels l
           WHERE l.camera_id = s.camera_id
             AND (l.track_id IS NULL OR l.track_id = s.track_id)
             AND s.ts_ms >= l.start_ms - ${LABEL_MARGIN_MS}
             AND s.ts_ms < l.end_ms + ${LABEL_MARGIN_MS})
       LIMIT ${BATCH})`,
  );
  let total = 0;
  for (;;) {
    const { changes } = stmt.run(cutoff);
    total += changes;
    if (changes < BATCH) break;
  }
  if (total > 0) o.log.info({ samples: total }, "pruned behaviour samples");
  return total;
}

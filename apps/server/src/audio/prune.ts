// Audio prune (design-5), run in the hourly analytics prune pass: bark episodes that ended (or,
// while open, started) longer than trackRetentionDays ago, and audio coverage rows like the
// analytics ones. Labels and labelled spans are the user's ground truth and are never pruned
// automatically: a label of a pruned episode keeps its own times (episode_id becomes NULL).
// Statistics (phase 5): `holdBackMs` keeps the rows of a day still waiting for its rollup rebuild;
// both deletes are batched, and the cutoff is recorded first as the pruned-through watermark
// (retention/stats-guard.ts) the statistics horizons respect.
import type { DbHandle } from "@doggodash/db";
import type { AnalyticsSettings } from "@doggodash/shared";
import type { Logger } from "../log.js";
import { batched } from "../retention/pass.js";
import { advancePrunedThrough, holdBackCutoff } from "../retention/stats-guard.js";
import { DAY_MS } from "../retention/usage.js";

/** Rows per DELETE; the event loop gets a turn between batches. */
export const AUDIO_PRUNE_BATCH = 2000;

export interface AudioPruneInput {
  db: DbHandle;
  nowMs: number;
  settings: Pick<AnalyticsSettings, "trackRetentionDays">;
  log: Logger;
  batchSize?: number;
  /** Start of the oldest local day waiting for a statistics rebuild; the cutoff never passes it. */
  holdBackMs?: number | null;
}

export interface AudioPruneResult {
  episodes: number;
  coverage: number;
}

/** One audio prune run. Throws only for database errors. */
export async function pruneAudio(input: AudioPruneInput): Promise<AudioPruneResult> {
  const { db, sqlite } = input.db;
  const batch = input.batchSize ?? AUDIO_PRUNE_BATCH;
  const cutoff = holdBackCutoff(
    input.nowMs - input.settings.trackRetentionDays * DAY_MS,
    input.holdBackMs ?? null,
  );

  // Statistics (review F1): the watermark moves before the rows go.
  advancePrunedThrough(db, { barks: cutoff, listening: cutoff }, input.nowMs);

  // Labels (episode_id) and other episodes (continuation_of_id, duplicate_of_id) are SET NULL.
  const deleteEpisodes = sqlite.prepare(
    `DELETE FROM bark_episodes WHERE id IN (
       SELECT id FROM bark_episodes WHERE coalesce(end_ms, start_ms) < ? LIMIT ?)`,
  );
  const episodes = await batched(batch, () => deleteEpisodes.run(cutoff, batch).changes);
  const deleteCoverage = sqlite.prepare(
    "DELETE FROM audio_coverage WHERE id IN (SELECT id FROM audio_coverage WHERE end_ms < ? LIMIT ?)",
  );
  const coverage = await batched(batch, () => deleteCoverage.run(cutoff, batch).changes);

  const result: AudioPruneResult = { episodes, coverage };
  if (episodes + coverage > 0) input.log.info(result, "audio prune");
  return result;
}

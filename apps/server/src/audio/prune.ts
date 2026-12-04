// Audio prune (design-5), run in the hourly analytics prune pass: bark episodes that ended (or,
// while open, started) longer than trackRetentionDays ago, and audio coverage rows like the
// analytics ones. Labels and labelled spans are the user's ground truth and are never pruned
// automatically: a label of a pruned episode keeps its own times (episode_id becomes NULL).
import type { DbHandle } from "@doggodash/db";
import type { AnalyticsSettings } from "@doggodash/shared";
import type { Logger } from "../log.js";
import { DAY_MS } from "../retention/usage.js";

/** Rows per DELETE; the event loop gets a turn between batches. */
export const AUDIO_PRUNE_BATCH = 2000;

export interface AudioPruneInput {
  db: DbHandle;
  nowMs: number;
  settings: Pick<AnalyticsSettings, "trackRetentionDays">;
  log: Logger;
  batchSize?: number;
}

export interface AudioPruneResult {
  episodes: number;
  coverage: number;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One audio prune run. Throws only for database errors. */
export async function pruneAudio(input: AudioPruneInput): Promise<AudioPruneResult> {
  const { sqlite } = input.db;
  const batch = input.batchSize ?? AUDIO_PRUNE_BATCH;
  const cutoff = input.nowMs - input.settings.trackRetentionDays * DAY_MS;

  // Labels (episode_id) and other episodes (continuation_of_id, duplicate_of_id) are SET NULL.
  const deleteEpisodes = sqlite.prepare(
    `DELETE FROM bark_episodes WHERE id IN (
       SELECT id FROM bark_episodes WHERE coalesce(end_ms, start_ms) < ? LIMIT ?)`,
  );
  let episodes = 0;
  for (;;) {
    const n = deleteEpisodes.run(cutoff, batch).changes;
    episodes += n;
    if (n < batch) break;
    await tick();
  }
  const coverage = sqlite
    .prepare("DELETE FROM audio_coverage WHERE end_ms < ?")
    .run(cutoff).changes;

  const result: AudioPruneResult = { episodes, coverage };
  if (episodes + coverage > 0) input.log.info(result, "audio prune");
  return result;
}

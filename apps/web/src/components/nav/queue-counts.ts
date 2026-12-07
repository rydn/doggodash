// Work-queue sizes for the Dogs and Barks tab badges (and the Dogs hub / Home calls to action):
// the first queue page only, so a full page reads "20+". Keys sit under analytics.tracks() and
// audio.episodes(), so the SSE track.* / bark.* events refresh them.
import { apiRoutes } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { QUEUE_BADGE_LIMIT } from "./nav-items.js";

export interface QueueCount {
  /** Items of the first page that are actually waiting (closed, not duplicates). */
  count: number;
  /** More pages exist. */
  hasMore: boolean;
}

/** Dog tracks without an identity (the /dogs/tag "unknown" queue); open tracks excluded. */
export const dogQueueCountQuery = () => {
  const query = { class: "dog", identity: "unknown", limit: QUEUE_BADGE_LIMIT } as const;
  return queryOptions({
    queryKey: queryKeys.analytics.trackList({ ...query, view: "count" }),
    queryFn: async ({ signal }): Promise<QueueCount> => {
      const page = await apiRequest(apiRoutes.analytics.tracks, { query, signal });
      return {
        count: page.tracks.filter((t) => t.endMs !== null).length,
        hasMore: page.nextCursor !== null,
      };
    },
  });
};

/** Unreviewed bark episodes (the /barks/review queue); open episodes and duplicates excluded. */
export const barkQueueCountQuery = () => {
  const query = { review: "unreviewed", limit: QUEUE_BADGE_LIMIT } as const;
  return queryOptions({
    queryKey: queryKeys.audio.episodeList({ ...query, view: "count" }),
    queryFn: async ({ signal }): Promise<QueueCount> => {
      const page = await apiRequest(apiRoutes.audio.episodes, { query, signal });
      return {
        count: page.items.filter((e) => e.endMs !== null && e.duplicateOfId === null).length,
        hasMore: page.nextCursor !== null,
      };
    },
  });
};

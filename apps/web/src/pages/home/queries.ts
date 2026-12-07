// Home page queries. The feed's keys sit under analytics.tracks(), audio.episodes() and
// system.notifications(), so the SSE track.* / bark.* / notification.created events already
// refetch them (api/events.ts); `refetchInterval` is the 60 s fallback while SSE is down.
import { apiRoutes } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";

/** Rows per feed source (kept small: every track.* event refetches the list). */
export const FEED_LIMIT = 30;
/** Alerts shown in the feed (the health page's notification list is shared and sliced). */
export const FEED_ALERTS = 10;

export type RefetchInterval = number | false;

export const feedTracksQuery = (fromMs: number, refetchInterval: RefetchInterval) => {
  const query = { from: fromMs, limit: FEED_LIMIT } as const;
  return queryOptions({
    // view: "feed" keeps the key apart from the events page's infinite lists.
    queryKey: queryKeys.analytics.trackList({ ...query, view: "feed" }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.analytics.tracks, { query, signal }),
    refetchInterval,
  });
};

export const feedEpisodesQuery = (fromMs: number, refetchInterval: RefetchInterval) => {
  const query = { from: fromMs, limit: FEED_LIMIT } as const;
  return queryOptions({
    queryKey: queryKeys.audio.episodeList({ ...query, view: "feed" }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.audio.episodes, { query, signal }),
    refetchInterval,
  });
};

// Event (track) queries. Lists and details live under queryKeys.analytics.tracks(), so the SSE
// track.* events (src/api/events.ts) refresh them; zones share the zone editor's key.
import { apiRoutes } from "@doggodash/shared/api";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import type { TrackFilterQuery } from "./filters.js";

/** Tracks per page of the event list. */
export const EVENTS_PAGE_SIZE = 48;

export const tracksQuery = (filters: TrackFilterQuery) =>
  infiniteQueryOptions({
    queryKey: queryKeys.analytics.trackList(filters),
    queryFn: ({ pageParam, signal }) =>
      apiRequest(apiRoutes.analytics.tracks, {
        query: { ...filters, cursor: pageParam, limit: EVENTS_PAGE_SIZE },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

export const trackQuery = (trackId: number) =>
  queryOptions({
    queryKey: queryKeys.analytics.track(trackId),
    queryFn: ({ signal }) => apiRequest(apiRoutes.analytics.track, { params: { trackId }, signal }),
  });

export const zonesQuery = (cameraId: string) =>
  queryOptions({
    queryKey: queryKeys.analytics.zones(cameraId),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.analytics.zones, { params: { cameraId }, signal }),
  });

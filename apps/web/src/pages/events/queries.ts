// Event (track) queries. Lists and details live under queryKeys.analytics.tracks(), so the SSE
// track.* events (src/api/events.ts) refresh them; zones share the zone editor's key. Caption
// searches live under queryKeys.captions.searches(), which caption.updated refreshes.
import { apiRoutes } from "@doggodash/shared/api";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import type { CaptionFilterQuery, TrackFilterQuery } from "./filters.js";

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

/** Captions per page of the Captions tab. */
export const CAPTIONS_PAGE_SIZE = 30;

export const captionSearchQuery = (filters: CaptionFilterQuery) =>
  infiniteQueryOptions({
    queryKey: queryKeys.captions.search(filters),
    queryFn: ({ pageParam, signal }) =>
      apiRequest(apiRoutes.captions.search, {
        query: { ...filters, cursor: pageParam, limit: CAPTIONS_PAGE_SIZE },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

/** One unfiltered row: whether any visible caption exists (tells "none yet" from "no match"). */
export const anyCaptionQuery = () =>
  queryOptions({
    queryKey: queryKeys.captions.searchAny(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.captions.search, { query: { limit: 1 }, signal }),
    select: (page) => page.items.length > 0,
  });

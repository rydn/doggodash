// Statistics queries. Keys live under ["stats"] (api/keys.ts) so the SSE stats.updated event
// refreshes every chart. Each key holds only the request's filters.
import {
  apiRoutes,
  type StatsBarkCalendarQuery,
  type StatsHeatQuery,
  type StatsZonesQuery,
} from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";

/** Rollups change at most once a minute (the minute pass); nightly for past days. */
const STATS_STALE_MS = 60_000;

/** The overview of one local day (undefined = today in the stats timezone). */
export const statsOverviewQuery = (day: string | undefined) =>
  queryOptions({
    queryKey: queryKeys.stats.overview(day),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.stats.overview, { query: day === undefined ? {} : { day }, signal }),
    staleTime: STATS_STALE_MS,
  });

export interface StatsDaysRequest {
  from: string;
  to: string;
  dogKey: number;
  camera?: string | undefined;
}

/** Day rows of one dog key and camera key (days without a row are left out). */
export const statsDaysQuery = (q: StatsDaysRequest) => {
  const query = { from: q.from, to: q.to, dogKey: q.dogKey, camera: q.camera ?? "*" };
  return queryOptions({
    queryKey: queryKeys.stats.days(query),
    queryFn: ({ signal }) => apiRequest(apiRoutes.stats.days, { query, signal }),
    staleTime: STATS_STALE_MS,
  });
};

export interface StatsSeriesRequest {
  /** ms, [from, to) */
  from: number;
  to: number;
  dogKey?: number | undefined;
  camera?: string | undefined;
}

/** The minute series (step chosen by the server from the span). */
export const statsSeriesQuery = (q: StatsSeriesRequest) => {
  const query = {
    from: q.from,
    to: q.to,
    camera: q.camera ?? "*",
    ...(q.dogKey !== undefined && { dogKey: q.dogKey }),
  };
  return queryOptions({
    queryKey: queryKeys.stats.series(query),
    queryFn: ({ signal }) => apiRequest(apiRoutes.stats.series, { query, signal }),
    staleTime: STATS_STALE_MS,
  });
};

/** The bark calendar of a range (Barks tab). */
export const statsBarkCalendarQuery = (q: StatsBarkCalendarQuery) =>
  queryOptions({
    queryKey: queryKeys.stats.calendar({ ...q }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.stats.barkCalendar, { query: { ...q }, signal }),
    staleTime: STATS_STALE_MS,
  });

/** The heat grid of one camera and preset (Places tab). */
export const statsHeatQuery = (q: StatsHeatQuery) =>
  queryOptions({
    queryKey: queryKeys.stats.heat({ ...q }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.stats.heat, { query: { ...q }, signal }),
    staleTime: STATS_STALE_MS,
  });

/** Zone time, visits and transitions (Places tab). */
export const statsZonesQuery = (q: StatsZonesQuery) =>
  queryOptions({
    queryKey: queryKeys.stats.zones({ ...q }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.stats.zones, { query: { ...q }, signal }),
    staleTime: STATS_STALE_MS,
  });

/** The stats jobs' state (Health page). */
export const statsStatusQuery = () =>
  queryOptions({
    queryKey: queryKeys.stats.status(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.stats.status, { signal }),
    refetchInterval: 60_000,
  });

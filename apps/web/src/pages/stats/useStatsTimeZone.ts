import { useQuery } from "@tanstack/react-query";
import { statsStatusQuery } from "./queries.js";
import { browserTimeZone, usableTimeZone } from "./stats-time.js";

/**
 * The resolved stats zone (stats.timezone, or the server host's zone when unset) from
 * /api/stats/status: undefined while it loads, the browser's zone when it fails or names a zone
 * this browser does not know.
 */
export function useStatsTimeZone(): string | undefined {
  // The Health page polls status; here the zone only changes with a settings change.
  const status = useQuery({ ...statsStatusQuery(), refetchInterval: false, staleTime: 300_000 });
  if (status.data) return usableTimeZone(status.data.timezone);
  if (status.isError) return browserTimeZone();
  return undefined;
}

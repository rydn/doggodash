// Digest queries. Keys extend ["stats", "digest"] (api/keys.ts): stats.updated (every rollup,
// about every 10 min for today) and caption.updated both invalidate them. Eager-safe: no chart
// code, the Home digest cards use it.
import { apiRoutes } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";

/** The digest of one local day (undefined: today in the stats timezone). */
export const digestQuery = (day: string | undefined) =>
  queryOptions({
    queryKey: [...queryKeys.stats.digest(), day ?? "today"] as const,
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.summaries.digest, { query: day === undefined ? {} : { day }, signal }),
    staleTime: 60_000,
  });

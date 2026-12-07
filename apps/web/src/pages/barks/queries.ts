// Queries and writes of the bark review queue and the barks hub. Episode keys sit under
// queryKeys.audio.episodes() so the SSE bark.* events refresh them; label writes go through the
// labelling page's audioApi and invalidateAfterLabelling.
import { type AudioLabel, type AudioLabelCreate, apiRoutes } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { audioApi } from "../audio-label/queries.js";
import type { UndoRequest } from "./bark-queue.js";

export { labelSpansQuery, waveformQuery } from "../audio-label/queries.js";
export { episodeQuery } from "../events/barks/queries.js";

/** Episodes per queue page (the Barks badge reads the same first page). */
export const BARK_QUEUE_LIMIT = 20;

/** One page of the review queue: unreviewed episodes, newest first. */
export const barkQueuePageQuery = (cursor: string | null) => {
  const query = {
    review: "unreviewed",
    limit: BARK_QUEUE_LIMIT,
    cursor: cursor ?? undefined,
  } as const;
  return queryOptions({
    queryKey: queryKeys.audio.episodeList({ ...query, view: "queue" }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.audio.episodes, { query, signal }),
  });
};

/** Episodes of the hub's recent list. */
export const RECENT_BARKS_LIMIT = 8;

export const recentBarksQuery = () => {
  const query = { limit: RECENT_BARKS_LIMIT * 2 } as const;
  return queryOptions({
    queryKey: queryKeys.audio.episodeList({ ...query, view: "hub" }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.audio.episodes, { query, signal }),
  });
};

/** POST the label (it upserts the episode's one label and sets the review). */
export function saveBarkLabel(body: AudioLabelCreate): Promise<AudioLabel> {
  return audioApi.createLabel(body);
}

export function revertBarkLabel(request: UndoRequest): Promise<unknown> {
  return request.kind === "patch"
    ? audioApi.patchLabel(request.labelId, { label: request.label })
    : audioApi.deleteLabel(request.labelId);
}

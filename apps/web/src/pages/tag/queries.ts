// Queries and writes of the dog tagging queue (/dogs/tag): the track pages of a mode, the blind
// identity detail of one track and the track correction (PUT, or DELETE to undo to none).
import { apiRoutes, type TrackCorrectionRequest } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { ApiError, apiRequest, errorMessage } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import type { TagMode } from "./tag-search.js";

export {
  cropImageUrl,
  invalidateIdentity,
  trackIdentityQuery,
} from "../identity-review/queries.js";

/** Tracks per page (the badge reads the same first page). */
export const TAG_PAGE_LIMIT = 20;

/** One page of a mode's queue source: unknown dog tracks, or the matcher's dog guesses. */
export const tagPageQuery = (mode: TagMode, cursor: string | null) => {
  const query = {
    class: "dog",
    identity: mode === "guesses" ? "dog" : "unknown",
    limit: TAG_PAGE_LIMIT,
    cursor: cursor ?? undefined,
  } as const;
  return queryOptions({
    queryKey: queryKeys.analytics.trackList({ ...query, view: "tag" }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.analytics.tracks, { query, signal }),
  });
};

/** PUT a correction, or DELETE it when `correction` is null (undo to the automatic identity). */
export function writeCorrection(trackId: number, correction: TrackCorrectionRequest | null) {
  return correction === null
    ? apiRequest(apiRoutes.identity.deleteCorrection, { params: { trackId } })
    : apiRequest(apiRoutes.identity.putCorrection, { params: { trackId }, body: correction });
}

/** A short message for a failed correction write. */
export function correctionErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "archived_dog") return "That dog is archived.";
    if (error.code === "unknown_dog") return "That dog no longer exists; reload the page.";
    if (error.code === "not_found") return "The track no longer exists.";
  }
  return `Could not save the tag: ${errorMessage(error)}`;
}

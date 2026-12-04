// Bark episode queries and the review mutation. Lists and details live under
// queryKeys.audio.episodes(), so the SSE bark.* events (src/api/events.ts) refresh them; a review
// invalidates everything under queryKeys.audio.all() (lists, bark lane, labels, spans).
import {
  AUDIO_LABEL_MAX_MS,
  type AudioLabel,
  type AudioLabelKind,
  apiRoutes,
  type BarkEpisodeDetail,
} from "@doggodash/shared/api";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../../api/client.js";
import { queryKeys } from "../../../api/keys.js";
import type { EpisodeFilterQuery } from "../filters.js";

/** Episodes per page of the bark list. */
export const BARKS_PAGE_SIZE = 50;

export const episodesQuery = (filters: EpisodeFilterQuery) =>
  infiniteQueryOptions({
    queryKey: queryKeys.audio.episodeList(filters),
    queryFn: ({ pageParam, signal }) =>
      apiRequest(apiRoutes.audio.episodes, {
        query: { ...filters, cursor: pageParam, limit: BARKS_PAGE_SIZE },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

export const episodeQuery = (episodeId: number) =>
  queryOptions({
    queryKey: queryKeys.audio.episode(episodeId),
    queryFn: ({ signal }) => apiRequest(apiRoutes.audio.episode, { params: { episodeId }, signal }),
  });

/** The camera's detection settings (same key and request as the camera page's form). */
export const cameraDetectionQuery = (cameraId: string) =>
  queryOptions({
    queryKey: queryKeys.analytics.detection(cameraId),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.analytics.detection, { params: { cameraId }, signal }),
  });

/**
 * Review an ended episode: the first label is created with the episode's span, later ones patch
 * the existing label. The server derives the episode's review from the label (reviewForLabel).
 */
export function reviewEpisode(
  episode: Pick<BarkEpisodeDetail, "id" | "cameraId" | "startMs" | "endMs" | "label">,
  label: AudioLabelKind,
): Promise<AudioLabel> {
  if (episode.label) {
    return apiRequest(apiRoutes.audio.patchLabel, {
      params: { labelId: episode.label.id },
      body: { label },
    });
  }
  if (episode.endMs === null) return Promise.reject(new Error("The episode is still open."));
  return apiRequest(apiRoutes.audio.createLabel, {
    body: {
      cameraId: episode.cameraId,
      episodeId: episode.id,
      startMs: episode.startMs,
      // A label covers at most AUDIO_LABEL_MAX_MS; episodes are far shorter in practice.
      endMs: Math.min(episode.endMs, episode.startMs + AUDIO_LABEL_MAX_MS),
      label,
    },
  });
}

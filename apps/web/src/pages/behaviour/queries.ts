// Queries and writes of the behaviour pages (phase 6): status, the review queue, the held-out
// evaluation, segments of a span (the timeline lane) and label writes. Keys sit under
// queryKeys.behaviour (inside the activity prefix), so the SSE activity.updated event that every
// segment change emits refreshes them all.
import {
  apiRoutes,
  type BehaviourExportRequest,
  type BehaviourLabel,
  type BehaviourLabelCreate,
} from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";

export const behaviourStatusQuery = () =>
  queryOptions({
    queryKey: queryKeys.behaviour.status(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.behaviour.status, { signal }),
    refetchInterval: 30_000,
  });

/** Windows per review request (more when many were skipped this session, see reviewLimit). */
export const BEHAVIOUR_REVIEW_LIMIT = 20;

export const behaviourReviewQuery = (limit: number) =>
  queryOptions({
    queryKey: queryKeys.behaviour.reviewOf({ limit }),
    queryFn: ({ signal }) => apiRequest(apiRoutes.behaviour.review, { query: { limit }, signal }),
  });

export const behaviourEvaluationQuery = () =>
  queryOptions({
    queryKey: queryKeys.behaviour.evaluation(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.behaviour.evaluation, { signal }),
  });

/** Behaviour segments of one camera over a span (the timeline's behaviour lane). */
export const behaviourSegmentsQuery = (
  cameraId: string,
  span: { startMs: number; endMs: number },
) => {
  const query = { cameraId, from: span.startMs, to: span.endMs };
  return queryOptions({
    queryKey: queryKeys.behaviour.segments(query),
    queryFn: ({ signal }) => apiRequest(apiRoutes.behaviour.segments, { query, signal }),
    refetchInterval: () => (span.endMs > Date.now() ? 60_000 : false),
  });
};

export function saveBehaviourLabel(body: BehaviourLabelCreate): Promise<BehaviourLabel> {
  return apiRequest(apiRoutes.behaviour.createLabel, { body });
}

export function deleteBehaviourLabel(labelId: number): Promise<unknown> {
  return apiRequest(apiRoutes.behaviour.deleteLabel, { params: { labelId } });
}

export function exportBehaviour(body: BehaviourExportRequest) {
  return apiRequest(apiRoutes.behaviour.export, { body });
}

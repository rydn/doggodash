// Queries and mutations of the identity review page and the event drawer's identity block. The
// keys come from api/keys.ts so the SSE track.identity / identity.gallery events refresh them.
import {
  apiRoutes,
  type CropLabelRequest,
  type IdentitySpanCreate,
  type IdentitySpanPatch,
  type TrackCorrectionRequest,
} from "@doggodash/shared/api";
import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";

export const REVIEW_PAGE_SIZE = 50;

export const dogsQuery = () =>
  queryOptions({
    queryKey: queryKeys.dogs.list(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.identity.dogs, { signal }),
  });

export const spansQuery = () =>
  queryOptions({
    queryKey: queryKeys.identity.spans(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.identity.spans, { signal }),
  });

export const reviewQuery = (spanId: number) =>
  infiniteQueryOptions({
    queryKey: queryKeys.identity.reviewList(spanId),
    queryFn: ({ pageParam, signal }) =>
      apiRequest(apiRoutes.identity.review, {
        query: { spanId, cursor: pageParam, limit: REVIEW_PAGE_SIZE },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

/** "1,2" for spans, or the held-out shortcut; the server wants exactly one. */
export type EvaluationSelection = { heldOut: true } | { spanIds: readonly number[] };

function evaluationParams(sel: EvaluationSelection): {
  spanIds?: string;
  heldOut?: boolean;
} {
  return "heldOut" in sel ? { heldOut: true } : { spanIds: sel.spanIds.join(",") };
}

export const evaluationQuery = (sel: EvaluationSelection) =>
  queryOptions({
    queryKey: queryKeys.identity.evaluationOf(evaluationParams(sel)),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.identity.evaluation, { query: evaluationParams(sel), signal }),
  });

export const trackIdentityQuery = (trackId: number) =>
  queryOptions({
    queryKey: queryKeys.identity.track(trackId),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.identity.trackIdentity, { params: { trackId }, signal }),
  });

/** Track range [from, to) of one camera, for the drawer's activity summary. */
export const trackSegmentsQuery = (cameraId: string, from: number, to: number) =>
  queryOptions({
    queryKey: queryKeys.activity.segments({ cameraId, from, to }),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.activity.segments, { query: { cameraId, from, to }, signal }),
  });

export const trackInteractionsQuery = (cameraId: string, from: number, to: number) =>
  queryOptions({
    queryKey: queryKeys.activity.interactions({ cameraId, from, to }),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.activity.interactions, { query: { cameraId, from, to }, signal }),
  });

export function cropImageUrl(embeddingId: number): string {
  return `/api/identity/crops/${embeddingId}/image`;
}

/** What a label or correction changes: track identities, crop lists, review rows and numbers. */
export function invalidateIdentity(client: QueryClient): Promise<unknown> {
  return Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.identity.tracks() }),
    client.invalidateQueries({ queryKey: queryKeys.identity.crops() }),
    client.invalidateQueries({ queryKey: queryKeys.identity.review() }),
    client.invalidateQueries({ queryKey: queryKeys.identity.spans() }),
    client.invalidateQueries({ queryKey: queryKeys.identity.evaluation() }),
    client.invalidateQueries({ queryKey: queryKeys.analytics.tracks() }),
  ]);
}

/** PUT or DELETE of a track's correction (null reverts to the automatic identity). */
export function useCorrectionMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      trackId,
      correction,
    }: {
      trackId: number;
      correction: TrackCorrectionRequest | null;
    }) =>
      correction === null
        ? apiRequest(apiRoutes.identity.deleteCorrection, { params: { trackId } })
        : apiRequest(apiRoutes.identity.putCorrection, { params: { trackId }, body: correction }),
    onSettled: () => invalidateIdentity(client),
  });
}

export function useCropLabelMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      embeddingId,
      label,
    }: {
      embeddingId: number;
      label: CropLabelRequest | null;
    }) =>
      label === null
        ? apiRequest(apiRoutes.identity.deleteCropLabel, { params: { embeddingId } })
        : apiRequest(apiRoutes.identity.putCropLabel, { params: { embeddingId }, body: label }),
    onSettled: () => invalidateIdentity(client),
  });
}

export function useCreateSpanMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: IdentitySpanCreate) => apiRequest(apiRoutes.identity.createSpan, { body }),
    onSettled: () => invalidateIdentity(client),
  });
}

export function usePatchSpanMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ spanId, patch }: { spanId: number; patch: IdentitySpanPatch }) =>
      apiRequest(apiRoutes.identity.patchSpan, { params: { spanId }, body: patch }),
    onSettled: () => invalidateIdentity(client),
  });
}

export function useExportMutation() {
  return useMutation({
    mutationFn: (spanIds: readonly number[]) =>
      apiRequest(apiRoutes.identity.export, { body: { spanIds: [...spanIds] } }),
  });
}

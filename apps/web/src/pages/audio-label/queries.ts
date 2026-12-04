// Labelling page queries and mutations. Every key starts with "audio" (the SSE bark.* events
// invalidate audio keys); the bark markers share the timeline's key (timeline/queries.ts).
import {
  type AudioLabelCreate,
  type AudioLabelPatch,
  type AudioLabelSpanCreate,
  type AudioLabelSpanPatch,
  apiRoutes,
} from "@doggodash/shared/api";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import type { Span } from "../timeline/timeline-math.js";

export const audioKeys = {
  all: () => ["audio"] as const,
  waveform: (cameraId: string, span: Span) =>
    ["audio", "waveform", cameraId, span.startMs, span.endMs] as const,
  labels: () => ["audio", "labels"] as const,
  labelList: (cameraId: string, span: Span) =>
    ["audio", "labels", cameraId, span.startMs, span.endMs] as const,
  spans: () => ["audio", "label-spans"] as const,
  evaluation: () => ["audio", "evaluation"] as const,
  evaluationOf: (query: EvaluationRequest) => ["audio", "evaluation", query] as const,
  exportJob: (jobId: string) => ["audio", "export", jobId] as const,
};

/** The waveform of a past hour does not change; the current hour grows. */
export const waveformQuery = (cameraId: string, span: Span) =>
  queryOptions({
    queryKey: audioKeys.waveform(cameraId, span),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.audio.waveform, {
        params: { cameraId },
        query: { from: span.startMs, to: span.endMs },
        signal,
      }),
    staleTime: span.endMs < Date.now() ? Number.POSITIVE_INFINITY : 60_000,
  });

export const labelsQuery = (cameraId: string, span: Span) =>
  queryOptions({
    queryKey: audioKeys.labelList(cameraId, span),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.audio.labels, {
        query: { cameraId, from: span.startMs, to: span.endMs },
        signal,
      }),
  });

/** Every camera's labelled spans (the evaluation panel lists them all). */
export const labelSpansQuery = () =>
  queryOptions({
    queryKey: audioKeys.spans(),
    queryFn: ({ signal }) => apiRequest(apiRoutes.audio.labelSpans, { signal }),
  });

export interface EvaluationRequest {
  /** "1,2,3", or undefined with heldOut. */
  spanIds?: string;
  heldOut?: boolean;
  tolerancePct: number;
  toleranceAbs: number;
  dedupe: boolean;
}

export const evaluationQuery = (request: EvaluationRequest) =>
  queryOptions({
    queryKey: audioKeys.evaluationOf(request),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.audio.evaluation, {
        query: {
          spanIds: request.spanIds,
          heldOut: request.heldOut ? true : undefined,
          tolerancePct: request.tolerancePct,
          toleranceAbs: request.toleranceAbs,
          dedupe: request.dedupe,
        },
        signal,
      }),
  });

function exportDone(state: string | undefined): boolean {
  return state === "done" || state === "failed";
}

export const exportJobQuery = (jobId: string) =>
  queryOptions({
    queryKey: audioKeys.exportJob(jobId),
    queryFn: ({ signal }) => apiRequest(apiRoutes.audio.exportJob, { params: { jobId }, signal }),
    refetchInterval: (query) => (exportDone(query.state.data?.state) ? false : 1000),
  });

export const audioApi = {
  createLabel: (body: AudioLabelCreate) => apiRequest(apiRoutes.audio.createLabel, { body }),
  patchLabel: (labelId: number, body: AudioLabelPatch) =>
    apiRequest(apiRoutes.audio.patchLabel, { params: { labelId }, body }),
  deleteLabel: (labelId: number) =>
    apiRequest(apiRoutes.audio.deleteLabel, { params: { labelId } }),
  createSpan: (body: AudioLabelSpanCreate) => apiRequest(apiRoutes.audio.createLabelSpan, { body }),
  patchSpan: (spanId: number, body: AudioLabelSpanPatch) =>
    apiRequest(apiRoutes.audio.patchLabelSpan, { params: { spanId }, body }),
  startExport: (spanIds: number[]) =>
    apiRequest(apiRoutes.audio.startExport, { body: { spanIds } }),
};

/**
 * After a label or span change: markers (episode reviews), labels, spans (counts) and the
 * evaluation. The waveform is left alone (labels do not change the audio).
 */
export function invalidateAfterLabelling(client: QueryClient): Promise<unknown> {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["audio", "markers"] }),
    client.invalidateQueries({ queryKey: audioKeys.labels() }),
    client.invalidateQueries({ queryKey: audioKeys.spans() }),
    client.invalidateQueries({ queryKey: audioKeys.evaluation() }),
    client.invalidateQueries({ queryKey: ["audio", "episodes"] }),
  ]);
}

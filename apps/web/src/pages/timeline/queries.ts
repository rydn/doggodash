// Recording queries. Keys live under ["recordings", cameraId] so the SSE segment.indexed event
// (src/api/events.ts) refreshes them; analytics markers under ["analytics", "markers", cameraId],
// bark markers under ["audio", "markers", cameraId], activity lanes under
// ["activity", "lanes", cameraId]; the recording activity (tiers and lifetimes) under
// ["recordings", cameraId, "activity"] and window summaries under ["summaries", "window"].
import { apiRoutes, type ClipStatus, type RecordingStep } from "@doggodash/shared/api";
import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "../../api/client.js";
import { queryKeys } from "../../api/keys.js";
import { DAY_MS, type Span } from "./timeline-math.js";

/** How far back the day picker looks for recorded days. */
export const DAYS_LOOKBACK = 60;

export const timelineKeys = {
  days: (cameraId: string) => [...queryKeys.recordings.camera(cameraId), "days"] as const,
  timeline: (cameraId: string, span: Span) =>
    [...queryKeys.recordings.camera(cameraId), "timeline", span.startMs, span.endMs] as const,
  clip: (cameraId: string, clipId: string) =>
    [...queryKeys.recordings.camera(cameraId), "clip", clipId] as const,
  /** Under the camera's recordings prefix, so segment.indexed refreshes it. */
  activity: (cameraId: string, span: Span, step: RecordingStep) =>
    [...queryKeys.recordings.camera(cameraId), "activity", span.startMs, span.endMs, step] as const,
  /** The "summaries" prefix (caption.updated invalidates it). */
  window: (cameraId: string, span: Span) =>
    ["summaries", "window", cameraId, span.startMs, span.endMs] as const,
};

/** Recording activity of one camera over the span: per bucket tier, facts and lifetime. */
export const recordingActivityQuery = (cameraId: string, span: Span, step: RecordingStep) =>
  queryOptions({
    queryKey: timelineKeys.activity(cameraId, span, step),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.summaries.recording, {
        params: { cameraId },
        query: { from: span.startMs, to: span.endMs, step },
        signal,
      }),
    staleTime: 60_000,
  });

/** What happened on one camera in the span (the "This hour" sheet). */
export const windowSummaryQuery = (cameraId: string, span: Span) =>
  queryOptions({
    queryKey: timelineKeys.window(cameraId, span),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.summaries.window, {
        query: { from: span.startMs, to: span.endMs, cameraId },
        signal,
      }),
    staleTime: 60_000,
  });

export const recordingDaysQuery = (cameraId: string) =>
  queryOptions({
    queryKey: timelineKeys.days(cameraId),
    queryFn: ({ signal }) => {
      const to = Date.now() + DAY_MS;
      return apiRequest(apiRoutes.recordings.days, {
        params: { cameraId },
        query: { from: to - DAYS_LOOKBACK * DAY_MS, to },
        signal,
      });
    },
    staleTime: 5 * 60_000,
  });

export const timelineQuery = (cameraId: string, span: Span) =>
  queryOptions({
    queryKey: timelineKeys.timeline(cameraId, span),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.recordings.timeline, {
        params: { cameraId },
        query: { from: span.startMs, to: span.endMs },
        signal,
      }),
  });

/** How often the marker lane refreshes while the view includes now (coverage grows every 60 s). */
export const MARKERS_LIVE_REFRESH_MS = 60_000;

/** Analytics markers and coverage of the span; SSE track.* events invalidate the camera's key. */
export const markersQuery = (cameraId: string, span: Span) =>
  queryOptions({
    queryKey: [...queryKeys.analytics.markers(cameraId), span.startMs, span.endMs] as const,
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.analytics.markers, {
        params: { cameraId },
        query: { from: span.startMs, to: span.endMs },
        signal,
      }),
    refetchInterval: () => (span.endMs > Date.now() ? MARKERS_LIVE_REFRESH_MS : false),
  });

/** Every bark-lane query of one camera (the SSE bark.* events invalidate this prefix). */
export const barkMarkersKey = (cameraId: string) => ["audio", "markers", cameraId] as const;

/** Bark episodes, labels and audio coverage of the span (the timeline's bark lane). */
export const barkMarkersQuery = (cameraId: string, span: Span) =>
  queryOptions({
    queryKey: [...barkMarkersKey(cameraId), span.startMs, span.endMs] as const,
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.audio.markers, {
        params: { cameraId },
        query: { from: span.startMs, to: span.endMs },
        signal,
      }),
    refetchInterval: () => (span.endMs > Date.now() ? MARKERS_LIVE_REFRESH_MS : false),
  });

/** Every activity-lane query of one camera (the SSE activity.updated event invalidates ["activity"]). */
export const activityLanesKey = (cameraId: string) => ["activity", "lanes", cameraId] as const;

/** Per-dog activity segments and playing intervals of the span (the timeline's activity lanes). */
export const activityLanesQuery = (cameraId: string, span: Span) =>
  queryOptions({
    queryKey: [...activityLanesKey(cameraId), span.startMs, span.endMs] as const,
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.activity.lanes, {
        params: { cameraId },
        query: { from: span.startMs, to: span.endMs },
        signal,
      }),
    refetchInterval: () => (span.endMs > Date.now() ? MARKERS_LIVE_REFRESH_MS : false),
  });

/** The dogs (names and colours of the lanes). */
export const timelineDogsQuery = () =>
  queryOptions({
    queryKey: ["identity", "dogs"] as const,
    queryFn: ({ signal }) => apiRequest(apiRoutes.identity.dogs, { signal }),
    staleTime: 60_000,
  });

function clipDone(status: ClipStatus | undefined): boolean {
  return status?.state === "done" || status?.state === "failed";
}

export const clipStatusQuery = (cameraId: string, clipId: string) =>
  queryOptions({
    queryKey: timelineKeys.clip(cameraId, clipId),
    queryFn: ({ signal }) =>
      apiRequest(apiRoutes.recordings.clipStatus, { params: { clipId }, signal }),
    refetchInterval: (query) => (clipDone(query.state.data) ? false : 1000),
  });

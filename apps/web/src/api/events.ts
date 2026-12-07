// Server-sent events: one EventSource on /api/events for the whole app. Each event invalidates
// the queries it affects; PTZ moving state is also written straight into the cache so the
// indicator does not wait for a refetch.
import {
  apiRoutes,
  type PtzState,
  parseServerEvent,
  type ServerEvent,
} from "@doggodash/shared/api";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { queryKeys } from "./keys.js";

/** ["audio", <these>, ...] queries do not depend on episodes or labels. */
const AUDIO_KEYS_KEPT: ReadonlySet<string> = new Set(["waveform", "export"]);

export function applyServerEvent(client: QueryClient, event: ServerEvent): void {
  switch (event.type) {
    case "camera.status":
    case "recorder.state":
      void client.invalidateQueries({ queryKey: queryKeys.cameras.all() });
      // Health page: process states and the per-minute stream health.
      void client.invalidateQueries({ queryKey: queryKeys.system.status() });
      void client.invalidateQueries({ queryKey: queryKeys.system.streamHealth() });
      return;
    case "segment.indexed":
      void client.invalidateQueries({ queryKey: queryKeys.recordings.camera(event.cameraId) });
      return;
    case "ptz.moving":
    case "ptz.stopped": {
      const moving = event.type === "ptz.moving";
      client.setQueryData<PtzState>(queryKeys.ptz.state(event.cameraId), (prev) =>
        prev
          ? {
              ...prev,
              moving,
              position: event.type === "ptz.stopped" ? event.position : prev.position,
            }
          : prev,
      );
      if (!moving)
        void client.invalidateQueries({ queryKey: queryKeys.ptz.camera(event.cameraId) });
      return;
    }
    case "storage.updated":
      void client.invalidateQueries({ queryKey: queryKeys.storage.all() });
      return;
    case "notification.created":
      void client.invalidateQueries({ queryKey: queryKeys.system.notifications() });
      return;
    case "analytics.status":
      void client.invalidateQueries({ queryKey: queryKeys.analytics.status() });
      return;
    case "track.started":
    case "track.updated":
    case "track.ended":
      // The camera's timeline markers, and every event list and detail (a list may filter on
      // any camera, so all of them).
      void client.invalidateQueries({ queryKey: queryKeys.analytics.markers(event.cameraId) });
      void client.invalidateQueries({ queryKey: queryKeys.analytics.tracks() });
      return;
    case "track.thumbnail":
      void client.invalidateQueries({ queryKey: queryKeys.analytics.tracks() });
      return;
    case "bark.started":
    case "bark.ended":
      // The camera's bark lane (timeline and labelling page), every bark list and detail, and
      // the status (its openEpisodeId drives the "barking now" chip).
      void client.invalidateQueries({ queryKey: queryKeys.audio.markers(event.cameraId) });
      void client.invalidateQueries({ queryKey: queryKeys.audio.episodes() });
      void client.invalidateQueries({ queryKey: queryKeys.audio.labelEpisode(event.episodeId) });
      void client.invalidateQueries({ queryKey: queryKeys.analytics.status() });
      return;
    case "bark.updated":
      // Attribution, review or a duplicate link changed and the camera is not in the event:
      // episodes, labels and bark lanes (lists, details, label span counts, the evaluation).
      // Not the waveform (the audio did not change, and redecoding it on every label keypress
      // overloads the decoder) nor export jobs.
      void client.invalidateQueries({
        queryKey: queryKeys.audio.all(),
        predicate: (query) => !AUDIO_KEYS_KEPT.has(String(query.queryKey[1])),
      });
      return;
    case "track.identity":
      // The effective identity of one track changed (auto recompute or correction): event
      // lists and details (identity chips), the track's identity detail, crop pages (their
      // label/guess), review lists and the camera's activity lanes (a lane per dog).
      void client.invalidateQueries({ queryKey: queryKeys.analytics.tracks() });
      void client.invalidateQueries({ queryKey: queryKeys.identity.track(event.trackId) });
      void client.invalidateQueries({ queryKey: queryKeys.identity.crops() });
      void client.invalidateQueries({ queryKey: queryKeys.identity.review() });
      void client.invalidateQueries({ queryKey: queryKeys.activity.lanes(event.cameraId) });
      return;
    case "identity.gallery":
      // A rebuilt gallery changes every crop's guess, the dogs page counts, the evaluation and
      // the tuning sweep.
      void client.invalidateQueries({ queryKey: queryKeys.identity.gallery() });
      void client.invalidateQueries({ queryKey: queryKeys.identity.crops() });
      void client.invalidateQueries({ queryKey: queryKeys.identity.evaluation() });
      void client.invalidateQueries({ queryKey: queryKeys.identity.tuning() });
      return;
    case "activity.updated":
      // The event carries no camera: every activity query (lanes, segments, visits, play).
      void client.invalidateQueries({ queryKey: queryKeys.activity.all() });
      return;
    case "identity.spans":
      // Blind-review spans were created, closed or changed.
      void client.invalidateQueries({ queryKey: queryKeys.identity.spans() });
      return;
    case "stats.updated":
      // Rollups of some days were rebuilt; baselines read many days, so every stats query.
      void client.invalidateQueries({ queryKey: queryKeys.stats.all() });
      return;
    case "caption.updated":
      // A caption was written or deleted (the event carries no text): the subject's caption
      // block, every caption search, the summaries that list notable captions and the digest.
      void client.invalidateQueries({ queryKey: queryKeys.captions.all() });
      void client.invalidateQueries({ queryKey: queryKeys.summaries.all() });
      void client.invalidateQueries({ queryKey: queryKeys.stats.digest() });
      return;
  }
}

/**
 * State of the app's event stream: "connecting" until the first open, "open" while connected,
 * "closed" after an error (EventSource keeps retrying; a reconnect sets "open" again), when the
 * stream is not running or EventSource does not exist. Pages poll as a fallback unless "open".
 */
export type SseStatus = "connecting" | "open" | "closed";

const sseListeners = new Set<() => void>();
let sseCurrent: SseStatus = "connecting";

export const sseStatus = {
  get: (): SseStatus => sseCurrent,
  set(next: SseStatus): void {
    if (next === sseCurrent) return;
    sseCurrent = next;
    for (const listener of sseListeners) listener();
  },
  subscribe(listener: () => void): () => void {
    sseListeners.add(listener);
    return () => sseListeners.delete(listener);
  },
};

/** The event stream's connection state (re-renders on change). */
export function useSseStatus(): SseStatus {
  return useSyncExternalStore(sseStatus.subscribe, sseStatus.get, sseStatus.get);
}

/** Opens the event stream while mounted (EventSource reconnects by itself). */
export function useServerEvents(enabled: boolean): void {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    if (typeof EventSource === "undefined") {
      sseStatus.set("closed");
      return;
    }
    sseStatus.set("connecting");
    const source = new EventSource(apiRoutes.events.stream.path);
    source.onmessage = (ev: MessageEvent<string>) => {
      const event = parseServerEvent(ev.data);
      if (event) applyServerEvent(client, event);
    };
    // After a reconnect anything may have changed while we were away.
    source.onopen = () => {
      sseStatus.set("open");
      void client.invalidateQueries({ queryKey: queryKeys.cameras.all() });
      void client.invalidateQueries({ queryKey: queryKeys.analytics.all() });
      void client.invalidateQueries({ queryKey: queryKeys.audio.all() });
      void client.invalidateQueries({ queryKey: queryKeys.identity.all() });
      void client.invalidateQueries({ queryKey: queryKeys.activity.all() });
      void client.invalidateQueries({ queryKey: queryKeys.stats.all() });
      void client.invalidateQueries({ queryKey: queryKeys.captions.all() });
      void client.invalidateQueries({ queryKey: queryKeys.summaries.all() });
    };
    source.onerror = () => sseStatus.set("closed");
    return () => {
      source.close();
      sseStatus.set("closed");
    };
  }, [client, enabled]);
}

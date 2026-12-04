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
import { useEffect } from "react";
import { queryKeys } from "./keys.js";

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
  }
}

/** Opens the event stream while mounted (EventSource reconnects by itself). */
export function useServerEvents(enabled: boolean): void {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return;
    const source = new EventSource(apiRoutes.events.stream.path);
    source.onmessage = (ev: MessageEvent<string>) => {
      const event = parseServerEvent(ev.data);
      if (event) applyServerEvent(client, event);
    };
    // After a reconnect anything may have changed while we were away.
    source.onopen = () => {
      void client.invalidateQueries({ queryKey: queryKeys.cameras.all() });
      void client.invalidateQueries({ queryKey: queryKeys.analytics.all() });
    };
    return () => source.close();
  }, [client, enabled]);
}

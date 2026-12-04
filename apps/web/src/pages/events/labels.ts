// Names and colours of detection classes, end reasons and coverage states, shared by the events
// page and the timeline's marker lane.
import type { DetectionClass, TrackEndReason, TrackSummary } from "@doggodash/shared/api";
import type { AnalyticsOffState } from "../timeline/timeline-math.js";

export const CLASS_LABELS: Readonly<Record<DetectionClass, string>> = {
  dog: "Dog",
  cat: "Cat",
  person: "Person",
  bird: "Bird",
};

/** Marker and chip colours; readable on the dark and the light surfaces. */
export const CLASS_COLORS: Readonly<Record<DetectionClass, string>> = {
  dog: "#f08c00",
  cat: "#14b8a6",
  person: "#8b5cf6",
  bird: "#ec4899",
};

export const END_REASON_LABELS: Readonly<Record<TrackEndReason, string>> = {
  lost: "Left the view",
  ptz_move: "Camera moved",
  paused: "Analytics paused (talk-back)",
  stream_lost: "Stream lost",
  max_duration: "Reached the maximum track length",
  shutdown: "Analyser stopped",
  disabled: "Detection turned off",
  daemon_restart: "Analyser restarted",
};

export const OFF_STATE_LABELS: Readonly<Record<AnalyticsOffState, string>> = {
  paused_talk: "Analytics paused (talk-back)",
  ptz_moving: "Analytics paused (camera moving)",
  stream_error: "Not analysed (stream error)",
  daemon_down: "Not analysed (analyser down)",
  disabled: "Detection turned off",
  error: "Not analysed (analyser error)",
  unknown: "Not analysed",
};

/** How long the track lasted; open tracks run to their last sighting. */
export function trackDurationMs(track: Pick<TrackSummary, "startMs" | "endMs" | "lastSeenMs">) {
  return Math.max(0, (track.endMs ?? track.lastSeenMs) - track.startMs);
}

/** "Thu 3 Dec, 14:03:27" in local time. */
export function formatEventTime(ms: number): string {
  return new Date(ms).toLocaleString([], {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

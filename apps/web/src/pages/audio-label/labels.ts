// Names, colours and keys of bark kinds, audio labels and audio coverage states, shared by the
// labelling page and the timeline's bark lane.
import type { AudioLabelKind, BarkKind, BarkReview } from "@doggodash/shared/api";
import type { AudioOffState } from "../timeline/timeline-bark-math.js";

export const BARK_KIND_LABELS: Readonly<Record<BarkKind, string>> = {
  bark: "Bark",
  howl: "Howl",
  whine: "Whine",
  growl: "Growl",
};

/** Lane and chip colours; readable on the dark and the light surfaces. */
export const BARK_KIND_COLORS: Readonly<Record<BarkKind, string>> = {
  bark: "#ef4444",
  howl: "#3b82f6",
  whine: "#eab308",
  growl: "#a16207",
};

/** Label names, in AUDIO_LABELS order (keys 1-7 on the labelling page). */
export const AUDIO_LABEL_NAMES: Readonly<Record<AudioLabelKind, string>> = {
  bark: "Bark",
  howl: "Howl",
  whine: "Whine",
  growl: "Growl",
  not_dog: "Not a dog",
  other_dog: "Other dog",
  unsure: "Unsure",
};

export const AUDIO_LABEL_COLORS: Readonly<Record<AudioLabelKind, string>> = {
  ...BARK_KIND_COLORS,
  not_dog: "#6b7280",
  other_dog: "#8b5cf6",
  unsure: "#9ca3af",
};

export const BARK_REVIEW_LABELS: Readonly<Record<BarkReview, string>> = {
  unreviewed: "Unreviewed",
  confirmed: "Confirmed",
  corrected: "Corrected",
  rejected: "Rejected",
};

export const AUDIO_OFF_STATE_LABELS: Readonly<Record<AudioOffState, string>> = {
  paused_talk: "Not listening (talk-back)",
  no_stream: "Not listening (no audio stream)",
  stream_error: "Not listening (stream error)",
  daemon_down: "Not listening (analyser down)",
  disabled: "Audio detection turned off",
  no_model: "Not listening (no audio model)",
  error: "Not listening (analyser error)",
  unknown: "Not listened to",
};

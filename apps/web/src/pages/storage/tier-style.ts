// Labels and colours of the retention tiers, shared by the storage page, the timeline's recording
// band, the hour sheet and the event drawers' footage line. Colours are CSS custom properties:
// DOM code uses TIER_COLORS (var(...)), the canvas resolves TIER_COLOR_VARS itself. Pure.
import type { KeptBy, RetentionTier } from "@doggodash/shared/api";

export const TIER_LABELS: Record<RetentionTier, string> = {
  quiet: "Quiet",
  motion: "Motion",
  active: "Active objects",
  dog: "Dog events",
  pinned: "Pinned",
};

/** What each tier holds, for the legend. */
export const TIER_HELP: Record<RetentionTier, string> = {
  quiet: "nothing moved",
  motion: "movement, or not analysed yet",
  active: "a person or animal moved",
  dog: "dog events and barking",
  pinned: "saved and labelled moments",
};

/** The custom property behind each tier's colour (the canvas reads it with getComputedStyle). */
export const TIER_COLOR_VARS: Record<RetentionTier, string> = {
  quiet: "--text-muted",
  motion: "--accent",
  active: "--ok",
  dog: "--warn",
  pinned: "--danger",
};

export const TIER_COLORS: Record<RetentionTier, string> = {
  quiet: `var(${TIER_COLOR_VARS.quiet})`,
  motion: `var(${TIER_COLOR_VARS.motion})`,
  active: `var(${TIER_COLOR_VARS.active})`,
  dog: `var(${TIER_COLOR_VARS.dog})`,
  pinned: `var(${TIER_COLOR_VARS.pinned})`,
};

/** Fallbacks when a custom property is missing (tests, a stylesheet still loading). */
export const TIER_COLOR_FALLBACKS: Record<RetentionTier, string> = {
  quiet: "#9aa1b2",
  motion: "#5b9dff",
  active: "#3ccf7e",
  dog: "#f2b33d",
  pinned: "#ff6b6b",
};

/** Which rule keeps the footage, as the reason in "Kept until 12 Jan (dog footage)". */
export const KEPT_BY_LABELS: Record<KeptBy, string> = {
  continuous: "all footage",
  mode: "retention mode",
  dog: "dog footage",
  pinned: "pinned",
};

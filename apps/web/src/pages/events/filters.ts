// Events page filters: kept in the URL search (so "back" from the timeline restores them),
// parsed leniently (a bad value is dropped, never an error page) and turned into the query of
// GET /api/analytics/tracks, on the Barks tab GET /api/audio/episodes and on the Captions tab
// GET /api/captions/search. The caption search never narrows the Tracks or Barks tabs: its keys
// (q, subject, behaviour) are read only by captionFilterQuery. Pure, no DOM.
import {
  type BarkAttribution,
  type BarkKind,
  type BarkReview,
  barkAttributionSchema,
  barkKindSchema,
  barkReviewSchema,
  CAPTION_SEARCH_MAX_QUERY,
  cameraIdSchema,
  type DetectionClass,
  detectionClassSchema,
  VLM_BEHAVIOURS,
  type VlmBehaviour,
  type VlmSubjectKind,
  vlmSubjectKindSchema,
  type Zone,
} from "@doggodash/shared/api";
import { localDayBounds, localDayKey } from "../timeline/timeline-math.js";

/** The tabs of the events page; tracks is the default and never written to the URL. */
export const EVENTS_TABS = ["tracks", "barks", "captions"] as const;
export type EventsTab = (typeof EVENTS_TABS)[number];

export interface EventsSearch {
  /** Only "barks" and "captions" are kept (tracks is the default). */
  tab?: "barks" | "captions";
  camera?: string;
  class?: DetectionClass;
  /** First local day shown (YYYY-MM-DD), inclusive. */
  from?: string;
  /** Last local day shown (YYYY-MM-DD), inclusive. */
  to?: string;
  /** Include zone of the chosen camera; only kept together with `camera`. */
  zone?: number;
  /** Seconds. */
  minDuration?: number;
  /** Tracks tab: a dog (id), or the effective identities "not_ours" / "unknown". */
  dog?: number | "not_ours" | "unknown";
  /** The track whose detail drawer is open. */
  track?: number;
  /** The drawer was opened from the blind review: hide the model's identity guesses. */
  blind?: true;
  /** Barks tab: episode kind, attribution and review filters. */
  kind?: BarkKind;
  attribution?: BarkAttribution;
  review?: BarkReview;
  /** The bark episode whose detail drawer is open. */
  episode?: number;
  /** Captions tab: the search text (trimmed, at most CAPTION_SEARCH_MAX_QUERY characters). */
  q?: string;
  /**
   * Captions tab: only captions of dog events (track) or barks. Not `kind`, which is the Barks
   * tab's bark kind filter (bark, howl, ...).
   */
  subject?: VlmSubjectKind;
  /** Captions tab: the VLM scored this behaviour at least 0.5. */
  behaviour?: VlmBehaviour;
}

/** Keys that open a drawer rather than filter the list. */
const DRAWER_KEYS = ["track", "episode", "blind"] as const;

export type EventsSearchPatch = { [K in keyof EventsSearch]?: EventsSearch[K] | undefined };

/** Minimum duration choices in seconds (0 = any). */
export const MIN_DURATION_OPTIONS = [0, 5, 30, 60, 300] as const;

// The router parses numeric-looking values as numbers; camera ids and day keys never are.
function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function isDayKey(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && localDayKey(localDayBounds(value).startMs) === value;
}

/** The route's validateSearch: keeps the valid filters, drops everything else. */
export function parseEventsSearch(search: Record<string, unknown>): EventsSearch {
  const out: EventsSearch = {};
  if (search["tab"] === "barks" || search["tab"] === "captions") out.tab = search["tab"];
  const camera = text(search["camera"]);
  if (camera !== undefined && cameraIdSchema.safeParse(camera).success) out.camera = camera;
  const cls = detectionClassSchema.safeParse(search["class"]);
  if (cls.success) out.class = cls.data;
  const from = text(search["from"]);
  if (from !== undefined && isDayKey(from)) out.from = from;
  const to = text(search["to"]);
  if (to !== undefined && isDayKey(to)) out.to = to;
  const zone = positiveInt(search["zone"]);
  if (zone !== undefined && out.camera !== undefined) out.zone = zone;
  const minDuration = positiveInt(search["minDuration"]);
  if (minDuration !== undefined) out.minDuration = minDuration;
  const dogId = positiveInt(search["dog"]);
  if (dogId !== undefined) out.dog = dogId;
  else if (search["dog"] === "not_ours" || search["dog"] === "unknown") out.dog = search["dog"];
  const track = positiveInt(search["track"]);
  if (track !== undefined) {
    out.track = track;
    if (search["blind"] === true || search["blind"] === "true") out.blind = true;
  }
  const kind = barkKindSchema.safeParse(search["kind"]);
  if (kind.success) out.kind = kind.data;
  const attribution = barkAttributionSchema.safeParse(search["attribution"]);
  if (attribution.success) out.attribution = attribution.data;
  const review = barkReviewSchema.safeParse(search["review"]);
  if (review.success) out.review = review.data;
  const episode = positiveInt(search["episode"]);
  if (episode !== undefined) out.episode = episode;
  // The router turns a numeric-looking ?q into a number; the search text is still text.
  const rawQ = typeof search["q"] === "number" ? String(search["q"]) : text(search["q"]);
  const q = rawQ?.trim().slice(0, CAPTION_SEARCH_MAX_QUERY).trim();
  if (q) out.q = q;
  const subject = vlmSubjectKindSchema.safeParse(search["subject"]);
  if (subject.success) out.subject = subject.data;
  const behaviour = search["behaviour"];
  if (VLM_BEHAVIOURS.some((b) => b === behaviour)) out.behaviour = behaviour as VlmBehaviour;
  return out;
}

/**
 * Apply a filter change: undefined clears a filter, another camera clears the zone, and any
 * change that does not name `track` (or `episode`) closes that detail drawer.
 */
export function patchEventsSearch(search: EventsSearch, patch: EventsSearchPatch): EventsSearch {
  const next: Record<string, unknown> = { ...search, ...patch };
  if ("camera" in patch && patch.camera !== search.camera && !("zone" in patch)) {
    delete next["zone"];
  }
  for (const key of DRAWER_KEYS) if (!(key in patch)) delete next[key];
  return parseEventsSearch(next);
}

/** The tab the search shows. */
export function eventsTab(search: EventsSearch): EventsTab {
  return search.tab ?? "tracks";
}

/** Switch tabs: the filters stay (those of the other tab are ignored), drawers close. */
export function switchEventsTab(search: EventsSearch, tab: EventsTab): EventsSearch {
  return patchEventsSearch(search, { tab: tab === "tracks" ? undefined : tab });
}

/** How many of the tab's filters are set (drawers do not count); the filter button's badge. */
export function filterCount(search: EventsSearch, tab: EventsTab): number {
  return FILTER_KEYS[tab].filter((k) => search[k] !== undefined).length;
}

/** The filters of each tab (the Captions tab's search text has its own box and is not one). */
const FILTER_KEYS: Record<EventsTab, readonly (keyof EventsSearch)[]> = {
  tracks: ["camera", "class", "from", "to", "zone", "minDuration", "dog"],
  barks: ["camera", "from", "to", "kind", "attribution", "review"],
  captions: ["camera", "from", "to", "subject", "behaviour"],
};

/** Whether the tab's list is filtered (drawers do not count). */
export function isFiltered(search: EventsSearch, tab: EventsTab): boolean {
  return filterCount(search, tab) > 0;
}

/** Clear the tab's filters (the tab itself and the caption search text stay). */
export function clearedEventsSearch(search: EventsSearch): EventsSearch {
  if (search.tab === "captions")
    return search.q ? { tab: "captions", q: search.q } : { tab: "captions" };
  return search.tab ? { tab: search.tab } : {};
}

/** The local-day range of the filters as [from, to) ms, or why it selects nothing. */
function dayRange(
  search: EventsSearch,
): { ok: true; from?: number; to?: number } | { ok: false; reason: string } {
  const from = search.from !== undefined ? localDayBounds(search.from).startMs : undefined;
  const to = search.to !== undefined ? localDayBounds(search.to).endMs : undefined;
  if (from !== undefined && to !== undefined && to <= from) {
    return { ok: false, reason: "The end date is before the start date." };
  }
  return { ok: true, ...(from !== undefined && { from }), ...(to !== undefined && { to }) };
}

/** The filters of GET /api/analytics/tracks (no cursor or limit). */
export type TrackFilterQuery = {
  cameraId?: string;
  class?: DetectionClass;
  from?: number;
  to?: number;
  zoneId?: number;
  minDurationMs?: number;
  dogId?: number;
  identity?: "not_ours" | "unknown";
};

/** The track list query of the filters, or why they select nothing. */
export function trackFilterQuery(
  search: EventsSearch,
): { ok: true; query: TrackFilterQuery } | { ok: false; reason: string } {
  const query: TrackFilterQuery = {};
  if (search.camera !== undefined) query.cameraId = search.camera;
  if (search.class !== undefined) query.class = search.class;
  const days = dayRange(search);
  if (!days.ok) return days;
  if (days.from !== undefined) query.from = days.from;
  if (days.to !== undefined) query.to = days.to;
  if (search.zone !== undefined && search.camera !== undefined) query.zoneId = search.zone;
  if (search.minDuration !== undefined) query.minDurationMs = search.minDuration * 1000;
  if (typeof search.dog === "number") query.dogId = search.dog;
  else if (search.dog !== undefined) query.identity = search.dog;
  return { ok: true, query };
}

/** The filters of GET /api/audio/episodes (no cursor or limit). */
export type EpisodeFilterQuery = {
  cameraId?: string;
  from?: number;
  to?: number;
  kind?: BarkKind;
  attribution?: BarkAttribution;
  review?: BarkReview;
};

/** The episode list query of the filters (Barks tab), or why they select nothing. */
export function episodeFilterQuery(
  search: EventsSearch,
): { ok: true; query: EpisodeFilterQuery } | { ok: false; reason: string } {
  const query: EpisodeFilterQuery = {};
  if (search.camera !== undefined) query.cameraId = search.camera;
  const days = dayRange(search);
  if (!days.ok) return days;
  if (days.from !== undefined) query.from = days.from;
  if (days.to !== undefined) query.to = days.to;
  if (search.kind !== undefined) query.kind = search.kind;
  if (search.attribution !== undefined) query.attribution = search.attribution;
  if (search.review !== undefined) query.review = search.review;
  return { ok: true, query };
}

/** Zone filter choices: include zones only (exclude zones mask detections, no track enters them). */
export function zoneOptions(zones: readonly Zone[]): { id: number; label: string }[] {
  const include = zones.filter((z) => z.kind === "include");
  const counts = new Map<string, number>();
  for (const z of include) counts.set(z.name, (counts.get(z.name) ?? 0) + 1);
  return include
    .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
    .map((z) => ({
      id: z.id,
      label: (counts.get(z.name) ?? 0) > 1 ? `${z.name} (#${z.id})` : z.name,
    }));
}

/** "Any length", "5 s or longer", "5 min or longer". */
export function minDurationLabel(seconds: number): string {
  if (seconds <= 0) return "Any length";
  return seconds < 60 ? `${seconds} s or longer` : `${seconds / 60} min or longer`;
}

/** The filters of GET /api/captions/search (no cursor or limit). */
export type CaptionFilterQuery = {
  q?: string;
  cameraId?: string;
  from?: number;
  to?: number;
  kind?: VlmSubjectKind;
  behaviour?: VlmBehaviour;
};

/** The caption search of the filters (Captions tab), or why they select nothing. */
export function captionFilterQuery(
  search: EventsSearch,
): { ok: true; query: CaptionFilterQuery } | { ok: false; reason: string } {
  const query: CaptionFilterQuery = {};
  if (search.q !== undefined) query.q = search.q;
  if (search.camera !== undefined) query.cameraId = search.camera;
  const days = dayRange(search);
  if (!days.ok) return days;
  if (days.from !== undefined) query.from = days.from;
  if (days.to !== undefined) query.to = days.to;
  if (search.subject !== undefined) query.kind = search.subject;
  if (search.behaviour !== undefined) query.behaviour = search.behaviour;
  return { ok: true, query };
}

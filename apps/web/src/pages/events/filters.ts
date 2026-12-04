// Events page filters: kept in the URL search (so "back" from the timeline restores them),
// parsed leniently (a bad value is dropped, never an error page) and turned into the query of
// GET /api/analytics/tracks. Pure, no DOM.
import {
  cameraIdSchema,
  type DetectionClass,
  detectionClassSchema,
  type Zone,
} from "@doggodash/shared/api";
import { localDayBounds, localDayKey } from "../timeline/timeline-math.js";

export interface EventsSearch {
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
  /** The track whose detail drawer is open. */
  track?: number;
}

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
  const track = positiveInt(search["track"]);
  if (track !== undefined) out.track = track;
  return out;
}

/**
 * Apply a filter change: undefined clears a filter, another camera clears the zone, and any
 * change that does not name `track` closes the detail drawer.
 */
export function patchEventsSearch(search: EventsSearch, patch: EventsSearchPatch): EventsSearch {
  const next: Record<string, unknown> = { ...search, ...patch };
  if ("camera" in patch && patch.camera !== search.camera && !("zone" in patch)) {
    delete next["zone"];
  }
  if (!("track" in patch)) delete next["track"];
  return parseEventsSearch(next);
}

/** The filters of GET /api/analytics/tracks (no cursor or limit). */
export type TrackFilterQuery = {
  cameraId?: string;
  class?: DetectionClass;
  from?: number;
  to?: number;
  zoneId?: number;
  minDurationMs?: number;
};

/** The track list query of the filters, or why they select nothing. */
export function trackFilterQuery(
  search: EventsSearch,
): { ok: true; query: TrackFilterQuery } | { ok: false; reason: string } {
  const query: TrackFilterQuery = {};
  if (search.camera !== undefined) query.cameraId = search.camera;
  if (search.class !== undefined) query.class = search.class;
  if (search.from !== undefined) query.from = localDayBounds(search.from).startMs;
  if (search.to !== undefined) query.to = localDayBounds(search.to).endMs;
  if (query.from !== undefined && query.to !== undefined && query.to <= query.from) {
    return { ok: false, reason: "The end date is before the start date." };
  }
  if (search.zone !== undefined && search.camera !== undefined) query.zoneId = search.zone;
  if (search.minDuration !== undefined) query.minDurationMs = search.minDuration * 1000;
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

// Every statistic opens the list or clip behind it through EXISTING routes (design-8 LINKS):
// /events with the filters of the events page, or /timeline/$cameraId?t=. Pure, no DOM; the
// pages render a link with <StatsLinkTo> and follow a chart click with useOpenStatsLink().
// Footage may be gone after retention: the target pages already say so.
import { type Bout, STATS_DOG_KEYS } from "@doggodash/shared/api";
import type { EventsSearch } from "../events/filters.js";
import { localDayIn } from "./stats-time.js";

export type StatsLink =
  | { kind: "events"; search: EventsSearch }
  | { kind: "timeline"; cameraId: string; t: number };

/**
 * The events page filters that show a stats dog key's tracks. A dog id filters on that dog,
 * unknown (-1) and other animals (-3) on the effective identity, people (-4) on the class.
 * The household (0) and hidden (-2) show every dog track: no filter selects held-out tracks,
 * and one that did would reveal the identity guess the blind review hides.
 */
export function dogKeyFilter(dogKey: number | undefined): Pick<EventsSearch, "dog" | "class"> {
  if (dogKey !== undefined && dogKey > 0) return { dog: dogKey };
  if (dogKey === STATS_DOG_KEYS.unknown) return { dog: "unknown" };
  if (dogKey === STATS_DOG_KEYS.other) return { dog: "not_ours" };
  if (dogKey === STATS_DOG_KEYS.person) return { class: "person" };
  return { class: "dog" };
}

/** A dog key's events over local days `from`..`to` (inclusive; a card metric, a chart day). */
export function dogDaysLink(
  dogKey: number | undefined,
  from: string,
  to: string = from,
): StatsLink {
  return { kind: "events", search: { ...dogKeyFilter(dogKey), from, to } };
}

/**
 * A point of a minute series (bucket start in seconds, uPlot's x). With one camera the clip
 * at that moment; across cameras the series has no per-camera breakdown, so the dog's events
 * of that local day in the stats zone `tz` (the day the rollups put the bucket in).
 */
export function seriesPointLink(
  point: {
    tSeconds: number;
    dogKey?: number | undefined;
    cameraId?: string | undefined;
  },
  tz: string,
): StatsLink {
  const ms = Math.round(point.tSeconds * 1000);
  if (point.cameraId !== undefined) return { kind: "timeline", cameraId: point.cameraId, t: ms };
  return dogDaysLink(point.dogKey, localDayIn(ms, tz));
}

/** A bark calendar cell (a day, or a day x hour): that day's bark episodes. */
export function barkDayLink(day: string, cameraId?: string): StatsLink {
  return {
    kind: "events",
    search: {
      tab: "barks",
      from: day,
      to: day,
      ...(cameraId !== undefined && { camera: cameraId }),
    },
  };
}

/** A bark bout: its episode drawer, or the clip when the episode was pruned. */
export function boutLink(bout: Bout): StatsLink {
  if (bout.episodeId !== null)
    return { kind: "events", search: { tab: "barks", episode: bout.episodeId } };
  return { kind: "timeline", cameraId: bout.cameraId, t: bout.startMs };
}

/** A heatmap cell: the camera's tracks over the range. */
export function heatCellLink(cameraId: string, from: string, to: string): StatsLink {
  return { kind: "events", search: { camera: cameraId, from, to } };
}

/** A zone row: the tracks that entered the zone over the range. */
export function zoneLink(cameraId: string, zoneId: number, from: string, to: string): StatsLink {
  return { kind: "events", search: { camera: cameraId, zone: zoneId, from, to } };
}

const EVENTS_KEY_ORDER: readonly (keyof EventsSearch)[] = [
  "tab",
  "camera",
  "class",
  "dog",
  "zone",
  "kind",
  "attribution",
  "from",
  "to",
  "episode",
  "track",
  "blind",
];

/** The link as a URL path (titles, tests and logs; navigation goes through the router). */
export function statsLinkHref(link: StatsLink): string {
  if (link.kind === "timeline") {
    return `/timeline/${encodeURIComponent(link.cameraId)}?t=${link.t}`;
  }
  const params = new URLSearchParams();
  for (const key of EVENTS_KEY_ORDER) {
    const value = link.search[key];
    if (value !== undefined) params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `/events?${query}` : "/events";
}

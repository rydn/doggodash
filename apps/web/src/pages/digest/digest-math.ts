// Daily digest (docs/summaries-design.md 3.5 and 8.6): pure helpers shared by the Home digest
// cards (eager) and the /digest/$day page (lazy). No chart code and no DOM. The server builds the
// digest blind-safe (a held-out dog is key -2 and never named); these helpers keep it that way:
// a name only ever comes from GET /api/dogs for a key > 0.
import {
  type Behaviour,
  type CaptionHit,
  type Digest,
  type DigestProse,
  type Dog,
  STATS_DOG_KEYS,
} from "@doggodash/shared/api";
import { captionSourceLabel } from "../../components/captions/caption-math.js";
import type { EventsSearch } from "../events/filters.js";
import { addDays, isStatsDay } from "../stats/stats-search.js";
import { localDayIn, localParts } from "../stats/stats-time.js";

/** Lines of the "Today so far" Home card under the headline. */
export const HOME_DIGEST_LINES = 3;

/** The day key of the /digest/$day route, or null when it is not a real day. */
export function parseDigestDay(value: unknown): string | null {
  return isStatsDay(value) ? value : null;
}

/** The day before `day`. */
export const previousDay = (day: string): string => addDays(day, -1);
/** The day after `day`. */
export const nextDay = (day: string): string => addDays(day, 1);

/** Today in the digest's zone (the stats timezone). */
export function todayIn(nowMs: number, timezone: string): string {
  return localDayIn(nowMs, timezone);
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** "Monday 7 December 2026": a calendar day key, no timezone involved. */
export function formatDigestDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${WEEKDAYS[weekday]} ${d} ${MONTHS[m - 1]} ${y}`;
}

/** "Today so far", "Yesterday" or the date, relative to `today` (stats timezone). */
export function digestTitle(day: string, today: string, partial: boolean): string {
  if (day === today) return partial ? "Today so far" : "Today";
  if (day === previousDay(today)) return "Yesterday";
  return formatDigestDay(day);
}

/** "14:05": the wall clock of an instant in the digest's zone. */
export function clockIn(ms: number, timezone: string): string {
  const p = localParts(ms, timezone);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/**
 * Who wrote the prose, with the caption provider labels: "Written by Gemini ·
 * gemini-3.5-flash-lite" or "Written by Local · qwen3-vl-2b-instruct-q4_k_m". Always shown next
 * to the prose, which never replaces the facts.
 */
export function proseLabel(prose: Pick<DigestProse, "provider" | "model">): string {
  return `Written by ${captionSourceLabel(prose)}`;
}

/** The dog of a digest row: a name only for a dog key > 0, never for the hidden key -2. */
export interface DigestDogLook {
  label: string;
  color: string | undefined;
  /** Held out for a blind review: a grey card that names nobody. */
  hidden: boolean;
}

export function digestDogLook(
  dogKey: number,
  dogs: readonly Pick<Dog, "id" | "name" | "color">[],
): DigestDogLook {
  if (dogKey === STATS_DOG_KEYS.hidden) {
    return { label: "Hidden during blind review", color: undefined, hidden: true };
  }
  if (dogKey <= 0) return { label: "A dog (not identified)", color: undefined, hidden: false };
  const dog = dogs.find((d) => d.id === dogKey);
  return { label: dog?.name ?? `Dog #${dogKey}`, color: dog?.color, hidden: false };
}

/** The Home "Today so far" card: the headline and its first lines. */
export function homeLines(digest: Pick<Digest, "lines">): string[] {
  return digest.lines.slice(0, HOME_DIGEST_LINES);
}

/** The events page drawer behind a notable caption (a dog event or a bark episode). */
export function captionLink(hit: Pick<CaptionHit, "subjectKind" | "subjectId">): EventsSearch {
  return hit.subjectKind === "bark"
    ? { tab: "barks", episode: hit.subjectId }
    : { track: hit.subjectId };
}

export const DIGEST_BEHAVIOUR_LABELS: Readonly<Record<Behaviour, string>> = {
  eating: "Eating",
  digging: "Digging",
  toileting: "Toileting",
};

/** "once", "twice", "3 times". */
export function times(count: number): string {
  if (count === 1) return "once";
  if (count === 2) return "twice";
  return `${count} times`;
}

/** Whether the arrows can move to the next day (never past today). */
export function canGoNext(day: string, today: string): boolean {
  return day < today;
}

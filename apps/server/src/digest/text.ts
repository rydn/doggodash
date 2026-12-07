// Digest wording (docs/summaries-design.md 3.3): pure functions from the day's facts to the
// headline, the extra lines and one line per dog and camera. The notification, the Home cards
// and the digest page share this text; the optional prose (prose.ts) is built from it.
//
// Blindness: the hidden dog key (-2) never gets a name or numbers ("Some sightings are hidden
// during a blind review."); unknown dogs (-1) are "An unidentified dog". Names come only from
// `names` (runtime data), never from ids.
import {
  type Behaviour,
  type CaptionHit,
  DIGEST_MAX_LINES,
  type DogDay,
  type MetricFlags,
  type Quality,
  type StatsOverview,
  type WindowRecording,
} from "@doggodash/shared";
import { formatDuration } from "../notify/policy.js";

const DOG_KEY_UNKNOWN = -1;
const DOG_KEY_HIDDEN = -2;

export const HIDDEN_LINE = "Some sightings are hidden during a blind review.";

export interface DigestTextDog {
  dogKey: number;
  day: DogDay;
  flags: { activeMs: MetricFlags; restingMs: MetricFlags };
  behaviours: readonly { kind: Behaviour; count: number; totalMs: number }[];
}

export interface DigestTextCamera {
  cameraId: string;
  recording: WindowRecording;
  /** Dog time seen on the camera (summed over dog keys, at most the recorded time). */
  dogMs: number;
}

export interface DigestFacts {
  day: string;
  /** The day is today (not over yet). */
  partial: boolean;
  /** The day is yesterday. */
  yesterday: boolean;
  household: Pick<
    StatsOverview["household"],
    "barkEpisodes" | "longestBout" | "togetherMs" | "personMs" | "otherAnimalMs"
  >;
  dogs: readonly DigestTextDog[];
  cameras: readonly DigestTextCamera[];
  captions: readonly CaptionHit[];
  quality: Quality;
}

export interface DigestNames {
  dogs: ReadonlyMap<number, string>;
  cameras: ReadonlyMap<string, string>;
}

export interface DigestText {
  headline: string;
  lines: string[];
  /** Same order as facts.dogs. */
  dogLines: string[];
  /** Same order as facts.cameras. */
  cameraLines: string[];
}

/** "once", "twice", "3 times". */
export function times(n: number): string {
  if (n === 1) return "once";
  if (n === 2) return "twice";
  return `${n} times`;
}

/** "14:05" in the stats timezone. */
export function clockTime(ms: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
}

/** The flag word of a metric: "more than usual" / "less than usual", else nothing. */
function flagWord(flags: MetricFlags): string {
  switch (flags.headline.state) {
    case "high":
      return " (more than usual)";
    case "low":
      return " (less than usual)";
    default:
      return "";
  }
}

const BEHAVIOUR_VERB: Record<Behaviour, string> = {
  eating: "ate",
  digging: "dug",
  toileting: "went to the toilet",
};

export function dogName(dogKey: number, names: DigestNames): string {
  if (dogKey > 0) return names.dogs.get(dogKey) ?? "A dog";
  return "An unidentified dog";
}

export function cameraName(cameraId: string, names: DigestNames): string {
  return names.cameras.get(cameraId) ?? cameraId;
}

/** "Dog A: active 1 h 50 min (more than usual), rested 6 h, ate twice, barked 3 times." */
export function dogLine(dog: DigestTextDog, names: DigestNames): string {
  if (dog.dogKey === DOG_KEY_HIDDEN) return HIDDEN_LINE;
  const name = dogName(dog.dogKey, names);
  const parts: string[] = [];
  if (dog.day.activeMs > 0) {
    parts.push(`active ${formatDuration(dog.day.activeMs)}${flagWord(dog.flags.activeMs)}`);
  }
  if (dog.day.restingMs > 0) {
    parts.push(`rested ${formatDuration(dog.day.restingMs)}${flagWord(dog.flags.restingMs)}`);
  }
  for (const b of dog.behaviours) {
    if (b.count > 0) parts.push(`${BEHAVIOUR_VERB[b.kind]} ${times(b.count)}`);
  }
  if (dog.day.barkEpisodes > 0) parts.push(`barked ${times(dog.day.barkEpisodes)}`);
  if (parts.length === 0) {
    return dog.day.visibleMs > 0
      ? `${name}: seen for ${formatDuration(dog.day.visibleMs)}.`
      : `${name}: not seen.`;
  }
  return `${name}: ${parts.join(", ")}.`;
}

/** "Garden: 14 h recorded, 2 h 10 min with movement, 35 min with a dog." */
export function cameraLine(camera: DigestTextCamera, names: DigestNames): string {
  const name = cameraName(camera.cameraId, names);
  const r = camera.recording;
  if (r.recordedMs <= 0) return `${name}: nothing recorded.`;
  const parts = [`${formatDuration(r.recordedMs)} recorded`];
  if (r.motionMs > 0) parts.push(`${formatDuration(r.motionMs)} with movement`);
  const dogMs = Math.min(camera.dogMs, r.recordedMs);
  if (dogMs > 0) parts.push(`${formatDuration(dogMs)} with a dog`);
  return `${name}: ${parts.join(", ")}.`;
}

/** "14:05 Garden: a dog digs near the fence (VLM, can be wrong)." */
export function captionLine(hit: CaptionHit, names: DigestNames, tz: string): string {
  const text = hit.text.trim().replace(/[.!?\s]+$/u, "");
  const first = text.charAt(0).toLowerCase() + text.slice(1);
  return `${clockTime(hit.startMs, tz)} ${cameraName(hit.cameraId, names)}: ${first} (VLM, can be wrong).`;
}

function qualityLine(quality: Quality): string | null {
  if (quality.grade !== "partial" && quality.grade !== "poor") return null;
  const share =
    quality.analysed === null
      ? ""
      : ` (analysed ${Math.round(quality.analysed * 100)} % of the day)`;
  return `Coverage was ${quality.grade}${share}: numbers may be low.`;
}

function headlineOf(facts: DigestFacts, tz: string): string {
  const prefix = facts.partial ? "So far today" : facts.yesterday ? "Yesterday" : `On ${facts.day}`;
  const named = facts.dogs.filter((d) => d.dogKey > 0 && d.day.visibleMs > 0).length;
  const others = facts.dogs.some((d) => d.dogKey <= DOG_KEY_UNKNOWN && d.day.visibleMs > 0);
  const parts: string[] = [];
  if (named > 0) parts.push(`${named} ${named === 1 ? "dog" : "dogs"} seen`);
  else parts.push(others ? "unidentified dogs seen" : "no dogs seen");
  const activeMs = facts.dogs.reduce((sum, d) => sum + d.day.activeMs, 0);
  if (activeMs > 0) parts.push(`${formatDuration(activeMs)} active`);
  const episodes = facts.household.barkEpisodes;
  let barks =
    episodes === 0 ? "no barking" : `${episodes} bark ${episodes === 1 ? "episode" : "episodes"}`;
  const bout = facts.household.longestBout;
  if (episodes > 0 && bout !== null && bout.durationMs > 0) {
    barks += ` (longest ${formatDuration(bout.durationMs)} at ${clockTime(bout.startMs, tz)})`;
  }
  parts.push(barks);
  return `${prefix}: ${parts.join(", ")}.`;
}

/** The whole wording of a digest. Deterministic for the same facts, names and zone. */
export function digestText(facts: DigestFacts, names: DigestNames, tz: string): DigestText {
  const lines: string[] = [];
  const quality = qualityLine(facts.quality);
  if (quality !== null) lines.push(quality);
  if (facts.dogs.some((d) => d.dogKey === DOG_KEY_HIDDEN)) lines.push(HIDDEN_LINE);
  const h = facts.household;
  if (h.togetherMs > 0) lines.push(`Dogs were together for ${formatDuration(h.togetherMs)}.`);
  if (h.personMs > 0) lines.push(`People were seen for ${formatDuration(h.personMs)}.`);
  if (h.otherAnimalMs > 0) {
    lines.push(`Other animals were seen for ${formatDuration(h.otherAnimalMs)}.`);
  }
  for (const hit of facts.captions) lines.push(captionLine(hit, names, tz));
  return {
    headline: headlineOf(facts, tz),
    lines: lines.slice(0, DIGEST_MAX_LINES),
    dogLines: facts.dogs.map((d) => dogLine(d, names)),
    cameraLines: facts.cameras.map((c) => cameraLine(c, names)),
  };
}

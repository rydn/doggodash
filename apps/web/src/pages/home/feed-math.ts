// The home page's live feed (docs/ui-design.md 3.1): tracks, bark episodes and alerts merged into
// one newest-first list, grouped by time, plus the blind-review rule for identity chips. Pure.
import type {
  BarkEpisodeSummary,
  DetectionClass,
  Dog,
  IdentitySpan,
  Notification,
  TrackSummary,
} from "@doggodash/shared/api";
import { BARK_KIND_LABELS } from "../audio-label/labels.js";
import { type HeldOutSpan, isEpisodeBlind } from "../barks/held-out.js";
import { CLASS_LABELS } from "../events/labels.js";
import { identityLook } from "../identity-review/review-math.js";
import type { FeedFilter } from "./home-search.js";

export type { FeedFilter } from "./home-search.js";

export type FeedItem =
  | { kind: "track"; key: `t${number}`; atMs: number; live: boolean; track: TrackSummary }
  | {
      kind: "bark";
      key: `b${number}`;
      atMs: number;
      live: boolean;
      episode: BarkEpisodeSummary;
    }
  | { kind: "alert"; key: `n${number}`; atMs: number; notification: Notification };

/** Which feed filter a detection class belongs to. */
export const CLASS_FILTER: Readonly<Record<DetectionClass, FeedFilter>> = {
  dog: "dogs",
  person: "people",
  cat: "animals",
  bird: "animals",
};

function itemFilter(item: FeedItem): FeedFilter {
  if (item.kind === "track") return CLASS_FILTER[item.track.class];
  return item.kind === "bark" ? "barks" : "alerts";
}

/**
 * One newest-first list of the three sources. Bark episodes that duplicate another camera's
 * (louder) episode are dropped; tracks and episodes count from their start, alerts from tsMs.
 */
export function buildFeed(
  tracks: readonly TrackSummary[] | undefined,
  episodes: readonly BarkEpisodeSummary[] | undefined,
  notifications: readonly Notification[] | undefined,
  filter: FeedFilter = "all",
): FeedItem[] {
  const items: FeedItem[] = [];
  for (const track of tracks ?? []) {
    items.push({
      kind: "track",
      key: `t${track.id}`,
      atMs: track.startMs,
      live: track.endMs === null,
      track,
    });
  }
  for (const episode of episodes ?? []) {
    if (episode.duplicateOfId !== null) continue;
    items.push({
      kind: "bark",
      key: `b${episode.id}`,
      atMs: episode.startMs,
      live: episode.endMs === null,
      episode,
    });
  }
  for (const notification of notifications ?? []) {
    items.push({
      kind: "alert",
      key: `n${notification.id}`,
      atMs: notification.tsMs,
      notification,
    });
  }
  const shown = filter === "all" ? items : items.filter((item) => itemFilter(item) === filter);
  // Newest first; ties keep a stable order by key so rows do not jump between renders.
  return shown.sort((a, b) => b.atMs - a.atMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export type FeedGroupLabel = "Now" | "Last hour" | "Earlier today" | "Yesterday" | "Older";

export interface FeedGroup {
  label: FeedGroupLabel;
  items: FeedItem[];
}

/** Items started within this long count as "Now" (as do live tracks and episodes). */
export const FEED_NOW_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;

/** Local midnight (browser zone) of the day of `ms`. */
function localMidnight(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function groupLabel(item: FeedItem, nowMs: number, today: number, yesterday: number) {
  const age = nowMs - item.atMs;
  if (("live" in item && item.live) || age < FEED_NOW_MS) return "Now";
  if (age < HOUR_MS) return "Last hour";
  if (item.atMs >= today) return "Earlier today";
  if (item.atMs >= yesterday) return "Yesterday";
  return "Older";
}

/** Consecutive groups of a newest-first feed; empty groups are left out. */
export function groupByTime(items: readonly FeedItem[], nowMs: number): FeedGroup[] {
  const today = localMidnight(nowMs);
  const yesterday = localMidnight(today - 1);
  const order: FeedGroupLabel[] = ["Now", "Last hour", "Earlier today", "Yesterday", "Older"];
  const byLabel = new Map<FeedGroupLabel, FeedItem[]>();
  for (const item of items) {
    const label = groupLabel(item, nowMs, today, yesterday);
    const list = byLabel.get(label);
    if (list) list.push(item);
    else byLabel.set(label, [item]);
  }
  return order.flatMap((label) => {
    const list = byLabel.get(label);
    return list ? [{ label, items: list }] : [];
  });
}

/**
 * Keys that appeared since the previous render (the "new" pulse). The first render
 * (`prevKeys` null) marks nothing: the initial page load is not news.
 */
export function newKeys(
  prevKeys: ReadonlySet<string> | null,
  items: readonly { key: string }[],
): Set<string> {
  if (prevKeys === null) return new Set();
  return new Set(items.filter((item) => !prevKeys.has(item.key)).map((item) => item.key));
}

/** The track starts inside a held-out span of its camera (or of every camera). */
export function isHeldOut(
  track: Pick<TrackSummary, "cameraId" | "startMs">,
  spans: readonly IdentitySpan[],
): boolean {
  return spans.some(
    (s) =>
      s.heldOut &&
      (s.cameraId === null || s.cameraId === track.cameraId) &&
      track.startMs >= s.startMs &&
      track.startMs < s.endMs,
  );
}

/**
 * The identity a feed row may show. A held-out track without a correction shows none: its
 * effective identity is the model's guess, which the blind review hides (IdentityBlock's rule).
 * While the spans are not loaded (`undefined`) only corrected identities are shown.
 */
export function visibleIdentity(
  track: TrackSummary,
  spans: readonly IdentitySpan[] | undefined,
): TrackSummary["identity"] {
  const identity = track.identity;
  if (identity === null || identity.corrected) return identity;
  if (spans === undefined || isHeldOut(track, spans)) return null;
  return identity;
}

export interface IdentityChipLook {
  text: string;
  color: string;
}

/** The chip of a visible identity: dog colour and name, "Unknown dog", "Not our dog", ... */
export function identityChip(
  identity: NonNullable<TrackSummary["identity"]>,
  dogs: readonly Dog[],
): IdentityChipLook {
  const look = identityLook(identity.status, identity.dogId, dogs);
  return identity.status === "unknown" ? { ...look, text: "Unknown dog" } : look;
}

/**
 * A bark row must stay blind: its episode overlaps a held-out audio label span, or those spans
 * are not loaded yet (`undefined`). Blind rows show no detected kind, kind colour or bark count,
 * and link nowhere (the episode drawer shows the kind and confidence); the barks hub's rule.
 */
export function isBlindBark(item: FeedItem, audioSpans: readonly HeldOutSpan[] | undefined) {
  return item.kind === "bark" && isEpisodeBlind(item.episode, audioSpans);
}

/** The title of a blind bark row's sound (no detected kind). */
export const BLIND_BARK_TITLE = "Bark (blind review)";

/**
 * "Dog A on Garden": the identity (or class) and the camera name. `spans` are the identity
 * spans (held-out tracks hide guesses), `audioSpans` the audio label spans (held-out episodes
 * hide their kind).
 */
export function feedTitle(
  item: FeedItem,
  cameraName: (cameraId: string) => string,
  dogs: readonly Dog[],
  spans: readonly IdentitySpan[] | undefined,
  audioSpans: readonly HeldOutSpan[] | undefined,
): string {
  if (item.kind === "alert") return item.notification.title;
  if (item.kind === "bark") {
    const what = isBlindBark(item, audioSpans)
      ? BLIND_BARK_TITLE
      : BARK_KIND_LABELS[item.episode.kind];
    return `${what} on ${cameraName(item.episode.cameraId)}`;
  }
  const { track } = item;
  const identity = visibleIdentity(track, spans);
  const who =
    identity === null || identity.status === "not_a_dog"
      ? CLASS_LABELS[track.class]
      : identityChip(identity, dogs).text;
  return `${who} on ${cameraName(track.cameraId)}`;
}

/** "Good morning" / "Good afternoon" / "Good evening" by the local hour. */
export function greeting(nowMs: number): string {
  const hour = new Date(nowMs).getHours();
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 18) return "Good afternoon";
  return "Good evening";
}

/** The start of the feed window: 24 h back, rounded down to the minute (a stable query key). */
export const FEED_WINDOW_MS = 24 * HOUR_MS;

export function feedFromMs(nowMs: number): number {
  const from = nowMs - FEED_WINDOW_MS;
  return from - (from % 60_000);
}

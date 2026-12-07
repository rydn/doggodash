// Pure state of the dog tagging queue (/dogs/tag, docs/ui-design.md 4.1): one closed dog track at
// a time; an action tags the whole track (PUT correction) or skips it, and every handled track can
// be undone. The page applies actions optimistically and restores the card when a write fails.
import type {
  Dog,
  TrackCorrectionRequest,
  TrackIdentity,
  TrackSummary,
} from "@doggodash/shared/api";
import type { TagMode } from "./tag-search.js";

/** What one tap does to the current track. */
export type TagAction =
  | { kind: "dog"; dogId: number }
  | { kind: "not_ours" }
  | { kind: "not_a_dog" }
  | { kind: "mixed" }
  | { kind: "skip" };

/** One handled track: undo puts the track back at the front and restores `previous`. */
export interface HandledEntry {
  track: TrackSummary;
  action: TagAction;
  /** The correction the track had before (null: none, so undo deletes the correction). */
  previous: TrackCorrectionRequest | null;
}

export interface QueueState {
  mode: TagMode;
  /** Front = the card on screen. */
  items: TrackSummary[];
  /** Handled tracks, oldest first (the undo stack). */
  handled: HandledEntry[];
  /** Ids that never come back from a reload (handled, or dropped as not taggable here). */
  gone: number[];
  /** Tracks tagged this session (skips excluded). */
  tagged: number;
  /** The cursor of the newest requested page (null: the first page). */
  cursor: string | null;
  /** The next page's cursor; null on the last page or while that page is requested. */
  nextCursor: string | null;
  /** The newest requested page has arrived. */
  loaded: boolean;
}

export type QueueEvent =
  | {
      type: "load";
      cursor: string | null;
      tracks: readonly TrackSummary[];
      nextCursor: string | null;
    }
  | { type: "more" }
  | { type: "act"; action: TagAction; previous: TrackCorrectionRequest | null }
  | { type: "undo"; trackId?: number }
  | { type: "fail"; trackId: number }
  | { type: "drop"; trackId: number };

/** Load the next page when fewer cards than this are left. */
export const REFILL_BELOW = 5;

export function initialQueue(mode: TagMode): QueueState {
  return {
    mode,
    items: [],
    handled: [],
    gone: [],
    tagged: 0,
    cursor: null,
    nextCursor: null,
    loaded: false,
  };
}

/** A track of a loaded page belongs to the queue of `mode` (closed dog tracks only). */
export function queueable(track: TrackSummary, mode: TagMode): boolean {
  if (track.endMs === null || track.class !== "dog") return false;
  if (mode === "unknown") return (track.identity?.status ?? "unknown") === "unknown";
  // "guesses": the matcher's dog guess, not yet confirmed (corrected tracks are done).
  return track.identity?.status === "dog" && !track.identity.corrected;
}

function withoutId<T extends { id: number }>(list: readonly T[], id: number): T[] {
  return list.filter((t) => t.id !== id);
}

export function queueReducer(state: QueueState, event: QueueEvent): QueueState {
  switch (event.type) {
    case "load": {
      const known = new Set([...state.gone, ...state.items.map((t) => t.id)]);
      const fresh = event.tracks.filter((t) => !known.has(t.id) && queueable(t, state.mode));
      const current = event.cursor === state.cursor;
      return {
        ...state,
        items: [...state.items, ...fresh],
        nextCursor: current ? event.nextCursor : state.nextCursor,
        loaded: state.loaded || current,
      };
    }
    case "more":
      if (state.nextCursor === null) return state;
      return { ...state, cursor: state.nextCursor, nextCursor: null, loaded: false };
    case "act": {
      const [track, ...rest] = state.items;
      if (!track) return state;
      return {
        ...state,
        items: rest,
        handled: [...state.handled, { track, action: event.action, previous: event.previous }],
        gone: [...state.gone, track.id],
        tagged: state.tagged + (event.action.kind === "skip" ? 0 : 1),
      };
    }
    case "undo":
    case "fail": {
      const at =
        event.trackId === undefined
          ? state.handled.length - 1
          : state.handled.findIndex((h) => h.track.id === event.trackId);
      const entry = state.handled[at];
      if (!entry) return state;
      return {
        ...state,
        items: [entry.track, ...withoutId(state.items, entry.track.id)],
        handled: state.handled.filter((_, i) => i !== at),
        gone: state.gone.filter((id) => id !== entry.track.id),
        tagged: state.tagged - (entry.action.kind === "skip" ? 0 : 1),
      };
    }
    case "drop":
      return {
        ...state,
        items: withoutId(state.items, event.trackId),
        gone: state.gone.includes(event.trackId) ? state.gone : [...state.gone, event.trackId],
      };
  }
}

/** The request body of an action (null for skip: nothing is written). */
export function correctionFor(action: TagAction): TrackCorrectionRequest | null {
  if (action.kind === "skip") return null;
  if (action.kind === "dog") return { kind: "dog", dogId: action.dogId };
  return { kind: action.kind };
}

/** The correction to restore on undo (null: the track had none, so undo deletes it). */
export function undoEntryFor(
  detail: Pick<TrackIdentity, "correction"> | undefined,
): TrackCorrectionRequest | null {
  const c = detail?.correction;
  if (!c) return null;
  if (c.kind === "dog") return c.dogId === null ? null : { kind: "dog", dogId: c.dogId };
  return { kind: c.kind };
}

export interface Progress {
  tagged: number;
  left: number;
  /** More pages exist (left is a lower bound). */
  more: boolean;
}

export function progress(state: QueueState): Progress {
  return {
    tagged: state.tagged,
    left: state.items.length,
    more: state.nextCursor !== null || !state.loaded,
  };
}

/** "12 tagged this session · 37 left" ("37+ left" while more pages exist). */
export function progressLabel(p: Progress): string {
  return `${p.tagged} tagged this session · ${p.left}${p.more ? "+" : ""} left`;
}

/**
 * The guess to show for a track: only the identity detail's automatic dog result of a track that
 * is neither held out (blind review) nor corrected. Never the list summary.
 */
export function visibleGuess(
  detail: Pick<TrackIdentity, "heldOut" | "correction" | "auto"> | undefined,
): { dogId: number; confidence: number | null } | null {
  if (!detail || detail.heldOut || detail.correction) return null;
  if (detail.auto.status !== "dog" || detail.auto.dogId === null) return null;
  return { dogId: detail.auto.dogId, confidence: detail.auto.confidence };
}

/** The key of a keyboard shortcut, or null. `dogIds` are in key order (index 0 = "1"). */
export function actionForKey(key: string, dogIds: readonly number[]): TagAction | "undo" | null {
  if (/^[1-9]$/.test(key)) {
    const dogId = dogIds[Number(key) - 1];
    return dogId === undefined ? null : { kind: "dog", dogId };
  }
  switch (key.toLowerCase()) {
    case "n":
      return { kind: "not_ours" };
    case "x":
      return { kind: "not_a_dog" };
    case "m":
      return { kind: "mixed" };
    case "s":
    case "arrowright":
      return { kind: "skip" };
    case "z":
    case "backspace":
      return "undo";
    default:
      return null;
  }
}

/** The toast text of a handled action ("Tagged Dog A", "Marked not ours", ...). */
export function actionLabel(
  action: TagAction,
  dogs: ReadonlyMap<number, Pick<Dog, "name">>,
): string {
  switch (action.kind) {
    case "dog":
      return `Tagged ${dogs.get(action.dogId)?.name ?? "the dog"}`;
    case "not_ours":
      return "Marked not ours";
    case "not_a_dog":
      return "Marked not a dog";
    case "mixed":
      return "Marked mixed";
    case "skip":
      return "Skipped";
  }
}

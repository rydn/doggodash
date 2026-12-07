// Pure state of the quick bark review queue (/barks/review, docs/ui-design.md 5.1): one ended,
// unreviewed bark episode at a time; a choice labels the episode (POST /api/audio/labels upserts
// its one label and sets its review) or skips it, and every handled episode can be undone. The
// page applies choices optimistically and restores the card when a write fails. Same shape as
// pages/tag/tag-queue.ts.
import {
  type AudioLabel,
  type AudioLabelCreate,
  type AudioLabelKind,
  BARK_KINDS,
  BARK_PLAY_PREROLL_MS,
  type BarkEpisodeSummary,
  type BarkKind,
} from "@doggodash/shared/api";
import { episodeLabelBody } from "../audio-label/label-math.js";
import { AUDIO_LABEL_NAMES } from "../audio-label/labels.js";
import { isEpisodeHeldOut } from "./held-out.js";

/** What one tap does to the current episode. */
export type BarkChoice = AudioLabelKind | "skip";

/** The label an episode had before a choice (null: none, so undo deletes the new label). */
export type PreviousLabel = Pick<AudioLabel, "id" | "label"> | null;

/** One handled episode: undo puts it back at the front and restores `previous`. */
export interface HandledBark {
  episode: BarkEpisodeSummary;
  choice: BarkChoice;
  previous: PreviousLabel;
}

export interface BarkQueueState {
  /** Front = the card on screen. */
  items: BarkEpisodeSummary[];
  /** Handled episodes, oldest first (the undo stack). */
  handled: HandledBark[];
  /** Ids that never come back from a reload (handled, or dropped). */
  gone: number[];
  /** Episodes labelled this session (skips excluded). */
  reviewed: number;
  /** The cursor of the newest requested page (null: the first page). */
  cursor: string | null;
  /** The next page's cursor; null on the last page or while that page is requested. */
  nextCursor: string | null;
  /** The newest requested page has arrived. */
  loaded: boolean;
}

export type BarkQueueEvent =
  | {
      type: "load";
      cursor: string | null;
      episodes: readonly BarkEpisodeSummary[];
      nextCursor: string | null;
    }
  | { type: "more" }
  | { type: "act"; choice: BarkChoice; previous: PreviousLabel }
  | { type: "undo"; episodeId?: number }
  | { type: "fail"; episodeId: number }
  | { type: "drop"; episodeId: number };

/** Load the next page when fewer cards than this are left. */
export const BARK_REFILL_BELOW = 5;

/** Played after the episode's end when it has no stored clip window. */
export const BARK_CLIP_TAIL_MS = 2_000;

export function initialBarkQueue(): BarkQueueState {
  return {
    items: [],
    handled: [],
    gone: [],
    reviewed: 0,
    cursor: null,
    nextCursor: null,
    loaded: false,
  };
}

/** An episode of a loaded page belongs to the queue: ended, unreviewed and not a duplicate. */
export function barkQueueable(ep: BarkEpisodeSummary): boolean {
  return ep.endMs !== null && ep.duplicateOfId === null && ep.review === "unreviewed";
}

function withoutId<T extends { id: number }>(list: readonly T[], id: number): T[] {
  return list.filter((e) => e.id !== id);
}

export function barkQueueReducer(state: BarkQueueState, event: BarkQueueEvent): BarkQueueState {
  switch (event.type) {
    case "load": {
      const known = new Set([...state.gone, ...state.items.map((e) => e.id)]);
      const fresh = event.episodes.filter((e) => !known.has(e.id) && barkQueueable(e));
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
      const [episode, ...rest] = state.items;
      if (!episode) return state;
      return {
        ...state,
        items: rest,
        handled: [...state.handled, { episode, choice: event.choice, previous: event.previous }],
        gone: [...state.gone, episode.id],
        reviewed: state.reviewed + (event.choice === "skip" ? 0 : 1),
      };
    }
    case "undo":
    case "fail": {
      const at =
        event.episodeId === undefined
          ? state.handled.length - 1
          : state.handled.findIndex((h) => h.episode.id === event.episodeId);
      const entry = state.handled[at];
      if (!entry) return state;
      return {
        ...state,
        items: [entry.episode, ...withoutId(state.items, entry.episode.id)],
        handled: state.handled.filter((_, i) => i !== at),
        gone: state.gone.filter((id) => id !== entry.episode.id),
        reviewed: state.reviewed - (entry.choice === "skip" ? 0 : 1),
      };
    }
    case "drop":
      return {
        ...state,
        items: withoutId(state.items, event.episodeId),
        gone: state.gone.includes(event.episodeId) ? state.gone : [...state.gone, event.episodeId],
      };
  }
}

/** The wall-time window the card plays: the stored clip, else preroll to 2 s after the end. */
export function clipWindow(
  ep: Pick<BarkEpisodeSummary, "startMs" | "endMs" | "clipStartMs" | "clipEndMs">,
): { startMs: number; endMs: number } {
  const startMs = ep.clipStartMs ?? Math.max(0, ep.startMs - BARK_PLAY_PREROLL_MS);
  const endMs = ep.clipEndMs ?? (ep.endMs ?? ep.startMs) + BARK_CLIP_TAIL_MS;
  return { startMs, endMs: Math.max(endMs, startMs + 1) };
}

/** The POST /api/audio/labels body of a choice (null for skip: nothing is written). */
export function labelFor(
  ep: Pick<BarkEpisodeSummary, "id" | "cameraId" | "startMs" | "endMs">,
  choice: BarkChoice,
  nowMs: number,
): AudioLabelCreate | null {
  if (choice === "skip") return null;
  return episodeLabelBody(ep.cameraId, ep, choice, nowMs);
}

/** The label to restore on undo, from the episode detail (null: it had none). */
export function undoFor(detail: { label: Pick<AudioLabel, "id" | "label"> | null } | undefined) {
  const label = detail?.label;
  return label ? { id: label.id, label: label.label } : null;
}

/** The request that reverts a saved label: PATCH back to the previous label, or DELETE it. */
export type UndoRequest =
  | { kind: "patch"; labelId: number; label: AudioLabelKind }
  | { kind: "delete"; labelId: number };

export function undoRequest(previous: PreviousLabel, savedLabelId: number): UndoRequest {
  return previous
    ? { kind: "patch", labelId: previous.id, label: previous.label }
    : { kind: "delete", labelId: savedLabelId };
}

/**
 * The kind buttons in key order (keys 1-4): the detected kind first, then the others. Blind
 * (held-out) cards pass null and get the kinds in their fixed order, revealing nothing.
 */
export function kindOrder(kind: BarkKind | null): BarkKind[] {
  if (kind === null) return [...BARK_KINDS];
  return [kind, ...BARK_KINDS.filter((k) => k !== kind)];
}

/** The choice of a keyboard shortcut, "undo", "play", or null. */
export function choiceForKey(
  key: string,
  kinds: readonly BarkKind[],
): BarkChoice | "undo" | "play" | null {
  if (/^[1-4]$/.test(key)) return kinds[Number(key) - 1] ?? null;
  switch (key.toLowerCase()) {
    case " ":
      return "play";
    case "n":
      return "not_dog";
    case "o":
      return "other_dog";
    case "u":
      return "unsure";
    case "s":
    case "arrowright":
      return "skip";
    case "z":
    case "backspace":
      return "undo";
    default:
      return null;
  }
}

/** The toast text of a handled choice ("Labelled Bark", "Marked not a dog", ...). */
export function choiceLabel(choice: BarkChoice): string {
  switch (choice) {
    case "skip":
      return "Skipped";
    case "not_dog":
      return "Marked not a dog";
    case "other_dog":
      return "Marked other dog";
    case "unsure":
      return "Marked unsure";
    default:
      return `Labelled ${AUDIO_LABEL_NAMES[choice]}`;
  }
}

/**
 * Whether the episode overlaps a held-out labelled span of its camera (blind review): its card
 * then shows no detected kind or confidence, and no "Yes, <kind>" suggestion. The overlap rule
 * lives in held-out.ts (shared with the hub and the home feed).
 */
export const isHeldOut = isEpisodeHeldOut;

export interface BarkProgress {
  reviewed: number;
  left: number;
  /** More pages exist (left is a lower bound). */
  more: boolean;
}

export function barkProgress(state: BarkQueueState): BarkProgress {
  return {
    reviewed: state.reviewed,
    left: state.items.length,
    more: state.nextCursor !== null || !state.loaded,
  };
}

/** "3 reviewed this session · 12 left" ("12+ left" while more pages exist). */
export function barkProgressLabel(p: BarkProgress): string {
  return `${p.reviewed} reviewed this session · ${p.left}${p.more ? "+" : ""} left`;
}

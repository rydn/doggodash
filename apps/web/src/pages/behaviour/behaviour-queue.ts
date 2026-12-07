// Pure state of the behaviour review queue (/behaviour/review, docs/phase6-design.md 3.5): one
// candidate window at a time; a choice saves one user label over the window (POST
// /api/behaviour/labels) or skips it, and every handled window can be undone (DELETE the label it
// saved). Same shape as pages/barks/bark-queue.ts. The server leaves labelled windows out of the
// queue, so a window never has a label to restore on undo.
import {
  BEHAVIOUR_REVIEW_MAX_LIMIT,
  type BehaviourLabelCreate,
  type BehaviourLabelKind,
  type BehaviourReviewItem,
  type BehaviourReviewReason,
  type BehaviourScores,
} from "@doggodash/shared/api";

/** What one tap does to the current window. */
export type BehaviourChoice = BehaviourLabelKind | "skip";

export interface HandledWindow {
  item: BehaviourReviewItem;
  choice: BehaviourChoice;
}

export interface BehaviourQueueState {
  /** Front = the card on screen. */
  items: BehaviourReviewItem[];
  /** Handled windows, oldest first (the undo stack). */
  handled: HandledWindow[];
  /** Window keys that never come back from a reload (handled, or dropped). */
  gone: string[];
  /** Windows labelled this session (skips excluded). */
  labelled: number;
  /** Windows the server still has beyond its last answer. */
  remaining: number;
  /** A first answer has arrived. */
  loaded: boolean;
}

export type BehaviourQueueEvent =
  | { type: "load"; items: readonly BehaviourReviewItem[]; remaining: number }
  | { type: "act"; choice: BehaviourChoice }
  | { type: "undo"; key?: string }
  | { type: "fail"; key: string };

/** Reload the queue when fewer cards than this are left. */
export const BEHAVIOUR_REFILL_BELOW = 5;

/** Choices in key order 1-5, then skip. */
export const BEHAVIOUR_CHOICES: readonly BehaviourLabelKind[] = [
  "eating",
  "digging",
  "toileting",
  "other",
  "not_visible",
];

export const BEHAVIOUR_LABEL_NAMES: Readonly<Record<BehaviourLabelKind, string>> = {
  eating: "Eating",
  digging: "Digging",
  toileting: "Toileting",
  other: "Something else",
  not_visible: "Can't see",
};

export const REVIEW_REASON_LABELS: Readonly<Record<BehaviourReviewReason, string>> = {
  vlm: "Caption suggests it",
  uncertain: "Model unsure",
  random: "Random check",
};

/** One window's identity: a track has at most one window per start. */
export function windowKey(item: Pick<BehaviourReviewItem, "trackId" | "startMs">): string {
  return `${item.trackId}:${item.startMs}`;
}

export function initialBehaviourQueue(): BehaviourQueueState {
  return { items: [], handled: [], gone: [], labelled: 0, remaining: 0, loaded: false };
}

export function behaviourQueueReducer(
  state: BehaviourQueueState,
  event: BehaviourQueueEvent,
): BehaviourQueueState {
  switch (event.type) {
    case "load": {
      const known = new Set([...state.gone, ...state.items.map(windowKey)]);
      const fresh = event.items.filter((item) => !known.has(windowKey(item)));
      return {
        ...state,
        items: [...state.items, ...fresh],
        remaining: event.remaining,
        loaded: true,
      };
    }
    case "act": {
      const [item, ...rest] = state.items;
      if (!item) return state;
      return {
        ...state,
        items: rest,
        handled: [...state.handled, { item, choice: event.choice }],
        gone: [...state.gone, windowKey(item)],
        labelled: state.labelled + (event.choice === "skip" ? 0 : 1),
      };
    }
    case "undo":
    case "fail": {
      const at =
        event.key === undefined
          ? state.handled.length - 1
          : state.handled.findIndex((h) => windowKey(h.item) === event.key);
      const entry = state.handled[at];
      if (!entry) return state;
      const key = windowKey(entry.item);
      return {
        ...state,
        items: [entry.item, ...state.items.filter((i) => windowKey(i) !== key)],
        handled: state.handled.filter((_, i) => i !== at),
        gone: state.gone.filter((k) => k !== key),
        labelled: state.labelled - (entry.choice === "skip" ? 0 : 1),
      };
    }
  }
}

/**
 * How many windows to ask for: the server keeps returning skipped windows (they stay
 * unlabelled), so ask for the skipped ones on top of a page.
 */
export function reviewLimit(state: Pick<BehaviourQueueState, "handled">, page: number): number {
  const skipped = state.handled.filter((h) => h.choice === "skip").length;
  return Math.min(BEHAVIOUR_REVIEW_MAX_LIMIT, page + skipped);
}

/** The POST /api/behaviour/labels body of a choice (null for skip: nothing is written). */
export function labelFor(
  item: Pick<BehaviourReviewItem, "cameraId" | "trackId" | "startMs" | "endMs">,
  choice: BehaviourChoice,
): BehaviourLabelCreate | null {
  if (choice === "skip") return null;
  return {
    cameraId: item.cameraId,
    trackId: item.trackId,
    startMs: item.startMs,
    endMs: Math.max(item.endMs, item.startMs + 1),
    label: choice,
  };
}

/** The choice of a keyboard shortcut, "undo", "play", or null. */
export function choiceForKey(key: string): BehaviourChoice | "undo" | "play" | null {
  if (/^[1-5]$/.test(key)) return BEHAVIOUR_CHOICES[Number(key) - 1] ?? null;
  switch (key.toLowerCase()) {
    case " ":
      return "play";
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

/** The toast text of a handled choice. */
export function choiceLabel(choice: BehaviourChoice): string {
  if (choice === "skip") return "Skipped";
  if (choice === "not_visible") return "Marked can't see";
  return `Labelled ${BEHAVIOUR_LABEL_NAMES[choice].toLowerCase()}`;
}

/**
 * The model's best class and score, or null. Blind (held-out) windows come without scores and
 * must show none: the evaluation runs on them.
 */
export function topScore(
  item: Pick<BehaviourReviewItem, "blind" | "scores">,
): { kind: keyof BehaviourScores; score: number } | null {
  if (item.blind || item.scores === null) return null;
  let best: { kind: keyof BehaviourScores; score: number } | null = null;
  for (const [kind, score] of Object.entries(item.scores) as [keyof BehaviourScores, number][]) {
    if (!best || score > best.score) best = { kind, score };
  }
  return best;
}

/** "3 labelled this session · 12 left" ("12+ left" while the server has more). */
export function behaviourProgressLabel(state: BehaviourQueueState): string {
  return `${state.labelled} labelled this session · ${state.items.length}${state.remaining > 0 ? "+" : ""} left`;
}

/** The review card's stage: 16:9, the video inside it contained (object-fit: contain). */
export const STAGE_ASPECT = 16 / 9;

/**
 * Where a frame-normalised box lies on the stage, in fractions of the stage, for a video of
 * `frameAspect` (videoWidth / videoHeight) contained in a stage of `stageAspect`: a 4:3 camera is
 * pillarboxed (12.5 % bars on a 16:9 stage), a wider one letterboxed. An unknown aspect (metadata
 * not loaded, or 0) counts as the stage's own. Pure.
 */
export function boxOnStage(
  box: { x: number; y: number; w: number; h: number },
  frameAspect: number | null,
  stageAspect: number = STAGE_ASPECT,
): { left: number; top: number; width: number; height: number } {
  const aspect =
    frameAspect !== null && Number.isFinite(frameAspect) && frameAspect > 0
      ? frameAspect
      : stageAspect;
  // The contained video's size as fractions of the stage.
  const vw = aspect < stageAspect ? aspect / stageAspect : 1;
  const vh = aspect > stageAspect ? stageAspect / aspect : 1;
  return {
    left: (1 - vw) / 2 + box.x * vw,
    top: (1 - vh) / 2 + box.y * vh,
    width: box.w * vw,
    height: box.h * vh,
  };
}

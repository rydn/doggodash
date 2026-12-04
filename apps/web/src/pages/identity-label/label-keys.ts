// Pure logic of the crop labelling page (/identity/label): key -> action, focus movement,
// label merging, the undo stack's requests and the session counters. No React, no fetch.
import type {
  Crop,
  CropLabel,
  CropLabelBatch,
  CropLabelRequest,
  Dog,
  IdentityLabel,
  Lighting,
  Posture,
} from "@doggodash/shared/api";

/** The identity a key sets (null identity = clear the identity, keep the posture). */
export interface IdentityChoice {
  identity: IdentityLabel;
  /** Set exactly when identity is "dog". */
  dogId: number | null;
}

export type Direction = "left" | "right" | "up" | "down";

export type KeyAction =
  | { type: "move"; direction: Direction }
  | { type: "identity"; choice: IdentityChoice; wholeTrack: boolean }
  | { type: "posture"; posture: Posture }
  | { type: "clear" }
  | { type: "undo" }
  | { type: "nextPage" }
  | { type: "help" }
  | { type: "closeHelp" };

/** The parts of a keydown the page passes in (code makes Shift+digit layout independent). */
export interface KeyInput {
  key: string;
  code?: string;
  shiftKey?: boolean;
}

export const POSTURE_KEYS: Readonly<Record<string, Posture>> = {
  y: "lying",
  s: "sitting",
  t: "standing",
  o: "other",
};

const MOVE_KEYS: Readonly<Record<string, Direction>> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
  h: "left",
  l: "right",
  k: "up",
  j: "down",
};

/** The digit of a key press (0-9) or null; Shift+1 gives "!" on most layouts, so code wins. */
export function digitOf(input: KeyInput): number | null {
  const fromCode = /^(?:Digit|Numpad)(\d)$/.exec(input.code ?? "");
  if (fromCode) return Number(fromCode[1]);
  return /^\d$/.test(input.key) ? Number(input.key) : null;
}

/**
 * The action of one key press, or null for keys the page does not use. `dogs` are the keyed
 * dogs (index 0 = key 1, see keyedDogs); a digit without a dog does nothing.
 */
export function keyAction(input: KeyInput, dogs: readonly Dog[]): KeyAction | null {
  const key = input.key.length === 1 ? input.key.toLowerCase() : input.key;
  const shift = input.shiftKey === true;
  const digit = digitOf(input);
  if (digit !== null) {
    if (digit === 0) {
      return { type: "identity", choice: { identity: "not_ours", dogId: null }, wholeTrack: shift };
    }
    const dog = dogs[digit - 1];
    return dog
      ? { type: "identity", choice: { identity: "dog", dogId: dog.id }, wholeTrack: shift }
      : null;
  }
  if (input.key === "?") return { type: "help" };
  if (key === "Escape") return { type: "closeHelp" };
  const move = MOVE_KEYS[key];
  if (move) return { type: "move", direction: move };
  if (shift) return null;
  if (key === "u")
    return { type: "identity", choice: { identity: "unsure", dogId: null }, wholeTrack: false };
  if (key === "b") {
    return { type: "identity", choice: { identity: "bad_crop", dogId: null }, wholeTrack: false };
  }
  const posture = POSTURE_KEYS[key];
  if (posture) return { type: "posture", posture };
  if (key === "Backspace" || key === "Delete") return { type: "clear" };
  if (key === "z") return { type: "undo" };
  if (key === "Enter") return { type: "nextPage" };
  return null;
}

/** The focus after a move in a grid of `count` tiles with `columns` per row (clamped). */
export function moveFocus(
  focus: number,
  count: number,
  columns: number,
  direction: Direction,
): number {
  if (count <= 0) return 0;
  const cols = Math.max(1, Math.floor(columns));
  const current = Math.min(Math.max(focus, 0), count - 1);
  const delta =
    direction === "left" ? -1 : direction === "right" ? 1 : direction === "up" ? -cols : cols;
  const next = current + delta;
  return next < 0 || next >= count ? current : next;
}

/** The label after setting the identity (posture kept). */
export function withIdentity(current: CropLabel | null, choice: IdentityChoice): CropLabel {
  return { identity: choice.identity, dogId: choice.dogId, posture: current?.posture ?? null };
}

/** The label after setting (or toggling off, when it is already set) the posture. */
export function withPosture(current: CropLabel | null, posture: Posture): CropLabel | null {
  const next: CropLabel = {
    identity: current?.identity ?? null,
    dogId: current?.dogId ?? null,
    posture: current?.posture === posture ? null : posture,
  };
  return next.identity === null && next.posture === null ? null : next;
}

/** The PUT body that writes `label` exactly (a null label is a DELETE, not a PUT). */
export function labelRequest(label: CropLabel): CropLabelRequest {
  return label.identity === "dog"
    ? { identity: "dog", dogId: label.dogId, posture: label.posture }
    : { identity: label.identity, posture: label.posture };
}

/** One labelling change, kept to undo it: the crops' labels before the change. */
export interface UndoEntry {
  previous: readonly { embeddingId: number; label: CropLabel | null }[];
}

export const UNDO_LIMIT = 100;

export function pushUndo(stack: readonly UndoEntry[], entry: UndoEntry): UndoEntry[] {
  return [...stack, entry].slice(-UNDO_LIMIT);
}

/** The batch that restores an undo entry (a null label clears identity and posture). */
export function undoBatch(entry: UndoEntry): CropLabelBatch {
  return {
    items: entry.previous.map(({ embeddingId, label }) =>
      label?.identity === "dog"
        ? { embeddingId, identity: "dog", dogId: label.dogId, posture: label.posture }
        : { embeddingId, identity: label?.identity ?? null, posture: label?.posture ?? null },
    ),
  };
}

/** True when every labellable visible crop has an identity label (Enter may page on). */
export function allLabelled(crops: readonly Crop[]): boolean {
  return crops.every((crop) => crop.heldOut || crop.label?.identity != null);
}

/** The tiles with one crop's label replaced. */
export function setCropLabel(
  crops: readonly Crop[],
  embeddingId: number,
  label: CropLabel | null,
): Crop[] {
  return crops.map((crop) => (crop.embeddingId === embeddingId ? { ...crop, label } : crop));
}

/**
 * A refetched page merged into the visible tiles: the tiles stay (a label must not make its
 * crop vanish from an "unlabelled" page mid-session) and keep their local labels; the guess,
 * image and held-out flags come from the server.
 */
export function mergePage(visible: readonly Crop[], fresh: readonly Crop[]): Crop[] {
  const byId = new Map(fresh.map((crop) => [crop.embeddingId, crop]));
  return visible.map((crop) => {
    const next = byId.get(crop.embeddingId);
    return next
      ? { ...crop, prediction: next.prediction, hasImage: next.hasImage, heldOut: next.heldOut }
      : crop;
  });
}

/** "dog id" or "not_ours": the gallery classes a session label counts towards. */
export type SessionClass = number | "not_ours";

/** What this session labelled, per crop (the last label wins; undo and clear remove it). */
export type SessionLabels = ReadonlyMap<number, { cls: SessionClass; lighting: Lighting }>;

/** The session map after a crop's label changed to `label`. */
export function recordSession(
  session: SessionLabels,
  embeddingId: number,
  lighting: Lighting,
  label: CropLabel | null,
): SessionLabels {
  const next = new Map(session);
  if (label?.identity === "dog" && label.dogId !== null) {
    next.set(embeddingId, { cls: label.dogId, lighting });
  } else if (label?.identity === "not_ours") {
    next.set(embeddingId, { cls: "not_ours", lighting });
  } else {
    next.delete(embeddingId);
  }
  return next;
}

export type LightingCounts = Record<Lighting, number>;

/** Session counts per class and lighting. */
export function sessionCounts(session: SessionLabels): Map<SessionClass, LightingCounts> {
  const counts = new Map<SessionClass, LightingCounts>();
  for (const { cls, lighting } of session.values()) {
    const row = counts.get(cls) ?? { day: 0, ir: 0 };
    row[lighting] += 1;
    counts.set(cls, row);
  }
  return counts;
}

/** Progress of a gallery count toward minGallery, 0..1. */
export function galleryProgress(count: number, minGallery: number): number {
  if (minGallery <= 0) return 1;
  return Math.min(1, Math.max(0, count) / minGallery);
}

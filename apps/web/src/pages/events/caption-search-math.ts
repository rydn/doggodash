// Captions tab of the events page (docs/summaries-design.md 2.4): pure helpers for the search
// results. Highlighting splits a caption into plain and matched runs over the same token rule the
// server searches with (captionSearchTokens); it never builds HTML, so a caption is always text.
import {
  type CaptionHit,
  captionSearchTokens,
  type VlmBehaviour,
  type VlmSubjectKind,
} from "@doggodash/shared/api";
import { captionSourceLabel } from "../../components/captions/caption-math.js";
import { relativeTime } from "../../components/ui/time.js";

/** One run of a caption: matched runs render in <mark>. */
export interface CaptionSegment {
  text: string;
  match: boolean;
}

/** NFKC, lower case and without diacritics (the index uses remove_diacritics 2). */
function fold(value: string): string {
  return value.normalize("NFKC").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

/**
 * The caption split into runs, a whole word marked when it starts with one of the query's tokens
 * (the server matches each token as an FTS prefix term). Adjacent runs of the same kind are joined
 * and the runs always concatenate back to `text`. No tokens: one plain run.
 */
export function highlightCaption(text: string, query: string): CaptionSegment[] {
  const tokens = captionSearchTokens(query).map(fold);
  if (tokens.length === 0 || text === "") return text === "" ? [] : [{ text, match: false }];
  const out: CaptionSegment[] = [];
  const push = (part: string, match: boolean) => {
    if (part === "") return;
    const last = out[out.length - 1];
    if (last && last.match === match) last.text += part;
    else out.push({ text: part, match });
  };
  let at = 0;
  for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = m[0];
    const start = m.index;
    const folded = fold(word);
    if (!tokens.some((t) => folded.startsWith(t))) continue;
    push(text.slice(at, start), false);
    push(word, true);
    at = start + word.length;
  }
  push(text.slice(at), false);
  return out;
}

/** Newest first; repeated rows (a page boundary moving during a refetch) are dropped. */
export function flattenCaptionPages(
  pages: readonly { items: readonly CaptionHit[] }[],
): CaptionHit[] {
  const seen = new Set<number>();
  const out: CaptionHit[] = [];
  for (const page of pages) {
    for (const hit of page.items) {
      if (seen.has(hit.id)) continue;
      seen.add(hit.id);
      out.push(hit);
    }
  }
  return out;
}

export const SUBJECT_LABELS: Record<VlmSubjectKind, string> = {
  track: "Dog event",
  bark: "Bark",
};

/** Kind filter chips: "Dog events" and "Barks" (no chip pressed = all). */
export const SUBJECT_CHIP_LABELS: Record<VlmSubjectKind, string> = {
  track: "Dog events",
  bark: "Barks",
};

export const BEHAVIOUR_LABELS: Record<VlmBehaviour, string> = {
  eating: "Eating",
  digging: "Digging",
  toileting: "Toileting",
  drinking: "Drinking",
  playing: "Playing",
  sleeping: "Sleeping",
};

// Who wrote the caption (local VLM or Google Gemini): the label moved to components/captions/caption-math.ts (every caption surface uses it).
export { captionSourceLabel, PROVIDER_LABELS } from "../../components/captions/caption-math.js";

/** "Local · qwen3-vl-2b, prompt v3, 2 h ago": the row's provenance line. */
export function captionMetaText(
  hit: Pick<CaptionHit, "model" | "provider" | "promptVersion" | "createdMs">,
  nowMs: number,
): string {
  return `${captionSourceLabel(hit)}, prompt v${hit.promptVersion}, ${relativeTime(hit.createdMs, nowMs)}`;
}

/** What the empty Captions tab says, from whether captions exist at all and the VLM state. */
export type CaptionsEmpty = "nothing_matches" | "vlm_off" | "none_yet";

export function captionsEmptyKind(opts: {
  /** The search or a filter narrows the list. */
  filtered: boolean;
  /** Some visible caption exists (null: not known yet). */
  anyCaptions: boolean | null;
  /** The VLM status state ("off", "no_model", ...); null when unknown. */
  vlmState: string | null;
}): CaptionsEmpty {
  if (opts.filtered && opts.anyCaptions !== false) return "nothing_matches";
  return opts.vlmState === "off" || opts.vlmState === "no_model" ? "vlm_off" : "none_yet";
}

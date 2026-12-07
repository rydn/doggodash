// Pure rules of the VLM captions in the web app (phase 6). A caption is a note: it never filters,
// hides or reorders an event or a bark. It is hidden only where a blind review needs it hidden:
// a track overlapping a held-out identity span (the behaviour evaluation runs there) and a bark
// episode in a held-out audio label span (pages/barks/held-out.ts); while the spans are not known
// yet, it stays hidden so nothing leaks.
import type {
  CaptionProvider,
  CaptionResult,
  IdentitySpan,
  VlmJob,
  VlmSubjectKind,
} from "@doggodash/shared/api";

export type HeldOutIdentitySpan = Pick<IdentitySpan, "cameraId" | "startMs" | "endMs" | "heldOut">;

/**
 * The track overlaps a held-out identity span of its camera (or of every camera), the same
 * overlap rule the server applies to behaviour guesses; an open track runs to +infinity.
 * `undefined` spans (still loading) count as held out.
 */
export function isTrackCaptionBlind(
  track: { cameraId: string; startMs: number; endMs: number | null },
  spans: readonly HeldOutIdentitySpan[] | undefined,
): boolean {
  if (spans === undefined) return true;
  const fromMs = track.startMs;
  const toMs = Math.max(track.endMs ?? Number.POSITIVE_INFINITY, fromMs + 1);
  return spans.some(
    (s) =>
      s.heldOut &&
      (s.cameraId === null || s.cameraId === track.cameraId) &&
      s.startMs < toMs &&
      s.endMs > fromMs,
  );
}

/** A job still on its way: the caption query polls while one is. */
export function jobPending(job: VlmJob | null | undefined): boolean {
  return job?.state === "queued" || job?.state === "running";
}

/** How often a subject with a pending job is asked again. */
export const CAPTION_POLL_MS = 15_000;

/** The line shown under a caption block when there is no caption (or a newer one is coming). */
export function captionJobText(result: CaptionResult | undefined): string | null {
  const job = result?.job;
  if (!job) return result?.caption ? null : "No caption.";
  switch (job.state) {
    case "queued":
      return result?.caption ? "A new caption is queued." : "Caption queued.";
    case "running":
      return "Caption being written…";
    case "failed":
      return result?.caption
        ? null
        : `No caption: it failed${job.reason ? ` (${job.reason})` : ""}.`;
    case "skipped":
      return result?.caption ? null : `No caption: skipped${job.reason ? ` (${job.reason})` : ""}.`;
    case "done":
      return result?.caption ? null : "No caption.";
  }
}

export function captionSubject(kind: VlmSubjectKind, id: number): string {
  return `${kind}:${id}`;
}

/** Short provider names shown next to every caption. */
export const PROVIDER_LABELS: Readonly<Record<CaptionProvider, string>> = {
  local: "Local",
  gemini: "Gemini",
};

/**
 * "Local · qwen3-vl-2b-instruct-q4_k_m" or "Gemini · gemini-3.5-flash-lite": who wrote a caption,
 * shown next to every caption (drawer block, feed line, captions tab, health row).
 */
export function captionSourceLabel(source: { provider: CaptionProvider; model: string }): string {
  return `${PROVIDER_LABELS[source.provider]} · ${source.model}`;
}

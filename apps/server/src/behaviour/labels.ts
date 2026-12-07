// Behaviour labels as window truth (phase 6, docs/phase6-design.md s3.3/s4.6). The user's labels
// (behaviour_labels, source "user") are the truth: a window takes the label covering its middle
// on its camera (a label of the window's track, or a whole-frame label without a track; the
// newest one wins). VLM captions give weak labels (source "vlm") for a track's slow windows when
// one of the head's behaviours scored at least weakLabelMinScore; a user label always wins.
// Labels are CRUD'd by the routes through queries.ts.
import { behaviourLabels, captions } from "@doggodash/db";
import { BEHAVIOURS, type Behaviour, type BehaviourLabelKind } from "@doggodash/shared";
import { and, desc, eq, gt, isNull, lt, or } from "drizzle-orm";
import type { Conn } from "../activity/derive.js";
import type { BehaviourWindowData } from "./windows.js";

/** A window whose mean speed is below this is "slow" (weak labels only go to slow windows). */
export const SLOW_BL_S = 0.5;

export interface LabelSpan {
  startMs: number;
  endMs: number;
  label: BehaviourLabelKind;
}

/** The user's labels that can apply to a track's windows in [fromMs, toMs), newest first. */
export function trackLabelSpans(
  conn: Conn,
  track: { id: number; cameraId: string },
  fromMs: number,
  toMs: number,
): LabelSpan[] {
  const l = behaviourLabels;
  return conn
    .select({ startMs: l.startMs, endMs: l.endMs, label: l.label })
    .from(l)
    .where(
      and(
        eq(l.cameraId, track.cameraId),
        or(isNull(l.trackId), eq(l.trackId, track.id)),
        lt(l.startMs, toMs),
        gt(l.endMs, fromMs),
      ),
    )
    .orderBy(desc(l.updatedMs), desc(l.id))
    .all();
}

/** The label covering the window's middle, or null. */
export function labelOfWindow(
  spans: readonly LabelSpan[],
  w: Pick<BehaviourWindowData, "startMs" | "endMs">,
): BehaviourLabelKind | null {
  const mid = (w.startMs + w.endMs) / 2;
  return spans.find((s) => s.startMs <= mid && mid < s.endMs)?.label ?? null;
}

/** The behaviour a track's caption claims (best score >= minScore), or null. */
export function weakBehaviourOfTrack(
  conn: Conn,
  trackId: number,
  minScore: number,
): Behaviour | null {
  const row = conn
    .select({ behaviours: captions.behaviours })
    .from(captions)
    .where(and(eq(captions.subjectKind, "track"), eq(captions.subjectId, trackId)))
    .get();
  if (!row) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.behaviours);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  let best: Behaviour | null = null;
  let bestScore = minScore;
  for (const kind of BEHAVIOURS) {
    const v = (parsed as Record<string, unknown>)[kind];
    if (typeof v === "number" && Number.isFinite(v) && v >= bestScore) {
      best = kind;
      bestScore = v;
    }
  }
  return best;
}

/** True when the window's mean speed (kinematics[0]) is below SLOW_BL_S. */
export function isSlowWindow(w: Pick<BehaviourWindowData, "steps">): boolean {
  if (w.steps.length === 0) return false;
  const mean = w.steps.reduce((sum, s) => sum + (s.kinematics[0] ?? 0), 0) / w.steps.length;
  return mean < SLOW_BL_S;
}

/** The caption of a track (for the review card), or null. */
export function trackCaption(conn: Conn, trackId: number): string | null {
  return (
    conn
      .select({ text: captions.text })
      .from(captions)
      .where(and(eq(captions.subjectKind, "track"), eq(captions.subjectId, trackId)))
      .get()?.text ?? null
  );
}

// Behaviour segments (phase 6, docs/phase6-design.md s3.3): hysteresis over a track's scored
// windows. A segment of a kind starts once `enterWindows` consecutive windows (1 s apart) score
// at least `enterScore` for it, and lasts until the first window below `leaveScore` (or a gap in
// the windows). Re-derived per track whenever its windows change; only windows of the current
// head count. The dog is the track's effective dog, moved on identity changes.
import { behaviourSegments, behaviourWindows } from "@doggodash/db";
import { BEHAVIOURS, type Behaviour, type BehaviourSettings } from "@doggodash/shared";
import { and, asc, eq } from "drizzle-orm";
import { type Conn, effectiveDog, loadTrack } from "../activity/derive.js";
import { WINDOW_SLIDE_MS } from "./windows.js";

export interface ScoredWindow {
  startMs: number;
  endMs: number;
  scores: Partial<Record<string, number>>;
}

export interface DerivedSegment {
  kind: Behaviour;
  startMs: number;
  endMs: number;
  confidence: number;
}

export type HysteresisSettings = Pick<
  BehaviourSettings,
  "enterScore" | "enterWindows" | "leaveScore"
>;

const prob = (w: ScoredWindow, kind: string) => {
  const v = w.scores[kind];
  return typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
};

/** Segments of every behaviour over the windows (any order), by kind then start. */
export function deriveSegments(
  windowsIn: readonly ScoredWindow[],
  s: HysteresisSettings,
): DerivedSegment[] {
  const windows = [...windowsIn].sort((a, b) => a.startMs - b.startMs);
  const out: DerivedSegment[] = [];
  const enterWindows = Math.max(1, s.enterWindows);
  for (const kind of BEHAVIOURS) {
    let seg: ScoredWindow[] | null = null;
    let run: ScoredWindow[] = [];
    const close = () => {
      if (seg && seg.length > 0) {
        const first = seg[0] as ScoredWindow;
        const last = seg[seg.length - 1] as ScoredWindow;
        const mean = seg.reduce((sum, w) => sum + prob(w, kind), 0) / seg.length;
        out.push({
          kind,
          startMs: first.startMs,
          endMs: Math.max(first.startMs, last.endMs),
          confidence: Math.min(1, Math.max(0, mean)),
        });
      }
      seg = null;
    };
    let prev: ScoredWindow | null = null;
    for (const w of windows) {
      if (prev !== null && w.startMs - prev.startMs > WINDOW_SLIDE_MS) {
        close();
        run = [];
      }
      prev = w;
      const p = prob(w, kind);
      if (seg !== null) {
        if (p >= s.leaveScore) {
          (seg as ScoredWindow[]).push(w);
          continue;
        }
        close();
      }
      if (p >= s.enterScore) {
        run.push(w);
        if (run.length >= enterWindows) {
          seg = run;
          run = [];
        }
      } else {
        run = [];
      }
    }
    close();
  }
  return out;
}

/** Parse a stored scores JSON ({class: probability}); {} when unreadable. */
export function parseScores(json: string): Partial<Record<string, number>> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Partial<Record<string, number>> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** The track's windows scored by `headSha`, by start. */
export function trackWindows(conn: Conn, trackId: number, headSha: string): ScoredWindow[] {
  return conn
    .select({
      startMs: behaviourWindows.startMs,
      endMs: behaviourWindows.endMs,
      scores: behaviourWindows.scores,
    })
    .from(behaviourWindows)
    .where(and(eq(behaviourWindows.trackId, trackId), eq(behaviourWindows.headSha, headSha)))
    .orderBy(asc(behaviourWindows.startMs))
    .all()
    .map((r) => ({ startMs: r.startMs, endMs: r.endMs, scores: parseScores(r.scores) }));
}

/**
 * Replace the track's segments with those of its `headSha` windows. Returns false for an
 * unknown track.
 */
export function replaceBehaviourSegments(
  conn: Conn,
  trackId: number,
  headSha: string,
  s: HysteresisSettings,
): boolean {
  const track = loadTrack(conn, trackId);
  if (!track) return false;
  const segments = deriveSegments(trackWindows(conn, trackId, headSha), s);
  conn.delete(behaviourSegments).where(eq(behaviourSegments.trackId, trackId)).run();
  if (segments.length === 0) return true;
  const dogId = effectiveDog(conn, trackId);
  conn
    .insert(behaviourSegments)
    .values(
      segments.map((g) => ({
        trackId,
        dogId,
        cameraId: track.cameraId,
        kind: g.kind,
        startMs: g.startMs,
        endMs: g.endMs,
        confidence: g.confidence,
        headSha,
      })),
    )
    .onConflictDoNothing()
    .run();
  return true;
}

/** The track's effective identity changed: its segments follow the dog. */
export function moveBehaviourSegments(conn: Conn, trackId: number, dogId: number | null): void {
  conn.update(behaviourSegments).set({ dogId }).where(eq(behaviourSegments.trackId, trackId)).run();
}

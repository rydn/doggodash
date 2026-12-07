// Behaviour window assembly (phase 6, docs/phase6-design.md s3.1/s3.3). Pure: the scorer, the
// export and the evaluation all build windows here, so what the head is trained on is exactly
// what it scores (tools/behaviour-head, blackboard "behaviour-head").
//
// A window is `windowSteps` steps at `stepHz` (default 6 at 2 Hz = 3 s), starting on a multiple of
// WINDOW_SLIDE_MS (1 s) so a track's windows are stable keys (track, startMs). Step i takes the
// track's sample nearest to the middle of [start + i*period, start + (i+1)*period). A window
// counts when at least windowSteps - 1 steps have a sample and no two consecutive present steps
// are more than period + GAP_TOLERANCE_MS apart (one missing step at most). Only PRESENT steps
// are carried (the head runs its GRU over them; a missing step is not a zero step).
//
// Step features (the trainer's STEP): the vector, the pose normalised to the sample's BOX
// ((kx - x) / w, (ky - y) / h, clamped to 0..1; score as is) or null, and 8 kinematics:
// [speed (BL/s), box aspect w/h, delta-y of the box centre to the previous present step of the
// window (frame-normalised, 0 for the first), box height change h/prev h - 1 (0 for the first),
// posture lying, sitting, standing, other (zeros without a posture)].
import { BEHAVIOUR_KINEMATICS, POSE_KEYPOINTS } from "@doggodash/shared/daemon";
import { type KinSample, sampleSpeeds } from "../activity/kinematics.js";
import type { Keypoint } from "./codec.js";

export const WINDOW_SLIDE_MS = 1000;
/** Extra time beyond one step period allowed between consecutive present steps. */
export const GAP_TOLERANCE_MS = 750;
export const DEFAULT_WINDOW_STEPS = 6;
export const DEFAULT_STEP_HZ = 2;

export interface WindowShape {
  windowSteps: number;
  stepHz: number;
}

export const DEFAULT_WINDOW_SHAPE: WindowShape = {
  windowSteps: DEFAULT_WINDOW_STEPS,
  stepHz: DEFAULT_STEP_HZ,
};

const POSTURE_KEYS = ["lying", "sitting", "standing", "other"] as const;

/** One stored behaviour sample of a track. */
export interface BehaviourSampleRow {
  tsMs: number;
  /** Box normalised to the frame (top-left corner). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** BL/s, or null (then derived from the neighbouring samples' boxes). */
  speed: number | null;
  stationary: boolean;
  posture: Partial<Record<(typeof POSTURE_KEYS)[number], number>> | null;
  vector: Float32Array;
  /** Keypoints normalised to the FRAME, or null. */
  pose: Keypoint[] | null;
}

export interface WindowStep {
  tMs: number;
  vector: Float32Array;
  /** Keypoints normalised to the sample's box, or null. */
  pose: Keypoint[] | null;
  kinematics: number[];
}

export interface BehaviourWindowData {
  startMs: number;
  endMs: number;
  steps: WindowStep[];
}

export function periodMs(shape: WindowShape): number {
  return 1000 / shape.stepHz;
}

export function windowLengthMs(shape: WindowShape): number {
  return Math.round(shape.windowSteps * periodMs(shape));
}

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
const finite = (v: number) => (Number.isFinite(v) ? v : 0);

/** The pose normalised to the sample's box (null without a pose or with an empty box). */
export function boxPose(sample: Pick<BehaviourSampleRow, "x" | "y" | "w" | "h" | "pose">) {
  const { pose, x, y, w, h } = sample;
  if (pose === null || pose.length !== POSE_KEYPOINTS || !(w > 0) || !(h > 0)) return null;
  return pose.map(
    ([kx, ky, score]): Keypoint => [clamp01((kx - x) / w), clamp01((ky - y) / h), clamp01(score)],
  );
}

function postureValues(posture: BehaviourSampleRow["posture"]): number[] {
  return POSTURE_KEYS.map((k) => clamp01(posture?.[k] ?? 0));
}

/** The 8 kinematics of `cur` (`prev`: the previous present step of the window, if any). */
export function stepKinematics(
  cur: BehaviourSampleRow,
  speed: number,
  prev: BehaviourSampleRow | null,
): number[] {
  const out = [
    finite(Math.max(0, speed)),
    cur.h > 0 ? finite(cur.w / cur.h) : 0,
    prev ? finite(cur.y + cur.h / 2 - (prev.y + prev.h / 2)) : 0,
    prev && prev.h > 0 ? finite(cur.h / prev.h - 1) : 0,
    ...postureValues(cur.posture),
  ];
  return out.slice(0, BEHAVIOUR_KINEMATICS);
}

/** Index of the first sample with tsMs >= t (samples sorted by tsMs). */
function lowerBound(samples: readonly BehaviourSampleRow[], t: number): number {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((samples[mid] as BehaviourSampleRow).tsMs < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface AssembleOptions {
  /** Only windows starting at or after this. */
  fromMs?: number;
  /** Only windows ending at or before this. */
  toMs?: number;
}

/**
 * Every valid window of one track's samples, by ascending start. The samples need not be sorted.
 */
export function assembleWindows(
  samplesIn: readonly BehaviourSampleRow[],
  shape: WindowShape = DEFAULT_WINDOW_SHAPE,
  options: AssembleOptions = {},
): BehaviourWindowData[] {
  if (samplesIn.length === 0 || shape.windowSteps < 1 || !(shape.stepHz > 0)) return [];
  const samples = [...samplesIn].sort((a, b) => a.tsMs - b.tsMs);
  const speeds = sampleSpeeds(
    samples.map(
      (s): KinSample => ({
        tsMs: s.tsMs,
        x: s.x,
        y: s.y,
        w: s.w,
        h: s.h,
        stationary: s.stationary,
        speed: s.speed,
      }),
    ),
  );
  const speedOf = new Map<BehaviourSampleRow, number>();
  for (const [i, s] of samples.entries()) speedOf.set(s, speeds[i] ?? 0);
  const period = periodMs(shape);
  const length = windowLengthMs(shape);
  const minSteps = Math.max(1, shape.windowSteps - 1);
  const maxGap = period + GAP_TOLERANCE_MS;

  const starts = new Set<number>();
  for (const s of samples) {
    const last = Math.floor(s.tsMs / WINDOW_SLIDE_MS) * WINDOW_SLIDE_MS;
    for (let start = last; start > s.tsMs - length; start -= WINDOW_SLIDE_MS) starts.add(start);
  }
  const out: BehaviourWindowData[] = [];
  for (const startMs of [...starts].sort((a, b) => a - b)) {
    const endMs = startMs + length;
    if (options.fromMs !== undefined && startMs < options.fromMs) continue;
    if (options.toMs !== undefined && endMs > options.toMs) continue;
    const chosen: BehaviourSampleRow[] = [];
    for (let i = 0; i < shape.windowSteps; i++) {
      const a = startMs + i * period;
      const b = startMs + (i + 1) * period;
      const mid = (a + b) / 2;
      let best: BehaviourSampleRow | null = null;
      for (let k = lowerBound(samples, a); k < samples.length; k++) {
        const s = samples[k] as BehaviourSampleRow;
        if (s.tsMs >= b) break;
        if (best === null || Math.abs(s.tsMs - mid) < Math.abs(best.tsMs - mid)) best = s;
      }
      if (best !== null) chosen.push(best);
    }
    if (chosen.length < minSteps) continue;
    let ok = true;
    for (let i = 1; i < chosen.length; i++) {
      if (
        (chosen[i] as BehaviourSampleRow).tsMs - (chosen[i - 1] as BehaviourSampleRow).tsMs >
        maxGap
      ) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    out.push({
      startMs,
      endMs,
      steps: chosen.map((s, i) => ({
        tMs: s.tsMs,
        vector: s.vector,
        pose: boxPose(s),
        kinematics: stepKinematics(s, speedOf.get(s) ?? 0, i > 0 ? (chosen[i - 1] ?? null) : null),
      })),
    });
  }
  return out;
}

/** The window id of the protocol ("<trackId>:<startMs>"). */
export function windowId(trackId: number, startMs: number): string {
  return `${trackId}:${startMs}`;
}

export function parseWindowId(id: string): { trackId: number; startMs: number } | null {
  const m = /^(\d+):(\d+)$/.exec(id);
  if (!m) return null;
  return { trackId: Number(m[1]), startMs: Number(m[2]) };
}

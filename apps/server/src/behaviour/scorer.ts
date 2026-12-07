// Behaviour scoring (phase 6, docs/phase6-design.md s3.2/s3.3). Node assembles windows from the
// stored behaviour samples (windows.ts) and has the daemon's head score them through
// `behaviour.score` / `behaviour.result`. One code path serves live scoring, the backfill after a
// new head (every stored sample is either within sampleRetentionDays or inside a label span, so
// re-scoring every window not scored by the current head covers both) and the held-out
// evaluation. One request in flight, at most MAX_BEHAVIOUR_WINDOWS windows each and
// REQUESTS_PER_TICK requests per tick (10 s). Results replace the window rows and re-derive the
// track's segments. Never on the ingest path: a failure here only delays behaviours.
import { randomUUID } from "node:crypto";
import { behaviourSamples, behaviourWindows, type DbHandle, tracks } from "@doggodash/db";
import type { BehaviourSettings } from "@doggodash/shared";
import {
  type BehaviourHeadInfo,
  type BehaviourResult,
  type BehaviourScore,
  type BehaviourWindow,
  MAX_BEHAVIOUR_WINDOWS,
} from "@doggodash/shared/daemon";
import { and, eq, sql } from "drizzle-orm";
import type { Logger } from "../log.js";
import { f32Base64 } from "./codec.js";
import { trackSamplesForWindows } from "./queries.js";
import { replaceBehaviourSegments } from "./segments.js";
import {
  assembleWindows,
  type BehaviourWindowData,
  parseWindowId,
  type WindowShape,
  windowId,
  windowLengthMs,
} from "./windows.js";

export const SCORE_TICK_MS = 10_000;
export const REQUESTS_PER_TICK = 4;
/** A request without an answer this long is dropped (its windows are found again). */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Windows of an open track are scored once they ended this long ago (late samples). */
export const SETTLE_MS = 5_000;
/** Windows queued at most (refilled every tick). */
export const QUEUE_TARGET = REQUESTS_PER_TICK * MAX_BEHAVIOUR_WINDOWS;
const RATE_WINDOW_MS = 10 * 60_000;
const REJECTED_MAX = 10_000;

export type Send = (message: { type: "behaviour.score" } & BehaviourScore) => boolean;

export interface ScorerDeps {
  db: DbHandle;
  log: Logger;
  now(): number;
  settings(): BehaviourSettings;
  /** A track's segments were re-derived. */
  onSegments(trackId: number): void;
}

interface QueuedWindow {
  trackId: number;
  window: BehaviourWindowData;
}

interface InFlight {
  requestId: string;
  items: Map<string, QueuedWindow>;
  sentMs: number;
}

export interface ScorerStats {
  backlog: number;
  windowsPerMin: number;
  /** The daemon's last non-ok answer (status and reason), null after an ok. */
  lastRefusal: { status: string; reason: string | null } | null;
}

/** The protocol window of assembled steps (present steps only). */
export function protocolWindow(trackId: number, w: BehaviourWindowData): BehaviourWindow {
  return {
    windowId: windowId(trackId, w.startMs),
    steps: w.steps.map((s) => ({
      vector: f32Base64(s.vector),
      keypoints: s.pose,
      kinematics: s.kinematics,
    })),
  };
}

/** Scores as {class: probability} in the head's class order. */
export function scoresObject(classes: readonly string[], scores: readonly number[]) {
  const out: Record<string, number> = {};
  classes.forEach((c, i) => {
    const v = scores[i];
    out[c] = typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  });
  return out;
}

export class BehaviourScorer {
  readonly #d: ScorerDeps;
  #head: BehaviourHeadInfo | null = null;
  #send: Send | null = null;
  #queue: QueuedWindow[] = [];
  readonly #queued = new Set<string>();
  #inFlight: InFlight | null = null;
  #budget = REQUESTS_PER_TICK;
  /** Per track: the sample state whose windows are all scored by the current head. */
  readonly #done = new Map<number, string>();
  readonly #rejected = new Set<string>();
  readonly #scored: { atMs: number; n: number }[] = [];
  #lastRefusal: ScorerStats["lastRefusal"] = null;

  constructor(deps: ScorerDeps) {
    this.#d = deps;
  }

  get head(): BehaviourHeadInfo | null {
    return this.#head;
  }

  /** The daemon's head (from its hello); a new head restarts the scan (backfill). */
  setHead(head: BehaviourHeadInfo | null): void {
    if (head?.sha256 !== this.#head?.sha256) {
      this.#done.clear();
      this.#rejected.clear();
      this.#clearQueue();
      this.#inFlight = null;
      this.#lastRefusal = null;
    }
    this.#head = head;
  }

  /** The connected daemon's send, or null while disconnected (the request in flight is lost). */
  setSender(send: Send | null): void {
    this.#send = send;
    if (send === null) this.#inFlight = null;
  }

  stats(): ScorerStats {
    const now = this.#d.now();
    while (this.#scored.length > 0 && (this.#scored[0]?.atMs ?? now) < now - RATE_WINDOW_MS) {
      this.#scored.shift();
    }
    const total = this.#scored.reduce((sum, s) => sum + s.n, 0);
    return {
      backlog: this.#queue.length + (this.#inFlight?.items.size ?? 0),
      windowsPerMin: total / (RATE_WINDOW_MS / 60_000),
      lastRefusal: this.#lastRefusal,
    };
  }

  /** Every SCORE_TICK_MS: refill the budget and the queue, then send. */
  tick(): void {
    this.#budget = REQUESTS_PER_TICK;
    const now = this.#d.now();
    if (this.#inFlight && now - this.#inFlight.sentMs > REQUEST_TIMEOUT_MS) {
      this.#d.log.warn({ requestId: this.#inFlight.requestId }, "behaviour.score timed out");
      this.#inFlight = null;
    }
    if (!this.#head || !this.#send) return;
    if (this.#queue.length < QUEUE_TARGET) this.#fill(now);
    this.#pump();
  }

  #clearQueue(): void {
    this.#queue = [];
    this.#queued.clear();
  }

  #shape(): WindowShape {
    const head = this.#head;
    return { windowSteps: head?.windowSteps ?? 6, stepHz: head?.stepHz ?? 2 };
  }

  /** Queue windows of tracks not fully scored by the current head, most recent tracks first. */
  #fill(now: number): void {
    const head = this.#head;
    if (!head) return;
    const { db } = this.#d.db;
    const rows = db
      .select({
        trackId: behaviourSamples.trackId,
        n: sql<number>`count(*)`,
        maxTs: sql<number>`max(${behaviourSamples.tsMs})`,
        endMs: tracks.endMs,
      })
      .from(behaviourSamples)
      .innerJoin(tracks, eq(tracks.id, behaviourSamples.trackId))
      .groupBy(behaviourSamples.trackId)
      .orderBy(sql`max(${behaviourSamples.tsMs}) DESC`)
      .all();
    const shape = this.#shape();
    const inFlight = this.#inFlight?.items;
    for (const row of rows) {
      if (this.#queue.length >= QUEUE_TARGET) break;
      const key = `${row.n}:${row.maxTs}:${row.endMs ?? "open"}`;
      if (this.#done.get(row.trackId) === key) continue;
      const settledBefore = row.endMs === null ? now - SETTLE_MS : Number.POSITIVE_INFINITY;
      const scored = new Set(
        db
          .select({ startMs: behaviourWindows.startMs })
          .from(behaviourWindows)
          .where(
            and(
              eq(behaviourWindows.trackId, row.trackId),
              eq(behaviourWindows.headSha, head.sha256),
            ),
          )
          .all()
          .map((r) => r.startMs),
      );
      // An open track is looked at on every tick until it ends: only its tail is re-assembled
      // (an ended track is assembled whole once, then remembered as done).
      let fromMs = Number.MIN_SAFE_INTEGER;
      if (row.endMs === null && scored.size > 0) {
        let last = 0;
        for (const start of scored) last = Math.max(last, start);
        fromMs = last - 2 * windowLengthMs(shape);
      }
      const windows = assembleWindows(trackSamplesForWindows(db, row.trackId, fromMs), shape, {
        fromMs: fromMs + windowLengthMs(shape),
      });
      let pending = 0;
      let unsettled = false;
      for (const w of windows) {
        if (w.endMs > settledBefore) {
          unsettled = true;
          continue;
        }
        if (scored.has(w.startMs)) continue;
        const id = windowId(row.trackId, w.startMs);
        if (this.#rejected.has(id)) continue;
        pending++;
        if (this.#queued.has(id) || inFlight?.has(id)) continue;
        this.#queue.push({ trackId: row.trackId, window: w });
        this.#queued.add(id);
      }
      if (pending === 0 && !unsettled) this.#done.set(row.trackId, key);
    }
  }

  #pump(): void {
    const head = this.#head;
    const send = this.#send;
    while (!this.#inFlight && head && send && this.#budget > 0 && this.#queue.length > 0) {
      const batch = this.#queue.splice(0, MAX_BEHAVIOUR_WINDOWS);
      const items = new Map<string, QueuedWindow>();
      for (const item of batch) {
        const id = windowId(item.trackId, item.window.startMs);
        this.#queued.delete(id);
        items.set(id, item);
      }
      const requestId = randomUUID();
      const message = {
        type: "behaviour.score" as const,
        requestId,
        windows: batch.map((item) => protocolWindow(item.trackId, item.window)),
      };
      this.#budget--;
      if (!send(message)) {
        // Not connected (or refused as invalid by the client): found again on a later scan.
        return;
      }
      this.#inFlight = { requestId, items, sentMs: this.#d.now() };
    }
  }

  /** A `behaviour.result` from the daemon. */
  onResult(result: BehaviourResult): void {
    const flight = this.#inFlight;
    if (!flight || flight.requestId !== result.requestId) return;
    this.#inFlight = null;
    const head = this.#head;
    if (result.status !== "ok" || !head) {
      this.#lastRefusal = { status: result.status, reason: result.reason };
      if (result.status === "busy") {
        // Try again on the next tick, first in line.
        const again = [...flight.items.values()];
        for (const item of again) this.#queued.add(windowId(item.trackId, item.window.startMs));
        this.#queue.unshift(...again);
        this.#budget = 0;
      } else if (result.status === "invalid") {
        this.#d.log.warn({ reason: result.reason }, "dd-daemon refused behaviour windows");
        for (const id of flight.items.keys()) this.#reject(id);
      } else {
        this.#d.log.info({ reason: result.reason }, "dd-daemon has no behaviour head");
      }
      return;
    }
    this.#lastRefusal = null;
    const headSha = result.headSha256 ?? head.sha256;
    const now = this.#d.now();
    const tracksTouched = new Set<number>();
    const rows: (typeof behaviourWindows.$inferInsert)[] = [];
    for (const r of result.results) {
      const item = flight.items.get(r.windowId);
      const parsed = parseWindowId(r.windowId);
      if (!item || !parsed) continue;
      if (r.scores === null) {
        this.#reject(r.windowId);
        continue;
      }
      rows.push({
        trackId: item.trackId,
        startMs: item.window.startMs,
        endMs: item.window.endMs,
        headSha,
        scores: JSON.stringify(scoresObject(head.classes, r.scores)),
        scoredMs: now,
      });
      tracksTouched.add(item.trackId);
    }
    const settings = this.#d.settings();
    try {
      this.#d.db.db.transaction((tx) => {
        for (const row of rows) {
          tx.insert(behaviourWindows)
            .values(row)
            .onConflictDoUpdate({
              target: [behaviourWindows.trackId, behaviourWindows.startMs],
              set: {
                endMs: row.endMs,
                headSha: row.headSha,
                scores: row.scores,
                scoredMs: row.scoredMs,
              },
            })
            .run();
        }
        for (const trackId of tracksTouched) {
          replaceBehaviourSegments(tx, trackId, headSha, settings);
        }
      });
    } catch (err) {
      // A track pruned meanwhile (FK) or a full disk: found again on a later scan.
      this.#d.log.error({ err }, "could not store behaviour scores");
      return;
    }
    this.#scored.push({ atMs: now, n: rows.length });
    for (const trackId of tracksTouched) this.#d.onSegments(trackId);
    this.#pump();
  }

  #reject(id: string): void {
    if (this.#rejected.size >= REJECTED_MAX) this.#rejected.clear();
    this.#rejected.add(id);
  }
}

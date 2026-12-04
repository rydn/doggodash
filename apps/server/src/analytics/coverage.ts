// analytics_coverage (design-4 s15): where analysis ran, and why not elsewhere. One open row per
// camera, extended by the service every COVERAGE_EXTEND_MS while the daemon is connected; a
// state change closes it and starts the next row at the same instant, so rows of a camera never
// overlap. "No events" may only be claimed where state = analysing; time without any row is
// unknown (Node or the daemon was not running).
import { analyticsCoverage, type DbHandle } from "@doggodash/db";
import type { CoverageState } from "@doggodash/shared";
import type { CameraState } from "@doggodash/shared/daemon";
import { and, count, eq, gt, lt, sql } from "drizzle-orm";
import type { Logger } from "../log.js";

/** Open rows are extended this often (their end lags "now" by up to this much). */
export const COVERAGE_EXTEND_MS = 60_000;
/** The daemon's WebSocket must be down this long before cameras are marked daemon_down. */
export const DAEMON_DOWN_AFTER_MS = 30_000;

/** Coverage state for a daemon camera state; null for "starting" (no row: neither analysing
 * nor a known reason). */
export function coverageStateOf(state: CameraState): CoverageState | null {
  switch (state) {
    case "analysing":
      return "analysing";
    case "paused":
      return "paused_talk";
    case "ptz_moving":
      return "ptz_moving";
    case "stream_error":
      return "stream_error";
    case "disabled":
      return "disabled";
    case "error":
      return "error";
    case "starting":
      return null;
  }
}

interface OpenRow {
  id: number;
  state: CoverageState;
  startMs: number;
  /** As stored. */
  endMs: number;
}

export class CoverageTracker {
  readonly #db: DbHandle;
  readonly #log: Logger;
  readonly #open = new Map<string, OpenRow>();
  /** Where the camera's last row ended: a new row never starts before it. */
  readonly #floor = new Map<string, number>();

  constructor(db: DbHandle, log: Logger) {
    this.#db = db;
    this.#log = log;
  }

  /** The camera's current coverage state (null: no open row). */
  state(cameraId: string): CoverageState | null {
    return this.#open.get(cameraId)?.state ?? null;
  }

  /**
   * The camera is in `state` from `atMs` on (null: unknown, no row). The open row is closed at
   * that instant and the new one starts there. `atMs` is clamped to [the open row's start (or
   * the last row's end), nowMs], so replayed or reordered states never make rows overlap.
   */
  set(cameraId: string, state: CoverageState | null, atMs: number, nowMs: number): void {
    const open = this.#open.get(cameraId);
    if (open?.state === state) return;
    const floor = open?.startMs ?? this.#floor.get(cameraId) ?? Number.NEGATIVE_INFINITY;
    const at = Math.max(Math.min(atMs, nowMs), floor);
    try {
      this.#db.db.transaction((tx) => {
        if (open) {
          tx.update(analyticsCoverage)
            .set({ endMs: at })
            .where(eq(analyticsCoverage.id, open.id))
            .run();
        }
        this.#open.delete(cameraId);
        if (open) this.#floor.set(cameraId, at);
        if (state === null) return;
        const row = tx
          .insert(analyticsCoverage)
          .values({ cameraId, startMs: at, endMs: at, state })
          .returning({ id: analyticsCoverage.id })
          .get();
        this.#open.set(cameraId, { id: row.id, state, startMs: at, endMs: at });
      });
    } catch (err) {
      this.#open.delete(cameraId);
      this.#log.error({ err, cameraId, state }, "could not write analytics coverage");
    }
  }

  /** Extend the open rows (of `cameraIds`, default all) to `atMs`. */
  extend(atMs: number, cameraIds?: Iterable<string>): void {
    const ids = cameraIds ? [...cameraIds] : [...this.#open.keys()];
    const rows = ids.flatMap((id) => {
      const row = this.#open.get(id);
      return row && row.endMs < atMs ? [row] : [];
    });
    if (rows.length === 0) return;
    try {
      this.#db.db.transaction((tx) => {
        for (const row of rows) {
          tx.update(analyticsCoverage)
            .set({ endMs: atMs })
            .where(eq(analyticsCoverage.id, row.id))
            .run();
        }
      });
      for (const row of rows) row.endMs = atMs;
    } catch (err) {
      this.#log.error({ err }, "could not extend analytics coverage");
    }
  }

  /** Close every open row at `atMs` (the server stops); new rows start on the next state. */
  closeAll(atMs: number): void {
    this.extend(atMs);
    for (const [cameraId, row] of this.#open) this.#floor.set(cameraId, row.endMs);
    this.#open.clear();
  }

  /**
   * Fraction of [fromMs, toMs) the camera was in state analysing, or null when no coverage row
   * overlaps the window at all. `liveUntilMs`: the open row counts up to there although its
   * stored end lags (the daemon is connected).
   */
  fraction(cameraId: string, fromMs: number, toMs: number, liveUntilMs?: number): number | null {
    if (toMs <= fromMs) return null;
    const c = analyticsCoverage;
    const overlap = and(eq(c.cameraId, cameraId), gt(c.endMs, fromMs), lt(c.startMs, toMs));
    const rows = this.#db.db.select({ n: count() }).from(c).where(overlap).get()?.n ?? 0;
    const covered =
      this.#db.db
        .select({
          ms: sql<number>`coalesce(sum(min(${c.endMs}, ${toMs}) - max(${c.startMs}, ${fromMs})), 0)`,
        })
        .from(c)
        .where(and(overlap, eq(c.state, "analysing")))
        .get()?.ms ?? 0;
    const open = this.#open.get(cameraId);
    let live = 0;
    if (open && liveUntilMs !== undefined) {
      const from = Math.max(open.endMs, fromMs);
      const until = Math.min(liveUntilMs, toMs);
      if (until > from && open.state === "analysing") live = until - from;
    }
    if (rows === 0 && !open) return null;
    return Math.min(1, Math.max(0, (covered + live) / (toMs - fromMs)));
  }
}

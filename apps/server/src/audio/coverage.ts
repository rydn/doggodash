// audio_coverage (design-5): where the daemon listened, and why not elsewhere. The same approach
// as analytics/coverage.ts (one open row per camera, extended every COVERAGE_EXTEND_MS while the
// daemon is connected; a state change closes the row and starts the next at the same instant, so
// rows of a camera never overlap). "No barks" may only be claimed where state = listening; time
// without any row is unknown.
import { audioCoverage, type DbHandle } from "@doggodash/db";
import type { AudioCoverageState } from "@doggodash/shared";
import type { AudioState } from "@doggodash/shared/daemon";
import { and, eq, lt, max } from "drizzle-orm";
import type { Logger } from "../log.js";

/**
 * Coverage state for a daemon audio state. `off` carries its reason ("disabled" or "no_stream");
 * without one (health reports no reason) `offReason` decides.
 */
export function audioCoverageStateOf(
  state: AudioState,
  reason: string | null,
  offReason: () => "disabled" | "no_stream" = () => "disabled",
): AudioCoverageState {
  switch (state) {
    case "listening":
      return "listening";
    case "starting":
      return "no_stream";
    case "off":
      if (reason === "disabled" || reason === "no_stream") return reason;
      return offReason();
    case "paused":
      return "paused_talk";
    case "stream_error":
      return "stream_error";
    case "no_model":
      return "no_model";
    case "error":
      return "error";
  }
}

interface OpenRow {
  id: number;
  state: AudioCoverageState;
  startMs: number;
  /** As stored. */
  endMs: number;
}

export class AudioCoverageTracker {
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
  state(cameraId: string): AudioCoverageState | null {
    return this.#open.get(cameraId)?.state ?? null;
  }

  /**
   * The camera is in `state` from `atMs` on (null: unknown, no row). The open row is closed at
   * that instant and the new one starts there; `atMs` is clamped to [the open row's start (or the
   * last row's end), nowMs], so replayed or reordered states never make rows overlap.
   */
  set(cameraId: string, state: AudioCoverageState | null, atMs: number, nowMs: number): void {
    const open = this.#open.get(cameraId);
    if (open?.state === state) return;
    if (!open && state === null) return;
    const floor = open?.startMs ?? this.#floor.get(cameraId) ?? Number.NEGATIVE_INFINITY;
    const at = Math.max(Math.min(atMs, nowMs), floor);
    try {
      this.#db.db.transaction((tx) => {
        if (open) {
          tx.update(audioCoverage).set({ endMs: at }).where(eq(audioCoverage.id, open.id)).run();
        }
        this.#open.delete(cameraId);
        if (open) this.#floor.set(cameraId, at);
        if (state === null) return;
        const row = tx
          .insert(audioCoverage)
          .values({ cameraId, startMs: at, endMs: at, state })
          .returning({ id: audioCoverage.id })
          .get();
        this.#open.set(cameraId, { id: row.id, state, startMs: at, endMs: at });
      });
    } catch (err) {
      this.#open.delete(cameraId);
      this.#log.error({ err, cameraId, state }, "could not write audio coverage");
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
          tx.update(audioCoverage).set({ endMs: atMs }).where(eq(audioCoverage.id, row.id)).run();
        }
      });
      for (const row of rows) row.endMs = atMs;
    } catch (err) {
      this.#log.error({ err }, "could not extend audio coverage");
    }
  }

  /** Close every open row at `atMs` (the server stops); new rows start on the next state. */
  closeAll(atMs: number): void {
    this.extend(atMs);
    for (const [cameraId, row] of this.#open) this.#floor.set(cameraId, row.endMs);
    this.#open.clear();
  }
}

/**
 * The latest end of the camera's listening rows that started before `beforeMs`, capped there
 * (null: none). Bounds an episode the daemon could not close: it cannot have lasted longer.
 */
export function lastListeningEnd(
  db: Pick<DbHandle["db"], "select">,
  cameraId: string,
  beforeMs: number,
): number | null {
  const row = db
    .select({ endMs: max(audioCoverage.endMs) })
    .from(audioCoverage)
    .where(
      and(
        eq(audioCoverage.cameraId, cameraId),
        eq(audioCoverage.state, "listening"),
        lt(audioCoverage.startMs, beforeMs),
      ),
    )
    .get();
  return row?.endMs == null ? null : Math.min(row.endMs, beforeMs);
}

// PTZ for one camera: a command queue, movement detection by position polling (MoveStatus is
// always UNKNOWN on the C530WS), the joystick deadman, the preset mirror and the pose log.

import { cameraPoseLog, cameraPresets, type DbHandle } from "@doggodash/db";
import { type Preset, PTZ_DEADMAN_MS, type PtzPosition } from "@doggodash/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { EventBus } from "../http/events.js";
import type { Logger } from "../log.js";
import type { Clock } from "../scheduler.js";
import {
  type PtzAdapter,
  type PtzPresetInfo,
  PtzUnsupportedError,
  type PtzVector,
} from "./adapter.js";

export interface PtzTiming {
  /** Position poll interval while moving. */
  pollMs: number;
  /** Consecutive unchanged polls that end a move. */
  settlePolls: number;
  /** Largest per-axis change that still counts as "unchanged". */
  settleEpsilon: number;
  /** A move with no command for this long ends regardless. */
  maxMoveMs: number;
  /** A held joystick that sends no move for this long gets a Stop. */
  deadmanMs: number;
  /** A command that has not visibly moved the head yet is not over before this. */
  startGraceMs: number;
  /** Distance (every axis) within which a position counts as being on a preset. */
  presetMatch: number;
}

export const DEFAULT_PTZ_TIMING: PtzTiming = {
  pollMs: 250,
  settlePolls: 3,
  settleEpsilon: 0.002,
  maxMoveMs: 30_000,
  deadmanMs: PTZ_DEADMAN_MS,
  startGraceMs: 2000,
  presetMatch: 0.01,
};

export type PtzErrorCode = "unavailable" | "camera_error" | "preset_not_found";

export class PtzError extends Error {
  override name = "PtzError";
  readonly code: PtzErrorCode;
  constructor(code: PtzErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

export interface PoseChange {
  cameraId: string;
  position: PtzPosition | null;
  /** Set when the camera stopped on a preset. */
  presetId: number | null;
  moving: boolean;
}

type Source = "user" | "system" | "detected";

interface Motion {
  source: Source;
  userId: number | null;
  lastCommandMs: number;
  /** A continuous move is being held (deadman armed): never settles on its own. */
  holding: boolean;
  /** The position changed since the last command. */
  sawChange: boolean;
  stable: number;
}

export interface CameraPtzDeps {
  cameraId: string;
  adapter: PtzAdapter;
  db: DbHandle;
  events: EventBus;
  log: Logger;
  clock: Clock;
  timing: PtzTiming;
  onPoseChange: (change: PoseChange) => void;
}

const maxDelta = (a: PtzPosition, b: PtzPosition) =>
  Math.max(Math.abs(a.pan - b.pan), Math.abs(a.tilt - b.tilt), Math.abs(a.zoom - b.zoom));

const sameVector = (a: PtzVector, b: PtzVector) =>
  a.pan === b.pan && a.tilt === b.tilt && (a.zoom ?? 0) === (b.zoom ?? 0);

const isZero = (v: PtzVector) => v.pan === 0 && v.tilt === 0 && (v.zoom ?? 0) === 0;

type PresetRow = typeof cameraPresets.$inferSelect;

function rowPosition(row: {
  pan: number | null;
  tilt: number | null;
  zoom: number | null;
}): PtzPosition | null {
  if (row.pan === null || row.tilt === null) return null;
  return { pan: row.pan, tilt: row.tilt, zoom: row.zoom ?? 0 };
}

export class CameraPtz {
  readonly cameraId: string;
  readonly #d: CameraPtzDeps;
  readonly #t: PtzTiming;
  /** Connected, PTZ profile found, presets synced. */
  #ready = false;
  #readying: Promise<void> | null = null;
  #unsupported = false;
  #lastError: string | null = null;
  #startupLogged = false;
  #position: PtzPosition | null = null;
  #motion: Motion | null = null;
  #pollTimer: ReturnType<typeof setTimeout> | null = null;
  #polling = false;
  #deadman: ReturnType<typeof setTimeout> | null = null;
  /** Last move vector asked for (sent or queued); null after stop/goto. */
  #requested: PtzVector | null = null;
  /** Bumped by stop/goto so queued moves that were overtaken are dropped. */
  #generation = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(deps: CameraPtzDeps) {
    this.cameraId = deps.cameraId;
    this.#d = deps;
    this.#t = deps.timing;
  }

  get ready(): boolean {
    return this.#ready;
  }

  get unsupported(): boolean {
    return this.#unsupported;
  }

  get lastError(): string | null {
    return this.#lastError;
  }

  get moving(): boolean {
    return this.#motion !== null;
  }

  get position(): PtzPosition | null {
    return this.#position;
  }

  // ---- connection -------------------------------------------------------------------------

  /** Connect, sync presets, read the position (startup pose row once). Single flight. */
  ensureReady(): Promise<void> {
    if (this.#ready) return Promise.resolve();
    this.#readying ??= this.#becomeReady().finally(() => {
      this.#readying = null;
    });
    return this.#readying;
  }

  async #becomeReady(): Promise<void> {
    if (this.#closed) throw new PtzError("unavailable", "PTZ is stopped");
    try {
      await this.#d.adapter.connect();
      await this.#syncPresets(await this.#d.adapter.getPresets());
      this.#position = await this.#d.adapter.getPosition();
    } catch (err) {
      this.#unsupported = err instanceof PtzUnsupportedError;
      const message = err instanceof Error ? err.message : String(err);
      if (this.#lastError !== message) {
        this.#d.log.warn({ cameraId: this.cameraId, err }, "PTZ not available");
      }
      this.#lastError = message;
      throw new PtzError("unavailable", "PTZ is not available for this camera", { cause: err });
    }
    if (this.#closed) return;
    this.#ready = true;
    this.#unsupported = false;
    if (this.#lastError !== null) this.#d.log.info({ cameraId: this.cameraId }, "PTZ available");
    this.#lastError = null;
    if (!this.#startupLogged) {
      this.#startupLogged = true;
      this.#logPose("startup", "system", null, this.#position, this.#presetAt(this.#position));
    }
  }

  /** Called by the 30 s background poll: reconnect, or notice moves made with the Tapo app. */
  async backgroundPoll(): Promise<void> {
    if (this.#closed) return;
    if (!this.#ready) {
      await this.ensureReady().catch(() => {});
      return;
    }
    if (this.#motion || this.#polling) return;
    let pos: PtzPosition;
    try {
      pos = await this.#d.adapter.getPosition();
    } catch (err) {
      this.#d.log.debug({ cameraId: this.cameraId, err }, "PTZ background poll failed");
      return;
    }
    if (this.#motion || this.#closed) return; // a command started meanwhile
    const before = this.#position;
    this.#position = pos;
    if (before && maxDelta(before, pos) >= this.#t.settleEpsilon) {
      this.#d.log.info({ cameraId: this.cameraId }, "PTZ moved outside DoggoDash");
      this.#logPose("external_move", "detected", null, pos, null);
      // Follow the move until it settles (move_end, ptz.stopped).
      this.#beginMotion({ source: "detected", userId: null, holding: false, sawChange: true });
    }
  }

  // ---- commands ---------------------------------------------------------------------------

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #command<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PtzError) throw err;
      this.#d.log.warn({ cameraId: this.cameraId, err, command: what }, "PTZ command failed");
      throw new PtzError("camera_error", `the camera did not accept ${what}`, { cause: err });
    }
  }

  /**
   * Joystick move. Must be repeated every <= PTZ_MOVE_REPEAT_MS while held; the camera only
   * gets a new ContinuousMove when the vector changes. A zero vector is a stop.
   */
  async move(v: PtzVector, userId: number | null): Promise<void> {
    if (isZero(v)) return this.stop();
    await this.ensureReady();
    this.#armDeadman();
    if (this.#requested && sameVector(this.#requested, v)) {
      if (this.#motion) this.#motion.lastCommandMs = this.#d.clock.now();
      return;
    }
    this.#requested = { ...v };
    const generation = this.#generation;
    await this.#enqueue(() =>
      this.#command("ContinuousMove", async () => {
        if (generation !== this.#generation) return; // a stop or goto overtook it
        try {
          await this.#d.adapter.continuousMove(v);
        } catch (err) {
          if (this.#requested && sameVector(this.#requested, v)) this.#requested = null;
          throw err;
        }
        if (generation !== this.#generation) {
          // A stop was sent while this move was in flight: the camera may have taken them in
          // the wrong order, so stop again.
          await this.#d.adapter.stop().catch(() => {});
          return;
        }
        this.#beginMotion({ source: "user", userId, holding: true, sawChange: false });
      }),
    );
  }

  /** Stop now: sent straight away (not behind queued commands); queued moves are dropped. */
  async stop(reason: "user" | "deadman" | "shutdown" = "user"): Promise<void> {
    this.#clearDeadman();
    this.#requested = null;
    this.#generation++;
    if (reason === "user") await this.ensureReady();
    if (this.#motion) {
      this.#motion.holding = false;
      this.#motion.lastCommandMs = this.#d.clock.now();
    }
    await this.#command("Stop", () => this.#d.adapter.stop());
  }

  async gotoPreset(presetId: number, userId: number | null): Promise<void> {
    await this.ensureReady();
    const row = this.#presetRow(presetId);
    this.#clearDeadman();
    this.#requested = null;
    this.#generation++;
    await this.#enqueue(() =>
      this.#command("GotoPreset", async () => {
        await this.#d.adapter.gotoPreset(row.onvifToken);
        this.#logPose("goto_preset", "user", userId, this.#position, row.id);
        this.#beginMotion({ source: "user", userId, holding: false, sawChange: false }, false);
      }),
    );
  }

  /** Save the current position as a new preset on the camera; returns the mirrored row. */
  async savePreset(name: string): Promise<Preset> {
    await this.ensureReady();
    return this.#enqueue(() =>
      this.#command("SetPreset", async () => {
        // Sync first, so a preset removed in the Tapo app is not confused with a new one that
        // reuses its token.
        await this.#syncPresets(await this.#d.adapter.getPresets());
        const token = await this.#d.adapter.setPreset(name);
        let fallback: PtzPosition | null = this.#position;
        try {
          fallback = await this.#d.adapter.getPosition();
        } catch {
          // keep the last known position
        }
        await this.#syncPresets(await this.#d.adapter.getPresets(), { token, name, fallback });
        const row = this.#liveRows().find((r) => r.onvifToken === token);
        if (!row) throw new Error("the new preset is missing from GetPresets");
        return toPreset(row);
      }),
    );
  }

  async deletePreset(presetId: number): Promise<void> {
    await this.ensureReady();
    const row = this.#presetRow(presetId);
    await this.#enqueue(() =>
      this.#command("RemovePreset", async () => {
        await this.#d.adapter.removePreset(row.onvifToken);
        const now = this.#d.clock.now();
        this.#d.db.db
          .update(cameraPresets)
          .set({ deletedMs: now, updatedMs: now })
          .where(eq(cameraPresets.id, row.id))
          .run();
        await this.#syncPresets(await this.#d.adapter.getPresets());
      }),
    );
  }

  /** Presets from the database mirror (live rows only). */
  presets(): Preset[] {
    return this.#liveRows().map(toPreset);
  }

  // ---- deadman ----------------------------------------------------------------------------

  #armDeadman(): void {
    this.#clearDeadman();
    this.#deadman = setTimeout(() => {
      this.#deadman = null;
      this.#d.log.info({ cameraId: this.cameraId }, "PTZ deadman: no move repeat, stopping");
      void this.stop("deadman").catch(() => {});
    }, this.#t.deadmanMs);
    this.#deadman.unref?.();
  }

  #clearDeadman(): void {
    if (this.#deadman) clearTimeout(this.#deadman);
    this.#deadman = null;
  }

  // ---- movement detection -----------------------------------------------------------------

  #beginMotion(
    m: Omit<Motion, "lastCommandMs" | "stable">,
    logStart = m.source !== "detected",
  ): void {
    const now = this.#d.clock.now();
    if (this.#motion) {
      Object.assign(this.#motion, { ...m, lastCommandMs: now, stable: 0 });
    } else {
      this.#motion = { ...m, lastCommandMs: now, stable: 0 };
      if (logStart) this.#logPose("move_start", m.source, m.userId, this.#position, null);
      this.#d.events.emit({ type: "ptz.moving", cameraId: this.cameraId });
      this.#d.onPoseChange({
        cameraId: this.cameraId,
        position: this.#position,
        presetId: null,
        moving: true,
      });
    }
    this.#schedulePoll();
  }

  #schedulePoll(): void {
    if (this.#pollTimer || this.#polling || this.#closed) return;
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = null;
      void this.#poll();
    }, this.#t.pollMs);
    this.#pollTimer.unref?.();
  }

  async #poll(): Promise<void> {
    const motion = this.#motion;
    if (!motion || this.#closed) return;
    this.#polling = true;
    try {
      const pos = await this.#d.adapter.getPosition();
      const prev = this.#position;
      this.#position = pos;
      if (prev && maxDelta(prev, pos) >= this.#t.settleEpsilon) {
        motion.stable = 0;
        motion.sawChange = true;
      } else {
        motion.stable++;
      }
    } catch (err) {
      this.#d.log.debug({ cameraId: this.cameraId, err }, "PTZ position poll failed");
    } finally {
      this.#polling = false;
    }
    if (this.#motion !== motion || this.#closed) return;
    const sinceCommand = this.#d.clock.now() - motion.lastCommandMs;
    const settled =
      !motion.holding &&
      motion.stable >= this.#t.settlePolls &&
      (motion.sawChange || sinceCommand >= this.#t.startGraceMs);
    if (settled || sinceCommand >= this.#t.maxMoveMs) {
      this.#endMotion();
    } else {
      this.#schedulePoll();
    }
  }

  #endMotion(): void {
    const motion = this.#motion;
    if (!motion) return;
    this.#motion = null;
    if (motion.holding) {
      // Timed out while "held" (no deadman: should not happen); make sure the head stops.
      void this.stop("deadman").catch(() => {});
    }
    const presetId = this.#presetAt(this.#position);
    this.#logPose("move_end", motion.source, motion.userId, this.#position, presetId);
    this.#d.events.emit({
      type: "ptz.stopped",
      cameraId: this.cameraId,
      position: this.#position,
      presetId,
    });
    this.#d.onPoseChange({
      cameraId: this.cameraId,
      position: this.#position,
      presetId,
      moving: false,
    });
  }

  // ---- presets and pose log ---------------------------------------------------------------

  #liveRows(): PresetRow[] {
    return this.#d.db.db
      .select()
      .from(cameraPresets)
      .where(and(eq(cameraPresets.cameraId, this.cameraId), isNull(cameraPresets.deletedMs)))
      .orderBy(cameraPresets.id)
      .all();
  }

  #presetRow(presetId: number): PresetRow {
    const row = this.#liveRows().find((r) => r.id === presetId);
    if (!row) throw new PtzError("preset_not_found", "no such preset");
    return row;
  }

  /** The closest preset within `presetMatch` on every axis, or null. */
  #presetAt(pos: PtzPosition | null): number | null {
    if (!pos) return null;
    let best: { id: number; d: number } | null = null;
    for (const row of this.#liveRows()) {
      const p = rowPosition(row);
      if (!p) continue;
      const d = Math.max(
        Math.abs(p.pan - pos.pan),
        Math.abs(p.tilt - pos.tilt),
        row.zoom === null ? 0 : Math.abs(p.zoom - pos.zoom),
      );
      if (d <= this.#t.presetMatch && (!best || d < best.d)) best = { id: row.id, d };
    }
    return best?.id ?? null;
  }

  /**
   * Mirror the camera's presets (the camera is the source of truth): update names/positions,
   * insert new tokens, soft-delete rows whose token is gone. `added` supplies the position of a
   * just-saved preset when GetPresets does not report one.
   */
  async #syncPresets(
    presets: PtzPresetInfo[],
    added?: { token: string; name: string; fallback: PtzPosition | null },
  ): Promise<void> {
    const now = this.#d.clock.now();
    const { db } = this.#d.db;
    db.transaction((tx) => {
      const rows = tx
        .select()
        .from(cameraPresets)
        .where(and(eq(cameraPresets.cameraId, this.cameraId), isNull(cameraPresets.deletedMs)))
        .all();
      const byToken = new Map(rows.map((r) => [r.onvifToken, r]));
      const seen = new Set<string>();
      for (const p of presets) {
        if (seen.has(p.token)) continue;
        seen.add(p.token);
        const pos = p.position ?? (added?.token === p.token ? added.fallback : null) ?? null;
        const values = {
          name: p.name,
          pan: pos?.pan ?? null,
          tilt: pos?.tilt ?? null,
          zoom: pos?.zoom ?? null,
        };
        const row = byToken.get(p.token);
        if (!row) {
          tx.insert(cameraPresets)
            .values({
              cameraId: this.cameraId,
              onvifToken: p.token,
              ...values,
              createdMs: now,
              updatedMs: now,
            })
            .run();
        } else if (
          row.name !== values.name ||
          row.pan !== values.pan ||
          row.tilt !== values.tilt ||
          row.zoom !== values.zoom
        ) {
          tx.update(cameraPresets)
            .set({ ...values, updatedMs: now })
            .where(eq(cameraPresets.id, row.id))
            .run();
        }
      }
      for (const row of rows) {
        if (!seen.has(row.onvifToken)) {
          tx.update(cameraPresets)
            .set({ deletedMs: now, updatedMs: now })
            .where(eq(cameraPresets.id, row.id))
            .run();
        }
      }
    });
  }

  #logPose(
    event: (typeof cameraPoseLog.$inferInsert)["event"],
    source: Source,
    userId: number | null,
    position: PtzPosition | null,
    presetId: number | null,
  ): void {
    try {
      this.#d.db.db
        .insert(cameraPoseLog)
        .values({
          cameraId: this.cameraId,
          tsMs: this.#d.clock.now(),
          event,
          pan: position?.pan ?? null,
          tilt: position?.tilt ?? null,
          zoom: position?.zoom ?? null,
          presetId,
          source,
          userId,
        })
        .run();
    } catch (err) {
      this.#d.log.error({ cameraId: this.cameraId, err, event }, "pose log write failed");
    }
  }

  // ---- lifecycle --------------------------------------------------------------------------

  /** Stop timers; a held move gets a Stop (best effort); the adapter is closed. */
  async close(): Promise<void> {
    const wasHeld = this.#requested !== null || this.#motion?.holding === true;
    this.#clearDeadman();
    if (wasHeld && this.#ready) await this.stop("shutdown").catch(() => {});
    this.#closed = true;
    if (this.#pollTimer) clearTimeout(this.#pollTimer);
    this.#pollTimer = null;
    this.#motion = null;
    this.#ready = false;
    await this.#d.adapter.close().catch(() => {});
  }
}

function toPreset(row: PresetRow): Preset {
  const position = rowPosition(row);
  return position ? { id: row.id, name: row.name, position } : { id: row.id, name: row.name };
}

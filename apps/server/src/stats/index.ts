// Statistics area (phase 5 design-3 s3.2/3.3/3.5): turns source changes into dirty marks, runs
// the rollup jobs on core.scheduler and the ntfy rules of alerts.ts.
// - Marks: events (activity, identity, track end, bark end/update, held-out spans) persist the
//   local days touched in rollup_dirty and queue the exact minutes per camera in memory.
// - stats.minutes (30 s): rebuilds the queued minutes, then the trailing window of every camera
//   up to now - 2 min (closed minutes only). stats.today (10 min): today's rollup_day rows.
//   stats.heat (60 min): heat grids of the current day and period. stats.nightly (02:50 host
//   time, before the 03:20/03:30 auth purge and backup): yesterday and every dirty day, oldest
//   first, then the day summary alert. Start-up catches up after 60 s (every dirty day, today
//   included: the minute queue is in memory only; stop() puts unbuilt queued ranges back).
// - All builds run one at a time (one chain), compute the source horizons once per run (rule
//   P3), split long ranges into 6 h chunks and yield to the event loop between them (rule P5).
import { cameras, rollupDirty, rollupMinute } from "@doggodash/db";
import type { ServerEvent, StatsStatus } from "@doggodash/shared";
import { STATS_REBUILD_MAX_DAYS } from "@doggodash/shared";
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { NotifyService } from "../notify/index.js";
import type { ScheduledTask } from "../scheduler.js";
import type { ComponentState, Core } from "../services.js";
import { type Alerts, createAlerts } from "./alerts.js";
import { rebuildDay } from "./day.js";
import { rebuildHeat } from "./heat.js";
import { clip, type Interval, union } from "./intervals.js";
import { minuteChunks, rebuildMinutes } from "./minute.js";
import { computeHorizons } from "./sources.js";
import {
  addDays,
  ceilMinute,
  DAY_MS,
  type DayKey,
  dayBounds,
  dayStartMs,
  daysBetween,
  daysTouched,
  floorMinute,
  hostTimeZone,
  isDayKey,
  localDayOf,
  MINUTE_MS,
  periodOf,
  resolveTimeZone,
} from "./time.js";
import type { StatsContext, StatsService } from "./types.js";

export type { StatsService } from "./types.js";

export interface StatsDeps extends Core {
  notify: Pick<NotifyService, "notify">;
}

export interface StatsOptions {
  minuteIntervalMs: number;
  todayIntervalMs: number;
  heatIntervalMs: number;
  /** R1 long-bark tick. */
  alertIntervalMs: number;
  /** R3a bark watch. */
  barkWatchIntervalMs: number;
  /** First minute pass and the rollup_dirty catch-up after start(). */
  startupDelayMs: number;
  /** A minute is built this long after it ended (CLOSE_LAG_MS; the integration test shortens it). */
  closeLagMs: number;
  /** Local host time of the nightly run. */
  nightlyAt: { hour: number; minute: number };
}

/** A minute is closed (its sources complete enough) this long after it ended. */
export const CLOSE_LAG_MS = 120_000;

export const DEFAULT_STATS_OPTIONS: StatsOptions = {
  minuteIntervalMs: 30_000,
  todayIntervalMs: 10 * 60_000,
  heatIntervalMs: 60 * 60_000,
  alertIntervalMs: 15_000,
  barkWatchIntervalMs: 15 * 60_000,
  startupDelayMs: 60_000,
  closeLagMs: CLOSE_LAG_MS,
  nightlyAt: { hour: 2, minute: 50 },
};

/** The in-memory queue and the trailing window reach back at most this far; older ranges rely
 * on rollup_dirty and the nightly run. */
export const QUEUE_MAX_MS = 7 * DAY_MS;
/** rollup_dirty.reasons is at most this long (CHECK). */
const REASONS_MAX = 200;
/** A continuation chain is never followed further than this. */
const MAX_CHAIN = 64;

/** What createStats returns: the service plus the jobs (tests drive them with a fake clock). */
export interface StatsRunner extends StatsService {
  /** One minute pass (queue, then trailing window). */
  runMinutes(): Promise<void>;
  /** Rebuild today's rollup_day rows. */
  runToday(): Promise<void>;
  /** Heat grids of the current day/period. */
  runHeat(): Promise<void>;
  /** The nightly run: yesterday + dirty days, then the day summary alert. */
  runNightly(): Promise<void>;
  /** Every dirty day before today; `today: true` (the start-up catch-up) adds a dirty today,
   * whose row stays marked. */
  runDirty(options?: { today?: boolean }): Promise<DayKey[]>;
  /** Resolves when no build is queued or running. */
  idle(): Promise<void>;
  alerts: Alerts;
}

const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export function createStats(deps: StatsDeps, overrides: Partial<StatsOptions> = {}): StatsRunner {
  const options: StatsOptions = { ...DEFAULT_STATS_OPTIONS, ...overrides };
  const log = deps.log.child({ area: "stats" });
  const { db, sqlite } = deps.db;

  let zone: string;
  try {
    zone = resolveTimeZone(deps.config.stats.timezone);
  } catch {
    zone = hostTimeZone();
    log.warn({ timezone: zone }, "stats.timezone is not a known time zone; using the host zone");
  }

  const alerts = createAlerts({
    db: deps.db,
    notify: deps.notify,
    settings: deps.settings,
    clock: deps.clock,
    log: deps.log,
    timezone: zone,
    refreshDays: (days) => {
      const ctx = context();
      for (const day of days) rebuildDay(db, day, ctx);
    },
  });

  let state: ComponentState = "stopped";
  let stopping = false;
  let tasks: ScheduledTask[] = [];
  let unsubscribe: (() => void) | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let lastMinutePassMs: number | null = null;
  let lastNightlyMs: number | null = null;
  let lastNightlyDurationMs: number | null = null;
  let lastError: string | null = null;
  /** Queued minute ranges per camera (merged). */
  const queue = new Map<string, Interval[]>();
  /** Per camera: everything before this is built by the trailing window. */
  const watermarks = new Map<string, number>();

  // --------------------------------------------------------------------- helpers

  function context(nowMs = deps.clock.now()): StatsContext {
    const settings = deps.settings.get();
    return {
      timezone: zone,
      nowMs,
      horizons: computeHorizons(db, nowMs, settings.analytics),
      night: settings.stats.night,
    };
  }

  /** Builds never overlap: each runs after the previous one. */
  function serial<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const next = chain.then(async () => {
      try {
        const out = await fn();
        lastError = null;
        return out;
      } catch (err) {
        lastError = deps.secrets.redact(
          `${name} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        log.error({ err, job: name }, "statistics job failed");
        throw err;
      }
    });
    chain = next.catch(() => undefined);
    return next;
  }

  /** Cameras that existed at `ms` (not archived before it). */
  function camerasAt(ms: number): string[] {
    return db
      .select({ id: cameras.id })
      .from(cameras)
      .where(or(isNull(cameras.archivedMs), sql`${cameras.archivedMs} > ${ms}`))
      .orderBy(asc(cameras.id))
      .all()
      .map((r) => r.id);
  }

  /** Statements are prepared on first use (the area is built before anything runs). */
  const lazy = <T>(make: () => T): (() => T) => {
    let v: T | undefined;
    return () => {
      v ??= make();
      return v;
    };
  };

  const upsertDirty = lazy(() =>
    sqlite.prepare(
      `INSERT INTO rollup_dirty (day, first_marked_ms, last_marked_ms, reasons)
     VALUES (@day, @now, @now, @reason)
     ON CONFLICT (day) DO UPDATE SET
       last_marked_ms = max(rollup_dirty.first_marked_ms, rollup_dirty.last_marked_ms + 1, excluded.last_marked_ms),
       reasons = CASE
         WHEN instr(',' || rollup_dirty.reasons || ',', ',' || excluded.reasons || ',') > 0
           THEN rollup_dirty.reasons
         WHEN rollup_dirty.reasons = '' THEN excluded.reasons
         WHEN length(rollup_dirty.reasons) + length(excluded.reasons) + 1 > ${REASONS_MAX}
           THEN rollup_dirty.reasons
         ELSE rollup_dirty.reasons || ',' || excluded.reasons END`,
    ),
  );
  const trackRange = lazy(() =>
    sqlite.prepare(
      `SELECT camera_id AS cameraId, start_ms AS startMs,
              coalesce(end_ms, last_seen_ms, start_ms) AS endMs
       FROM tracks WHERE id = ?`,
    ),
  );
  const episodeById = lazy(() =>
    sqlite.prepare(
      `SELECT id, camera_id AS cameraId, start_ms AS startMs, end_ms AS endMs,
              continuation_of_id AS continuationOfId
       FROM bark_episodes WHERE id = ?`,
    ),
  );

  /** Persist the days as dirty (survives a crash before the build). */
  function markDays(days: readonly DayKey[], reason: string): void {
    const now = deps.clock.now();
    const r = reason.slice(0, 40);
    sqlite.transaction(() => {
      for (const day of days) upsertDirty().run({ day, now, reason: r });
    })();
  }

  function enqueue(cameraId: string, fromMs: number, toMs: number): void {
    const from = Math.max(floorMinute(fromMs), ceilMinute(toMs) - QUEUE_MAX_MS);
    const to = ceilMinute(toMs);
    if (!(to > from)) return;
    queue.set(cameraId, union(queue.get(cameraId) ?? [], [{ start: from, end: to }]));
  }

  function mark(cameraId: string, fromMs: number, toMs: number, reason: string): void {
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return;
    const to = Math.max(toMs, fromMs + 1);
    // A wrapping night belongs to the day it started: an instant before night.endHour also
    // changes the previous day's night (heat). Later days of the range bring their own D-1.
    const nightDay = periodOf(fromMs, zone, deps.settings.get().stats.night).day;
    markDays([...new Set([nightDay, ...daysTouched(fromMs, to, zone)])], reason);
    const targets = cameraId === "*" ? camerasAt(fromMs) : [cameraId];
    for (const cam of targets) enqueue(cam, fromMs, to);
  }

  // --------------------------------------------------------------------- triggers (s3.2)

  function markTrack(trackId: number, reason: string): void {
    const row = trackRange().get(trackId) as
      | { cameraId: string; startMs: number; endMs: number }
      | undefined;
    if (row) mark(row.cameraId, row.startMs, row.endMs, reason);
  }

  function markEpisode(episodeId: number, reason: string): void {
    const get = episodeById();
    type Ep = {
      id: number;
      cameraId: string;
      startMs: number;
      endMs: number | null;
      continuationOfId: number | null;
    };
    const ep = get.get(episodeId) as Ep | undefined;
    if (!ep) return;
    mark(ep.cameraId, ep.startMs, ep.endMs ?? deps.clock.now(), reason);
    // The longest bout belongs to the day its chain root started.
    let root = ep;
    for (let i = 0; root.continuationOfId !== null && i < MAX_CHAIN; i++) {
      const parent = get.get(root.continuationOfId) as Ep | undefined;
      if (!parent) break;
      root = parent;
    }
    if (root.id !== ep.id) markDays([localDayOf(root.startMs, zone)], reason);
  }

  function onEvent(event: ServerEvent): void {
    try {
      switch (event.type) {
        case "activity.updated":
          markTrack(event.trackId, "activity");
          break;
        case "track.identity":
          markTrack(event.trackId, "identity");
          void alerts.onTrack(event.trackId).catch((err: unknown) => {
            log.warn({ err }, "unknown-animal check failed");
          });
          break;
        case "track.ended":
          markTrack(event.trackId, "track");
          void alerts.onTrack(event.trackId).catch((err: unknown) => {
            log.warn({ err }, "unknown-animal check failed");
          });
          break;
        case "bark.ended":
          markEpisode(event.episodeId, "bark");
          break;
        case "bark.updated":
          markEpisode(event.episodeId, "bark");
          break;
        case "identity.spans":
          mark("*", event.from, event.to, "spans");
          break;
        default:
          break;
      }
    } catch (err) {
      log.error({ err, event: event.type }, "could not mark statistics dirty");
    }
  }

  function emitDays(days: readonly DayKey[]): void {
    const sorted = [...new Set(days)].sort();
    for (let i = 0; i < sorted.length; i += STATS_REBUILD_MAX_DAYS) {
      deps.events.emit({
        type: "stats.updated",
        days: sorted.slice(i, i + STATS_REBUILD_MAX_DAYS),
      });
    }
  }

  // --------------------------------------------------------------------- jobs (s3.3)

  /** Builds `range` chunk by chunk; returns how far it got (range.end unless stop() came). */
  async function buildMinutes(
    cameraId: string,
    range: Interval,
    ctx: StatsContext,
  ): Promise<number> {
    for (const chunk of minuteChunks(range.start, range.end)) {
      if (stopping) return chunk.start;
      rebuildMinutes(db, cameraId, chunk.start, chunk.end, ctx);
      await yieldLoop();
    }
    return range.end;
  }

  function watermarkOf(cameraId: string, closedEnd: number): number {
    const cached = watermarks.get(cameraId);
    if (cached !== undefined) return cached;
    const row = db
      .select({ m: sql<number | null>`max(${rollupMinute.minuteMs})` })
      .from(rollupMinute)
      .where(and(eq(rollupMinute.cameraId, cameraId), eq(rollupMinute.dogKey, 0)))
      .get();
    // Never backfills older history on its own: an empty table starts today (use rebuild).
    return row?.m === null || row?.m === undefined
      ? Math.min(closedEnd, dayStartMs(localDayOf(closedEnd, zone), zone))
      : Number(row.m) + MINUTE_MS;
  }

  const runMinutes = () =>
    serial("minute pass", async () => {
      const now = deps.clock.now();
      const closedEnd = floorMinute(now - options.closeLagMs);
      const ctx = context(now);
      const touched = new Set<DayKey>();
      for (const [cameraId, list] of [...queue]) {
        if (stopping) return;
        // clip() drops non-finite bounds: use the largest finite ones.
        const ready = clip(list, -Number.MAX_SAFE_INTEGER, closedEnd);
        const rest = clip(list, closedEnd, Number.MAX_SAFE_INTEGER);
        if (rest.length > 0) queue.set(cameraId, rest);
        else queue.delete(cameraId);
        let left = ready;
        try {
          while (left.length > 0 && !stopping) {
            const [range, ...others] = left as [Interval, ...Interval[]];
            const reached = await buildMinutes(cameraId, range, ctx);
            if (reached > range.start) {
              for (const d of daysTouched(range.start, reached, zone)) touched.add(d);
            }
            left = reached < range.end ? [{ start: reached, end: range.end }, ...others] : others;
          }
        } finally {
          // stop() mid-pass or a failed build: the unbuilt ranges go back on the queue (merged
          // with marks that arrived meanwhile), so a later pass of this runner still builds them.
          if (left.length > 0) queue.set(cameraId, union(queue.get(cameraId) ?? [], left));
        }
      }
      for (const cameraId of camerasAt(now)) {
        if (stopping) return;
        const from = Math.max(watermarkOf(cameraId, closedEnd), closedEnd - QUEUE_MAX_MS);
        if (from < closedEnd) await buildMinutes(cameraId, { start: from, end: closedEnd }, ctx);
        if (!stopping) watermarks.set(cameraId, Math.max(from, closedEnd));
      }
      lastMinutePassMs = now;
      if (touched.size > 0) emitDays([...touched]);
    });

  const runToday = () =>
    serial("today", async () => {
      const ctx = context();
      const today = localDayOf(ctx.nowMs, zone);
      rebuildDay(db, today, ctx);
      emitDays([today]);
    });

  const runHeat = () =>
    serial("heat", async () => {
      const ctx = context();
      // The night of yesterday runs into this morning: its grids are still growing. The period of
      // the previous run's instant too, so the tail of a night that ended since then (06:30 ->
      // 07:00 for a 19-07 night and a 07:30 run) still reaches its grid.
      const days = new Set([
        periodOf(ctx.nowMs - options.heatIntervalMs, zone, ctx.night).day,
        periodOf(ctx.nowMs, zone, ctx.night).day,
        localDayOf(ctx.nowMs, zone),
      ]);
      for (const day of days) {
        rebuildHeat(db, day, ctx);
        await yieldLoop();
      }
      emitDays([...days]);
    });

  /**
   * Rebuild whole days (minutes of every camera, rollup_day, heat_grid), oldest first; a day's
   * rollup_dirty row is deleted unless it was marked again during the build.
   */
  async function buildDays(
    days: readonly DayKey[],
    ctx: StatsContext,
    keepMarked: ReadonlySet<DayKey> = new Set(),
  ): Promise<DayKey[]> {
    const closedEnd = floorMinute(ctx.nowMs - options.closeLagMs);
    const done: DayKey[] = [];
    for (const day of [...new Set(days)].sort()) {
      if (stopping) break;
      const marked = db
        .select({ last: rollupDirty.lastMarkedMs })
        .from(rollupDirty)
        .where(eq(rollupDirty.day, day))
        .get();
      const { startMs, endMs } = dayBounds(day, zone);
      const end = Math.min(endMs, closedEnd);
      for (const cameraId of camerasAt(startMs)) {
        if (end > startMs) await buildMinutes(cameraId, { start: startMs, end }, ctx);
      }
      if (stopping) break;
      rebuildDay(db, day, ctx);
      rebuildHeat(db, day, ctx);
      if (marked && !keepMarked.has(day)) {
        db.delete(rollupDirty)
          .where(and(eq(rollupDirty.day, day), eq(rollupDirty.lastMarkedMs, marked.last)))
          .run();
      }
      done.push(day);
      await yieldLoop();
    }
    if (done.length > 0) emitDays(done);
    return done;
  }

  /** Dirty days before `beforeDay` (invalid day keys are dropped). */
  function dirtyDays(beforeDay: DayKey): DayKey[] {
    const rows = db
      .select({ day: rollupDirty.day })
      .from(rollupDirty)
      .where(lt(rollupDirty.day, beforeDay))
      .orderBy(asc(rollupDirty.day))
      .all();
    const out: DayKey[] = [];
    for (const { day } of rows) {
      if (isDayKey(day)) out.push(day);
      else db.delete(rollupDirty).where(eq(rollupDirty.day, day)).run();
    }
    return out;
  }

  /**
   * Every dirty day before today; with `today` (the start-up catch-up) also today when it is
   * dirty, clipped to the closed minutes. The minute queue lives in memory only, so today's marks
   * queued before a restart are rebuilt from today's rollup_dirty row; that row stays (today is
   * still growing) until the nightly run.
   */
  const runDirty = (options: { today?: boolean } = {}) =>
    serial("dirty days", async () => {
      const ctx = context();
      const today = localDayOf(ctx.nowMs, zone);
      if (!options.today) return buildDays(dirtyDays(today), ctx);
      return buildDays(dirtyDays(addDays(today, 1)), ctx, new Set([today]));
    });

  const runNightly = async () => {
    const t0 = deps.clock.now();
    const yesterday = addDays(localDayOf(t0, zone), -1);
    await serial("nightly", async () => {
      const ctx = context(t0);
      const today = localDayOf(t0, zone);
      await buildDays([...dirtyDays(today), yesterday], ctx);
      lastNightlyMs = t0;
      lastNightlyDurationMs = Math.max(0, deps.clock.now() - t0);
      log.info({ durationMs: lastNightlyDurationMs }, "nightly statistics rebuilt");
    });
    if (!stopping) await alerts.evaluateDay(yesterday);
  };

  async function rebuild(fromDay: DayKey, toDay: DayKey): Promise<{ days: number }> {
    const days = daysBetween(fromDay, toDay).slice(0, STATS_REBUILD_MAX_DAYS);
    markDays(days, "rebuild");
    // The runner includes today when asked for it (the nightly runner stops at yesterday).
    void serial("rebuild", async () => {
      const ctx = context();
      const today = localDayOf(ctx.nowMs, zone);
      const wanted = new Set(days.filter((d) => d <= today));
      await buildDays([...dirtyDays(today), ...wanted], ctx);
    }).catch(() => undefined);
    return { days: days.length };
  }

  function statsStatus(): StatsStatus {
    const now = deps.clock.now();
    const dirty = db
      .select({ n: sql<number>`count(*)`, oldest: sql<string | null>`min(${rollupDirty.day})` })
      .from(rollupDirty)
      .get();
    let queueMs = 0;
    for (const list of queue.values()) for (const i of list) queueMs += i.end - i.start;
    const marks = [...watermarks.values()];
    return {
      lastMinutePassMs,
      lastNightlyMs,
      lastNightlyDurationMs,
      dirtyDays: Number(dirty?.n ?? 0),
      oldestDirtyDay: dirty?.oldest ?? null,
      queueMinutes: Math.round(queueMs / MINUTE_MS),
      lagMs: marks.length === 0 ? null : Math.max(0, now - Math.min(...marks)),
      lastError,
      timezone: zone,
      alertsSent24h: alerts.sent24h(),
    };
  }

  const guard = (name: string, fn: () => Promise<unknown>) => () =>
    fn().catch((err: unknown) => log.debug({ err, job: name }, "statistics job failed"));

  return {
    name: "stats",
    async start() {
      if (state === "running") return;
      stopping = false;
      unsubscribe = deps.events.subscribe(onEvent);
      const s = deps.scheduler;
      const startup = s.every(
        "stats.startup",
        DAY_MS,
        guard("startup", async () => {
          startup.cancel();
          await runDirty({ today: true });
        }),
        { initialDelayMs: options.startupDelayMs },
      );
      tasks = [
        startup,
        s.every("stats.minutes", options.minuteIntervalMs, guard("minutes", runMinutes), {
          initialDelayMs: options.startupDelayMs,
        }),
        s.every("stats.today", options.todayIntervalMs, guard("today", runToday), {
          initialDelayMs: options.startupDelayMs + options.minuteIntervalMs,
        }),
        s.every("stats.heat", options.heatIntervalMs, guard("heat", runHeat)),
        s.dailyAt("stats.nightly", options.nightlyAt, guard("nightly", runNightly)),
        s.every("stats.alerts", options.alertIntervalMs, guard("alerts", alerts.longBarkTick)),
        s.every(
          "stats.barkwatch",
          options.barkWatchIntervalMs,
          guard("bark watch", () => serial("bark watch", alerts.barkWatch)),
        ),
      ];
      state = "running";
      log.info({ timezone: zone }, "statistics started");
    },
    async stop() {
      stopping = true;
      unsubscribe?.();
      unsubscribe = null;
      for (const task of tasks) task.cancel();
      tasks = [];
      await chain;
      state = "stopped";
    },
    status: () => ({
      name: "stats",
      state: state === "running" && lastError !== null ? "degraded" : state,
      detail: state === "running" && lastError !== null ? "last statistics job failed" : null,
    }),
    mark,
    rebuild,
    statsStatus,
    timezone: () => zone,
    runMinutes,
    runToday,
    runHeat,
    runNightly,
    runDirty,
    idle: async () => {
      let seen: Promise<unknown>;
      do {
        seen = chain;
        await seen;
      } while (seen !== chain);
    },
    alerts,
  };
}

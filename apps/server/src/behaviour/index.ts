// Behaviour service (phase 6, docs/phase6-design.md s3): scoring through the daemon's head
// (scorer.ts), segments (segments.ts), the prune (prune.ts), the export and the status. Owned by
// the analytics area, which hands it the daemon's hello, its send and its `behaviour.result`
// messages; started and stopped with it (also while the daemon is off, so labels, the export
// and the prune keep working). Every failure is caught at the task boundary: behaviour never
// stops recording, detection, identity or barks.
import { behaviourSamples, behaviourWindows, type DbHandle } from "@doggodash/db";
import {
  BEHAVIOUR_CLASSES,
  type BehaviourClass,
  type BehaviourSettings,
  type BehaviourStatus,
  defaultBehaviourSettings,
  type Settings,
} from "@doggodash/shared";
import type { BehaviourHeadInfo, BehaviourResult } from "@doggodash/shared/daemon";
import { eq, gte, sql } from "drizzle-orm";
import type { EventBus } from "../http/events.js";
import type { Logger } from "../log.js";
import type { Clock, ScheduledTask, Scheduler } from "../scheduler.js";
import { BehaviourExporter } from "./export.js";
import { BEHAVIOUR_PRUNE_DELAY_MS, BEHAVIOUR_PRUNE_INTERVAL_MS, pruneBehaviour } from "./prune.js";
import { BehaviourScorer, SCORE_TICK_MS, type Send } from "./scorer.js";
import { moveBehaviourSegments, replaceBehaviourSegments } from "./segments.js";
import { DEFAULT_WINDOW_SHAPE } from "./windows.js";

export interface BehaviourDeps {
  db: DbHandle;
  log: Logger;
  clock: Clock;
  events: EventBus;
  scheduler: Scheduler;
  settings: { get(): Settings; onChange?(listener: (s: Settings) => void): () => void };
  paths: { exportsDir: string };
}

export interface BehaviourOptions {
  scoreTickMs?: number;
  pruneIntervalMs?: number;
}

/** What the daemon's hello says about behaviour. */
export interface BehaviourDaemonInfo {
  head: BehaviourHeadInfo | null;
  /** The daemon has an embedder (behaviour samples need one). */
  embedder: boolean;
}

export interface BehaviourService {
  start(): void;
  stop(): void;
  /** On every hello. */
  setDaemon(info: BehaviourDaemonInfo): void;
  /** The connected daemon's send; null on disconnect. */
  setSender(send: Send | null): void;
  /** A `behaviour.result` from the daemon. */
  onResult(result: BehaviourResult): void;
  status(): BehaviourStatus;
  /** sha256 of the daemon's head (the last hello's), or null. */
  headSha(): string | null;
  /** Score now (tests; the scheduler runs it every SCORE_TICK_MS). */
  scoreNow(): void;
  /** Prune now; returns the samples deleted. */
  prune(): number;
  readonly exporter: BehaviourExporter;
}

export function behaviourSettingsOf(settings: Settings): BehaviourSettings {
  return settings.analytics.behaviour ?? defaultBehaviourSettings();
}

const isClass = (c: string): c is BehaviourClass =>
  (BEHAVIOUR_CLASSES as readonly string[]).includes(c);

export function createBehaviour(
  deps: BehaviourDeps,
  options: BehaviourOptions = {},
): BehaviourService {
  const log = deps.log.child({ component: "behaviour" });
  const settings = () => behaviourSettingsOf(deps.settings.get());
  let daemon: BehaviourDaemonInfo | null = null;
  let scoreTask: ScheduledTask | null = null;
  let pruneTask: ScheduledTask | null = null;
  const unsubscribe: (() => void)[] = [];
  let hysteresisKey = "";

  const scorer = new BehaviourScorer({
    db: deps.db,
    log,
    now: () => deps.clock.now(),
    settings,
    onSegments: (trackId) => deps.events.emit({ type: "activity.updated", trackId }),
  });

  const exporter = new BehaviourExporter({
    db: deps.db.db,
    exportsDir: deps.paths.exportsDir,
    log,
    now: () => deps.clock.now(),
    shape: () => {
      const head = scorer.head;
      return head ? { windowSteps: head.windowSteps, stepHz: head.stepHz } : DEFAULT_WINDOW_SHAPE;
    },
    weakLabelMinScore: () => deps.settings.get().vlm?.weakLabelMinScore ?? 0.8,
  });

  function safely(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      log.error({ err }, what);
    }
  }

  const keyOf = (s: BehaviourSettings) =>
    JSON.stringify([s.enterScore, s.enterWindows, s.leaveScore]);

  /** The hysteresis changed: re-derive the segments of every track scored by the current head. */
  function rederiveAll(): void {
    const sha = scorer.head?.sha256;
    if (!sha) return;
    const s = settings();
    const ids = deps.db.db
      .selectDistinct({ trackId: behaviourWindows.trackId })
      .from(behaviourWindows)
      .where(eq(behaviourWindows.headSha, sha))
      .all()
      .map((r) => r.trackId);
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      deps.db.db.transaction((tx) => {
        for (const id of chunk) replaceBehaviourSegments(tx, id, sha, s);
      });
    }
    for (const id of ids) deps.events.emit({ type: "activity.updated", trackId: id });
    if (ids.length > 0) log.info({ tracks: ids.length }, "behaviour segments re-derived");
  }

  function prune(): number {
    return pruneBehaviour({ db: deps.db, nowMs: deps.clock.now(), settings: settings(), log });
  }

  return {
    start() {
      if (scoreTask) return;
      hysteresisKey = keyOf(settings());
      scoreTask = deps.scheduler.every(
        "behaviour.score",
        options.scoreTickMs ?? SCORE_TICK_MS,
        () => safely("behaviour scoring failed", () => scorer.tick()),
      );
      pruneTask = deps.scheduler.every(
        "behaviour.prune",
        options.pruneIntervalMs ?? BEHAVIOUR_PRUNE_INTERVAL_MS,
        () => safely("behaviour prune failed", () => void prune()),
        {
          initialDelayMs: Math.min(
            BEHAVIOUR_PRUNE_DELAY_MS,
            options.pruneIntervalMs ?? BEHAVIOUR_PRUNE_DELAY_MS,
          ),
        },
      );
      unsubscribe.push(
        deps.events.on("track.identity", (event) =>
          safely("could not move behaviour segments", () =>
            moveBehaviourSegments(
              deps.db.db,
              event.trackId,
              event.status === "dog" ? event.dogId : null,
            ),
          ),
        ),
      );
      if (deps.settings.onChange) {
        unsubscribe.push(
          deps.settings.onChange((next) => {
            const key = keyOf(behaviourSettingsOf(next));
            if (key === hysteresisKey) return;
            hysteresisKey = key;
            safely("could not re-derive behaviour segments", rederiveAll);
          }),
        );
      }
    },
    stop() {
      scoreTask?.cancel();
      scoreTask = null;
      pruneTask?.cancel();
      pruneTask = null;
      for (const off of unsubscribe.splice(0)) off();
      scorer.setSender(null);
    },
    setDaemon(info) {
      daemon = info;
      scorer.setHead(info.head);
    },
    setSender(send) {
      scorer.setSender(send);
    },
    onResult(result) {
      safely("could not apply a behaviour result", () => scorer.onResult(result));
    },
    headSha: () => scorer.head?.sha256 ?? null,
    scoreNow() {
      scorer.tick();
    },
    prune,
    exporter,
    status() {
      const s = settings();
      const head = scorer.head;
      const stats = scorer.stats();
      const samples24h =
        deps.db.db
          .select({ n: sql<number>`count(*)` })
          .from(behaviourSamples)
          .where(gte(behaviourSamples.tsMs, deps.clock.now() - 86_400_000))
          .get()?.n ?? 0;
      let state: BehaviourStatus["state"];
      let reason: string | null = null;
      if (s.sampleHz === 0) {
        state = "off";
        reason = "behaviour sampling is off (sampleHz 0)";
      } else if (daemon !== null && !daemon.embedder) {
        state = "off";
        reason = "dd-daemon has no embedder";
      } else if (head === null) {
        state = "no_head";
        reason = daemon === null ? "dd-daemon not connected yet" : "no behaviour head loaded";
      } else if (
        stats.lastRefusal?.status === "no_head" &&
        /model|sha/i.test(stats.lastRefusal.reason ?? "")
      ) {
        state = "wrong_models";
        reason = stats.lastRefusal.reason;
      } else {
        state = "ready";
        reason = stats.lastRefusal ? `dd-daemon answered ${stats.lastRefusal.status}` : null;
      }
      const classes = head?.classes.filter(isClass) ?? [];
      return {
        state,
        reason,
        head:
          head && classes.length > 0
            ? {
                sha256: head.sha256,
                classes,
                windowSteps: Math.min(32, Math.max(1, head.windowSteps)),
                trainedOn: null,
              }
            : null,
        windowsPerMin: stats.windowsPerMin,
        backlog: stats.backlog,
        samples24h,
      };
    },
  };
}

export { registerBehaviourRoutes } from "./routes.js";

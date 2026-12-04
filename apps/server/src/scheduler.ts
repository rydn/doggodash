import type { Logger } from "./log.js";

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export interface ScheduledTask {
  readonly name: string;
  /** Stop scheduling; a run in progress finishes. */
  cancel(): void;
  /** Run now (waits for a run in progress first); the regular schedule continues. */
  runNow(): Promise<void>;
}

export interface DailyTime {
  /** Local time of day. */
  hour: number;
  minute: number;
}

export interface EveryOptions {
  /** Delay before the first run (default: one interval). 0 runs it right away. */
  initialDelayMs?: number;
}

/** Next local occurrence of hour:minute strictly after `fromMs`. DST is handled by Date. */
export function nextDailyRun(fromMs: number, at: DailyTime): number {
  const next = new Date(fromMs);
  next.setHours(at.hour, at.minute, 0, 0);
  if (next.getTime() <= fromMs) {
    next.setDate(next.getDate() + 1);
    next.setHours(at.hour, at.minute, 0, 0);
  }
  return next.getTime();
}

/**
 * Timers of every area in one place, so shutdown can cancel them and wait for running jobs.
 * Runs of one task never overlap (the next run is scheduled after the previous one finished) and
 * a failing run is logged, not thrown.
 */
export class Scheduler {
  readonly #log: Logger;
  readonly #clock: Clock;
  readonly #tasks = new Set<TaskImpl>();
  #stopped = false;

  constructor(options: { log: Logger; clock?: Clock }) {
    this.#log = options.log;
    this.#clock = options.clock ?? systemClock;
  }

  /** Run `fn` every `intervalMs` (measured from the end of the previous run). */
  every(
    name: string,
    intervalMs: number,
    fn: () => unknown,
    options: EveryOptions = {},
  ): ScheduledTask {
    const first = options.initialDelayMs ?? intervalMs;
    return this.#add(name, fn, (isFirst) => (isFirst ? first : intervalMs));
  }

  /** Run `fn` daily at a local time of day. */
  dailyAt(name: string, at: DailyTime, fn: () => unknown): ScheduledTask {
    return this.#add(name, fn, () => {
      const now = this.#clock.now();
      return nextDailyRun(now, at) - now;
    });
  }

  get names(): string[] {
    return [...this.#tasks].map((t) => t.name);
  }

  /** Cancel every task and wait for runs in progress. */
  async stop(): Promise<void> {
    this.#stopped = true;
    const tasks = [...this.#tasks];
    for (const task of tasks) task.cancel();
    await Promise.all(tasks.map((t) => t.idle()));
  }

  #add(name: string, fn: () => unknown, delay: (isFirst: boolean) => number): ScheduledTask {
    if (this.#stopped) throw new Error(`scheduler stopped; cannot add ${name}`);
    const task = new TaskImpl(name, fn, delay, this.#log, () => this.#tasks.delete(task));
    this.#tasks.add(task);
    task.schedule(true);
    return task;
  }
}

class TaskImpl implements ScheduledTask {
  readonly name: string;
  readonly #fn: () => unknown;
  readonly #delay: (isFirst: boolean) => number;
  readonly #log: Logger;
  readonly #onCancel: () => void;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: Promise<void> | null = null;
  #cancelled = false;

  constructor(
    name: string,
    fn: () => unknown,
    delay: (isFirst: boolean) => number,
    log: Logger,
    onCancel: () => void,
  ) {
    this.name = name;
    this.#fn = fn;
    this.#delay = delay;
    this.#log = log;
    this.#onCancel = onCancel;
  }

  schedule(isFirst: boolean): void {
    if (this.#cancelled) return;
    const ms = Math.max(0, this.#delay(isFirst));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run().then(() => this.schedule(false));
    }, ms);
    this.#timer.unref?.();
  }

  cancel(): void {
    this.#cancelled = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#onCancel();
  }

  async runNow(): Promise<void> {
    await this.idle();
    await this.#run();
  }

  async idle(): Promise<void> {
    while (this.#running) await this.#running;
  }

  #run(): Promise<void> {
    if (this.#running) return this.#running;
    const run = (async () => {
      try {
        await this.#fn();
      } catch (err) {
        this.#log.error({ err, task: this.name }, "scheduled task failed");
      }
    })();
    this.#running = run.finally(() => {
      this.#running = null;
    });
    return this.#running;
  }
}

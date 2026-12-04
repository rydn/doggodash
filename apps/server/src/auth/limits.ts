import type { Clock } from "../scheduler.js";

export type LimitCheck = { ok: true } | { ok: false; retryAfterMs: number };

/** Keys kept before expired entries are swept (an attacker cannot grow the maps without bound). */
const MAX_KEYS = 10_000;

/** Fixed-window counter per key (in memory): at most `max` hits per `windowMs`. */
export class WindowLimiter {
  readonly #hits = new Map<string, { startMs: number; count: number }>();
  readonly max: number;
  readonly windowMs: number;
  readonly #clock: Clock;

  constructor(max: number, windowMs: number, clock: Clock) {
    this.max = max;
    this.windowMs = windowMs;
    this.#clock = clock;
  }

  /** Count one hit for `key`; refused once the window's budget is used up. */
  consume(key: string): LimitCheck {
    const now = this.#clock.now();
    let entry = this.#hits.get(key);
    if (!entry || now - entry.startMs >= this.windowMs) {
      if (!entry && this.#hits.size >= MAX_KEYS) this.#sweep(now);
      entry = { startMs: now, count: 0 };
      this.#hits.set(key, entry);
    }
    if (entry.count >= this.max) {
      return { ok: false, retryAfterMs: entry.startMs + this.windowMs - now };
    }
    entry.count += 1;
    return { ok: true };
  }

  #sweep(now: number): void {
    for (const [key, entry] of this.#hits) {
      if (now - entry.startMs >= this.windowMs) this.#hits.delete(key);
    }
    // Still full (a flood of distinct keys within one window): drop the oldest.
    while (this.#hits.size >= MAX_KEYS) {
      const oldest = this.#hits.keys().next().value;
      if (oldest === undefined) break;
      this.#hits.delete(oldest);
    }
  }
}

export interface FailureDelayOptions {
  /** Consecutive failures allowed before attempts are delayed (default 5). */
  freeFailures?: number;
  /** Delay once `freeFailures` is reached; doubles with every further failure (default 1 s). */
  baseDelayMs?: number;
  /** Longest delay (default 15 min). */
  maxDelayMs?: number;
  /** A key without failures for this long starts over (default 1 h). */
  forgetAfterMs?: number;
}

/**
 * Exponential delay after consecutive failures per key (the login name): after `freeFailures`
 * failures every attempt is refused until 1 s, 2 s, 4 s, ... (capped) have passed since the last
 * failure. A success resets the key.
 */
export class FailureDelay {
  readonly #entries = new Map<
    string,
    { failures: number; lastMs: number; blockedUntilMs: number }
  >();
  readonly #free: number;
  readonly #baseMs: number;
  readonly #maxMs: number;
  readonly #forgetMs: number;
  readonly #clock: Clock;

  constructor(clock: Clock, options: FailureDelayOptions = {}) {
    this.#clock = clock;
    this.#free = options.freeFailures ?? 5;
    this.#baseMs = options.baseDelayMs ?? 1_000;
    this.#maxMs = options.maxDelayMs ?? 15 * 60_000;
    this.#forgetMs = options.forgetAfterMs ?? 60 * 60_000;
  }

  check(key: string): LimitCheck {
    const entry = this.#live(key);
    if (!entry) return { ok: true };
    const wait = entry.blockedUntilMs - this.#clock.now();
    return wait > 0 ? { ok: false, retryAfterMs: wait } : { ok: true };
  }

  failures(key: string): number {
    return this.#live(key)?.failures ?? 0;
  }

  /** Record a failure; returns the delay now imposed on the key (0 while within the free ones). */
  fail(key: string): number {
    const now = this.#clock.now();
    if (!this.#entries.has(key) && this.#entries.size >= MAX_KEYS) this.#sweep(now);
    const entry = this.#live(key) ?? { failures: 0, lastMs: now, blockedUntilMs: 0 };
    entry.failures += 1;
    entry.lastMs = now;
    const over = entry.failures - this.#free;
    const delay = over >= 0 ? Math.min(this.#baseMs * 2 ** over, this.#maxMs) : 0;
    entry.blockedUntilMs = now + delay;
    this.#entries.set(key, entry);
    return delay;
  }

  reset(key: string): void {
    this.#entries.delete(key);
  }

  #live(key: string) {
    const entry = this.#entries.get(key);
    // Forgotten once the key has been quiet (and unblocked) for forgetAfterMs.
    if (entry && this.#clock.now() - entry.blockedUntilMs >= this.#forgetMs) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry;
  }

  #sweep(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (now - entry.blockedUntilMs >= this.#forgetMs) this.#entries.delete(key);
    }
    while (this.#entries.size >= MAX_KEYS) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }
}

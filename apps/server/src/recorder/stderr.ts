// What the recorder reads from ffmpeg's stderr: lines that mean the input was lost (restart so
// the outage becomes a gap row) and a rate limiter so a warning repeated 70 times a second does
// not flood server.log.

/**
 * The RTSP input stopped delivering data (ffmpeg keeps running and would resume on go2rtc's
 * reconnected session, recording no gap and dropping audio). ffmpeg 8 prints e.g.
 * "[rtsp @ 0x...] Failed reading RTSP data: Operation timed out".
 */
const INPUT_LOST = /Failed reading RTSP data|RTSP data: Operation timed out/i;

/**
 * Timestamp warnings of a session that resumed after an outage shorter than the RTSP timeout:
 * "[aist#0:1/pcm_alaw @ ...] DTS 123, next:456 st:1 invalid dropping", "Non-monotonic DTS ...".
 */
const TIMESTAMP_JUMP = /invalid dropping|Non-monotonic DTS|DTS discontinuity/i;

export type FfmpegLineKind = "input-lost" | "timestamp-jump" | null;

export function classifyFfmpegLine(line: string): FfmpegLineKind {
  if (INPUT_LOST.test(line)) return "input-lost";
  if (TIMESTAMP_JUMP.test(line)) return "timestamp-jump";
  return null;
}

/** Same line apart from addresses and numbers: "[rtsp @ 0x1] DTS 5" ~ "[rtsp @ 0x2] DTS 9". */
export function lineKey(line: string): string {
  return line.replace(/0x[0-9a-f]+/gi, "#").replace(/\d+/g, "#");
}

export interface LineLimiterOptions {
  /** Lines with the same key logged per window; later ones are counted. */
  maxPerWindow: number;
  windowMs: number;
  now: () => number;
  /** Called for each line that may be logged, and once per window with the count suppressed. */
  emit: (line: string, suppressed?: number) => void;
}

interface KeyWindow {
  startMs: number;
  logged: number;
  suppressed: number;
  sample: string;
}

const MAX_KEYS = 256;

/** Logs the first lines of each kind per window, then one "repeated N times" summary. */
export class LineLimiter {
  readonly #o: LineLimiterOptions;
  readonly #windows = new Map<string, KeyWindow>();

  constructor(options: LineLimiterOptions) {
    this.#o = options;
  }

  push(line: string): void {
    const now = this.#o.now();
    const key = lineKey(line);
    let w = this.#windows.get(key);
    if (w && now - w.startMs >= this.#o.windowMs) {
      this.#flushOne(w);
      w = undefined;
    }
    if (!w) {
      if (this.#windows.size >= MAX_KEYS) this.#expire(now);
      w = { startMs: now, logged: 0, suppressed: 0, sample: line };
      this.#windows.set(key, w);
    }
    if (w.logged < this.#o.maxPerWindow) {
      w.logged += 1;
      this.#o.emit(line);
    } else {
      w.suppressed += 1;
      w.sample = line;
    }
  }

  /** Report what was suppressed (child exit, shutdown) and forget all windows. */
  flush(): void {
    for (const w of this.#windows.values()) this.#flushOne(w);
    this.#windows.clear();
  }

  #flushOne(w: KeyWindow): void {
    if (w.suppressed > 0) this.#o.emit(w.sample, w.suppressed);
    w.suppressed = 0;
  }

  #expire(now: number): void {
    for (const [key, w] of this.#windows) {
      if (now - w.startMs >= this.#o.windowMs) {
        this.#flushOne(w);
        this.#windows.delete(key);
      }
    }
    // Still full: many distinct lines inside one window. Drop the oldest.
    while (this.#windows.size >= MAX_KEYS) {
      const first = this.#windows.entries().next().value;
      if (!first) break;
      this.#flushOne(first[1]);
      this.#windows.delete(first[0]);
    }
  }
}

// T1: pure relative-time formatting and the shared "now" store (components/ui/time.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatAbsolute,
  formatClock,
  nowStore,
  relativeTime,
  toMs,
} from "../src/components/ui/time.js";

// Local-time fixtures so the expectations hold in any TZ.
const at = (d: number, h: number, m: number, month = 11, year = 2026) =>
  new Date(year, month, d, h, m).getTime();
const NOW = at(7, 15, 30); // Mon 7 Dec 2026 15:30

describe("relativeTime", () => {
  it("reads 'now' within 45 s either side", () => {
    expect(relativeTime(NOW, NOW)).toBe("now");
    expect(relativeTime(NOW - 44_000, NOW)).toBe("now");
    expect(relativeTime(NOW + 30_000, NOW)).toBe("now");
  });

  it("counts minutes under an hour", () => {
    expect(relativeTime(NOW - 50_000, NOW)).toBe("1 min ago");
    expect(relativeTime(NOW - 2 * 60_000, NOW)).toBe("2 min ago");
    expect(relativeTime(NOW - 59 * 60_000, NOW)).toBe("59 min ago");
  });

  it("counts hours the same day", () => {
    expect(relativeTime(at(7, 14, 30), NOW)).toBe("1 h ago");
    expect(relativeTime(at(7, 0, 5), NOW)).toBe("15 h ago");
  });

  it("uses yesterday, weekday and date labels for older times", () => {
    expect(relativeTime(at(6, 14, 5), NOW)).toBe("yesterday 14:05");
    expect(relativeTime(at(6, 23, 59), NOW)).toBe("yesterday 23:59");
    expect(relativeTime(at(3, 9, 0), NOW)).toBe("Thu 09:00");
    expect(relativeTime(at(30, 8, 15, 10), NOW)).toBe("30 Nov 08:15");
    expect(relativeTime(at(12, 8, 15, 2, 2025), NOW)).toBe("12 Mar 2025");
  });

  it("handles the future", () => {
    expect(relativeTime(NOW + 5 * 60_000, NOW)).toBe("in 5 min");
    expect(relativeTime(at(7, 18, 0), NOW)).toBe("today 18:00");
  });
});

describe("formatting helpers", () => {
  it("formats a 24 h clock", () => {
    expect(formatClock(at(7, 9, 5))).toBe("09:05");
  });

  it("formats absolute labels", () => {
    expect(formatAbsolute(at(7, 9, 5), NOW)).toBe("today 09:05");
    expect(formatAbsolute(at(6, 9, 5), NOW)).toBe("yesterday 09:05");
  });

  it("parses inputs", () => {
    expect(toMs(NOW)).toBe(NOW);
    expect(toMs(new Date(NOW))).toBe(NOW);
    expect(toMs(new Date(NOW).toISOString())).toBe(NOW);
    expect(Number.isNaN(toMs("nope"))).toBe(true);
  });
});

describe("nowStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares one store per interval, ticks while subscribed and stops after", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const store = nowStore(1_000);
    expect(nowStore(1_000)).toBe(store);
    const seen: number[] = [];
    const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()));
    vi.advanceTimersByTime(3_000);
    expect(seen).toEqual([NOW + 1_000, NOW + 2_000, NOW + 3_000]);
    unsubscribe();
    vi.advanceTimersByTime(3_000);
    expect(seen).toHaveLength(3);
    // Idle store catches up lazily on read.
    expect(store.getSnapshot()).toBe(NOW + 6_000);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextDailyRun, Scheduler } from "../src/scheduler.js";
import { silentLogger } from "./helpers.js";

describe("Scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs a task every interval without overlapping runs", async () => {
    const scheduler = new Scheduler({ log: silentLogger() });
    let runs = 0;
    let active = 0;
    let maxActive = 0;
    scheduler.every("job", 1000, async () => {
      runs += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 1500));
      active -= 1;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(runs).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(1);
    // Next run 1000 ms after the 1500 ms run finished.
    await vi.advanceTimersByTimeAsync(2499);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(2);
    expect(maxActive).toBe(1);
    const stopped = scheduler.stop();
    await vi.advanceTimersByTimeAsync(1500);
    await stopped;
    expect(runs).toBe(2);
  });

  it("supports an immediate first run and survives failures", async () => {
    const scheduler = new Scheduler({ log: silentLogger() });
    let runs = 0;
    scheduler.every(
      "flaky",
      1000,
      () => {
        runs += 1;
        throw new Error("boom");
      },
      { initialDelayMs: 0 },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runs).toBe(2);
    await scheduler.stop();
  });

  it("stop() cancels timers and waits for a run in progress", async () => {
    const scheduler = new Scheduler({ log: silentLogger() });
    let finished = false;
    const task = scheduler.every("slow", 10_000, async () => {
      await new Promise((r) => setTimeout(r, 500));
      finished = true;
    });
    void task.runNow();
    const stopped = scheduler.stop();
    await vi.advanceTimersByTimeAsync(500);
    await stopped;
    expect(finished).toBe(true);
    expect(scheduler.names).toEqual([]);
    expect(() => scheduler.every("late", 1, () => {})).toThrow(/stopped/);
  });

  it("dailyAt fires at the next local time of day", async () => {
    vi.setSystemTime(new Date(2026, 11, 3, 3, 0, 0));
    const scheduler = new Scheduler({ log: silentLogger() });
    const fired: number[] = [];
    scheduler.dailyAt("backup", { hour: 3, minute: 30 }, () => {
      fired.push(Date.now());
    });
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(fired).toEqual([new Date(2026, 11, 3, 3, 30).getTime()]);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(fired).toHaveLength(2);
    await scheduler.stop();
  });
});

describe("nextDailyRun", () => {
  it("picks today when still ahead, else tomorrow", () => {
    const at = { hour: 3, minute: 30 };
    expect(nextDailyRun(new Date(2026, 0, 1, 1, 0).getTime(), at)).toBe(
      new Date(2026, 0, 1, 3, 30).getTime(),
    );
    expect(nextDailyRun(new Date(2026, 0, 1, 3, 30).getTime(), at)).toBe(
      new Date(2026, 0, 2, 3, 30).getTime(),
    );
  });
});

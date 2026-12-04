// Statistics page URL state (pages/stats/stats-search.ts).
import { describe, expect, it } from "vitest";
import {
  addDays,
  DEFAULT_RANGE_DAYS,
  daySpan,
  isStatsDay,
  parseStatsSearch,
  patchStatsSearch,
  statsRange,
  statsTab,
  switchStatsTab,
} from "../src/pages/stats/stats-search.js";

describe("parseStatsSearch", () => {
  it("keeps valid values and drops the rest", () => {
    expect(
      parseStatsSearch({
        tab: "activity",
        day: "2026-11-24",
        from: "2026-11-01",
        to: "2026-11-24",
        dog: 2,
        camera: "fake-1",
        preset: 0,
        period: "night",
      }),
    ).toEqual({
      tab: "activity",
      day: "2026-11-24",
      from: "2026-11-01",
      to: "2026-11-24",
      dog: 2,
      camera: "fake-1",
      preset: 0,
      period: "night",
    });
    expect(
      parseStatsSearch({
        tab: "overview",
        day: "2026-02-30",
        from: "yesterday",
        dog: 0,
        camera: "../etc",
        preset: -1,
        period: "all",
        extra: 1,
      }),
    ).toEqual({});
  });

  it("accepts the unknown, hidden and other dog keys but not household or person", () => {
    expect(parseStatsSearch({ dog: "-1" }).dog).toBe(-1);
    expect(parseStatsSearch({ dog: -2 }).dog).toBe(-2);
    expect(parseStatsSearch({ dog: -3 }).dog).toBe(-3);
    expect(parseStatsSearch({ dog: -4 }).dog).toBeUndefined();
    expect(parseStatsSearch({ dog: 1.5 }).dog).toBeUndefined();
  });
});

describe("patchStatsSearch and tabs", () => {
  it("clears a value with undefined and the preset when the camera changes", () => {
    const search = parseStatsSearch({ tab: "places", camera: "fake-1", preset: 3, dog: 1 });
    expect(patchStatsSearch(search, { dog: undefined })).toEqual({
      tab: "places",
      camera: "fake-1",
      preset: 3,
    });
    expect(patchStatsSearch(search, { camera: "fake-2" })).toEqual({
      tab: "places",
      camera: "fake-2",
      dog: 1,
    });
    expect(patchStatsSearch(search, { camera: "fake-2", preset: 1 }).preset).toBe(1);
  });

  it("never writes the overview tab and keeps the filters across tabs", () => {
    expect(statsTab({})).toBe("overview");
    const search = { tab: "activity" as const, dog: 1, from: "2026-11-01" };
    expect(switchStatsTab(search, "overview")).toEqual({ dog: 1, from: "2026-11-01" });
    expect(switchStatsTab({ dog: 1 }, "barks")).toEqual({ tab: "barks", dog: 1 });
  });
});

describe("day helpers", () => {
  it("adds calendar days across months, years and DST changes", () => {
    expect(addDays("2026-11-24", 1)).toBe("2026-11-25");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
    expect(() => addDays("2026-02-30", 1)).toThrow();
    expect(daySpan("2026-11-01", "2026-11-24")).toBe(24);
    expect(daySpan("2026-11-24", "2026-11-01")).toBeLessThan(1);
    expect(isStatsDay("2024-02-29")).toBe(true);
    expect(isStatsDay("2026-02-29")).toBe(false);
  });

  it("defaults the range to the last week, swaps reversed ranges and caps long ones", () => {
    expect(statsRange({}, "2026-11-24", 31)).toEqual({ from: "2026-11-18", to: "2026-11-24" });
    expect(daySpan("2026-11-18", "2026-11-24")).toBe(DEFAULT_RANGE_DAYS);
    expect(statsRange({ from: "2026-11-01" }, "2026-11-24", 31)).toEqual({
      from: "2026-11-01",
      to: "2026-11-07",
    });
    expect(statsRange({ from: "2026-11-24", to: "2026-11-20" }, "2026-11-30", 31)).toEqual({
      from: "2026-11-20",
      to: "2026-11-24",
    });
    expect(statsRange({ from: "2026-01-01", to: "2026-11-24" }, "2026-11-30", 31)).toEqual({
      from: "2026-10-25",
      to: "2026-11-24",
    });
  });
});

import { describe, expect, it } from "vitest";
import {
  type BaselineInput,
  DEFAULT_ANOMALY_SETTINGS,
  evaluateBaselines,
  evaluateWindow,
  FLOOR_ABS,
  type HistoryDay,
  mad,
  median,
  modifiedZ,
  ratioText,
  robustSigma,
  validHistory,
} from "../../src/stats/baselines.js";
import { addDays } from "../../src/stats/time.js";

const MIN = 60_000;
const DAY = "2026-06-30";

/** values[0] is yesterday, values[1] the day before, and so on. */
function history(values: number[], over: Partial<HistoryDay> = {}): HistoryDay[] {
  return values.map((value, i) => ({
    day: addDays(DAY, -(i + 1)),
    value,
    coverage: 1,
    partial: false,
    ...over,
  }));
}

function input(
  value: number,
  hist: HistoryDay[],
  over: Partial<BaselineInput> = {},
): BaselineInput {
  return {
    day: DAY,
    value,
    coverage: 1,
    history: hist,
    floorAbs: FLOOR_ABS.barkMs,
    settings: DEFAULT_ANOMALY_SETTINGS,
    ...over,
  };
}

// 28 synthetic days of barking around 4 minutes a day.
const BARK_28 = Array.from({ length: 28 }, (_, i) => (3 + (i % 5) * 0.5) * MIN);

describe("robust statistics", () => {
  it("median and MAD", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([1, Number.NaN, 3])).toBe(2);
    expect(mad([1, 2, 3, 4, 100])).toBe(1);
    expect(mad([5, 5, 5])).toBe(0);
    expect(mad([])).toBeNull();
  });

  it("sigma has a MAD term, an absolute floor and a share of the median", () => {
    expect(robustSigma(100, 10, 1)).toBeCloseTo(14.826);
    expect(robustSigma(100, 0, 1)).toBe(10);
    expect(robustSigma(5, 0, 3)).toBe(3);
    expect(modifiedZ(30, 10, 0, 5)).toBe(4);
    expect(modifiedZ(1, 0, 0, 0)).toBeNull();
  });

  it("ratio text", () => {
    expect(ratioText(12 * MIN, 4 * MIN, FLOOR_ABS.barkMs)).toBe("3.0x usual");
    expect(ratioText(2 * MIN, 0, FLOOR_ABS.barkMs)).toBe("new");
    expect(ratioText(10_000, 0, FLOOR_ABS.barkMs)).toBeNull();
  });
});

describe("valid history", () => {
  it("keeps only the window before the day, with enough coverage and no horizon flag", () => {
    const hist = [
      ...history([1, 2, 3, 4, 5, 6, 7, 8]),
      { day: DAY, value: 999, coverage: 1, partial: false }, // today: never its own history
      { day: addDays(DAY, 1), value: 999, coverage: 1, partial: false },
    ];
    hist[1] = { ...(hist[1] as HistoryDay), coverage: 0.5 };
    hist[2] = { ...(hist[2] as HistoryDay), partial: true };
    hist[3] = { ...(hist[3] as HistoryDay), coverage: null };
    expect(validHistory(DAY, hist, 7, 0.8)).toEqual([1, 5, 6, 7]);
    expect(validHistory(DAY, hist, 28, 0.8)).toEqual([1, 5, 6, 7, 8]);
  });
});

describe("flags", () => {
  it("is insufficient below minDays and still reports what it has", () => {
    const f = evaluateWindow(input(30 * MIN, history(BARK_28.slice(0, 4))), 7);
    expect(f.state).toBe("insufficient");
    expect(f.validDays).toBe(4);
    expect(f.median).toBeGreaterThan(0);
    expect(f.z).not.toBeNull();
    const empty = evaluateWindow(input(30 * MIN, []), 28);
    expect(empty).toEqual({
      window: 28,
      state: "insufficient",
      median: 0,
      mad: 0,
      z: null,
      ratio: null,
      validDays: 0,
    });
  });

  it("flags a 3x barking day high in both windows", () => {
    const hist = history(BARK_28);
    const m = median(BARK_28) as number;
    const r = evaluateBaselines(input(3 * m, hist));
    expect(r.w7.state).toBe("high");
    expect(r.w28.state).toBe("high");
    expect(r.w28.validDays).toBe(28);
    expect(r.w28.ratio).toBe(3);
    expect(r.headline).toBe(r.w28);
  });

  it("a usual day is normal", () => {
    const m = median(BARK_28) as number;
    expect(evaluateBaselines(input(m * 1.2, history(BARK_28))).headline.state).toBe("normal");
  });

  it("high needs the ratio and the absolute floor, not only z", () => {
    // Very stable history: z is huge for a small change, but 1.5x is below minRatio.
    const flat = history(new Array(28).fill(10 * MIN));
    expect(evaluateWindow(input(15 * MIN, flat), 28).state).toBe("normal");
    // Tiny history: 4x the median but under the 60 s absolute floor.
    const tiny = history(new Array(28).fill(5_000));
    const f = evaluateWindow(input(20_000, tiny), 28);
    expect(f.ratio).toBe(4);
    expect(f.state).toBe("normal");
  });

  it("low needs the day's own coverage (an outage is not a lazy dog)", () => {
    const active = history(new Array(28).fill(60 * MIN));
    const settings = DEFAULT_ANOMALY_SETTINGS;
    const base = { floorAbs: FLOOR_ABS.activeMs, settings };
    expect(evaluateWindow(input(10 * MIN, active, base), 28).state).toBe("low");
    expect(evaluateWindow(input(10 * MIN, active, { ...base, coverage: 0.5 }), 28).state).toBe(
      "normal",
    );
    expect(evaluateWindow(input(10 * MIN, active, { ...base, coverage: null }), 28).state).toBe(
      "normal",
    );
    // Half the usual is not low enough when the floor is not crossed either.
    expect(evaluateWindow(input(45 * MIN, active, base), 28).state).toBe("normal");
  });

  it("headline falls back to 7 days until 28 days have enough valid days", () => {
    const hist = history(BARK_28.slice(0, 10));
    const m = median(BARK_28.slice(0, 10)) as number;
    const r = evaluateBaselines(input(4 * m, hist));
    expect(r.w28.state).toBe("insufficient");
    expect(r.w7.state).toBe("high");
    expect(r.headline).toBe(r.w7);
  });

  it("low-coverage history days do not count towards minDays", () => {
    const hist = history(BARK_28, { coverage: 0.5 });
    const r = evaluateBaselines(input(30 * MIN, hist));
    expect(r.w7.validDays).toBe(0);
    expect(r.headline.state).toBe("insufficient");
  });

  it("a zero median gives no ratio and uses the floor as sigma", () => {
    const quiet = history(new Array(28).fill(0));
    const f = evaluateWindow(input(5 * MIN, quiet), 28);
    expect(f.ratio).toBeNull();
    expect(f.z).toBe(5);
    expect(f.state).toBe("high");
  });

  it("settings change the sensitivity", () => {
    const m = median(BARK_28) as number;
    const strict = { ...DEFAULT_ANOMALY_SETTINGS, minRatio: 4 };
    expect(evaluateWindow(input(3 * m, history(BARK_28), { settings: strict }), 28).state).toBe(
      "normal",
    );
  });
});

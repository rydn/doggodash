// Activity tab math (pages/stats/activity-math.ts): uPlot columns, the usual level, the polar
// option and the range grade.
import { STATS_SERIES_MAX_SPAN_MS } from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import {
  activeByHour,
  activityData,
  activityPlotOptions,
  bucketAt,
  daysWindow,
  hourPolarOption,
  rangeMs,
  splitDays,
  unstackedAt,
  usualByHour,
  withAlpha,
} from "../src/pages/stats/activity-math.js";
import { coverageNotice, gradeOf, rangeGrade } from "../src/pages/stats/QualityChip.js";
import {
  qualityFixture,
  STATS_TZ,
  seriesFixture,
  statsDayFixture,
  statsDayStart,
  zeros24,
} from "./stats-fixtures.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** 09:00 of 2026-11-24 in the stats zone (not the test process's zone). */
const nineAm = (statsDayStart("2026-11-24") + 9 * HOUR) / 1000;

describe("ranges", () => {
  it("covers whole days of the stats zone and caps the series span", () => {
    const { fromMs, toMs } = rangeMs("2026-11-24", "2026-11-24", STATS_TZ);
    expect(fromMs).toBe(statsDayStart("2026-11-24"));
    expect(toMs).toBe(statsDayStart("2026-11-25"));
    // The browser-local day would be a different window.
    expect(fromMs).not.toBe(new Date(2026, 10, 24).getTime());
    const long = rangeMs("2026-10-01", "2026-10-31", STATS_TZ);
    expect(long.toMs - long.fromMs).toBeLessThanOrEqual(STATS_SERIES_MAX_SPAN_MS);
  });

  it("asks for 28 days of history and splits it from the range", () => {
    expect(daysWindow("2026-11-18", "2026-11-24")).toEqual({
      from: "2026-10-21",
      to: "2026-11-24",
    });
    const days = [statsDayFixture("2026-11-17"), statsDayFixture("2026-11-18")];
    const { history, range } = splitDays(days, "2026-11-18");
    expect(history.map((d) => d.day)).toEqual(["2026-11-17"]);
    expect(range.map((d) => d.day)).toEqual(["2026-11-18"]);
  });
});

describe("activityData", () => {
  const series = seriesFixture(nineAm, 300, {
    activeMs: [MIN, 2 * MIN, 0],
    restingMs: [2 * MIN, 0, 0],
    visibleMs: [4 * MIN, 2 * MIN, 0],
    analysedMs: [300_000, 150_000, 0],
  });

  it("stacks visible >= resting + active >= active in minutes", () => {
    const data = activityData(
      series,
      Array.from({ length: 24 }, () => null),
      1,
      STATS_TZ,
    );
    expect(data[0]).toEqual(series.t);
    expect(data[1]).toEqual([4, 2, 0]);
    expect(data[2]).toEqual([3, 2, 0]);
    expect(data[3]).toEqual([1, 2, 0]);
    expect(unstackedAt(data, 0)).toEqual({ activeMs: MIN, restingMs: 2 * MIN, visibleMs: 4 * MIN });
  });

  it("never draws visible below the stacked parts", () => {
    const odd = seriesFixture(nineAm, 60, { activeMs: [MIN], restingMs: [MIN], visibleMs: [MIN] });
    expect(activityData(odd, [], 1, STATS_TZ)[1]).toEqual([2]);
  });

  it("shades the analysed share of the expected camera time", () => {
    expect(activityData(series, [], 1, STATS_TZ)[5]).toEqual([1, 0.5, 0]);
    expect(activityData(series, [], 2, STATS_TZ)[5]).toEqual([0.5, 0.25, 0]);
  });

  it("scales the usual hourly level to the bucket", () => {
    const usual: (number | null)[] = Array.from({ length: 24 }, () => null);
    usual[9] = 12 * MIN; // 12 min per hour -> 1 min per 5-minute bucket
    expect(activityData(series, usual, 1, STATS_TZ)[4]).toEqual([1, 1, 1]);
  });

  it("reads the usual level at the bucket's hour in the stats zone, not the browser's", () => {
    const browserHour = new Date(nineAm * 1000).getHours();
    expect(browserHour).not.toBe(9);
    const usual: (number | null)[] = Array.from({ length: 24 }, () => null);
    usual[browserHour] = 12 * MIN;
    expect(activityData(series, usual, 1, STATS_TZ)[4]).toEqual([null, null, null]);
  });
});

describe("usualByHour", () => {
  it("is the median of each hour over days with enough coverage", () => {
    const day = (d: string, nine: number, analysed = 0.9) =>
      statsDayFixture(d, {
        hourly: {
          visibleMs: zeros24(),
          activeMs: zeros24().map((v, h) => (h === 9 ? nine : v)),
          restingMs: zeros24(),
          barkMs: zeros24(),
          barkEpisodes: zeros24(),
        },
        quality: qualityFixture({ analysed }),
      });
    const usual = usualByHour([
      day("2026-11-01", 10 * MIN),
      day("2026-11-02", 30 * MIN),
      day("2026-11-03", 20 * MIN),
      day("2026-11-04", 90 * MIN, 0.5), // an outage day is not history
    ]);
    expect(usual[9]).toBe(20 * MIN);
    expect(usual[3]).toBe(0);
    expect(usualByHour([])[9]).toBeNull();
  });
});

describe("hour polar", () => {
  it("sums active time per local hour and keeps the hour on each bar", () => {
    const totals = activeByHour([statsDayFixture("2026-11-23"), statsDayFixture("2026-11-24")]);
    expect(totals[9]).toBe(80 * MIN);
    expect(totals.reduce((a, b) => a + b, 0)).toBe(80 * MIN);
    const option = hourPolarOption(totals, "#e4572e");
    const series = (option.series as { data: { value: number; hour: number }[] }[])[0];
    expect(series?.data[9]).toEqual({ value: 80, hour: 9 });
    expect(option.tooltip).toMatchObject({ renderMode: "html", confine: true });
  });
});

describe("plot options and clicks", () => {
  it("draws the usual level dashed and the coverage on its own 0..1 scale", () => {
    const opts = activityPlotOptions(
      {
        visible: "#9aa1b2",
        resting: "#3ccf7e",
        active: "#e4572e",
        usual: "#f2b33d",
        coverage: "#5b9dff",
      },
      STATS_TZ,
    );
    // The time axis and legend show the stats zone's wall clock.
    const shown = opts.tzDate?.(nineAm);
    expect([shown?.getDate(), shown?.getHours(), shown?.getMinutes()]).toEqual([24, 9, 0]);
    expect(opts.series.map((s) => s.label)).toEqual([
      undefined,
      "Visible",
      "Resting",
      "Active",
      "Usual active",
      "Analysed",
    ]);
    expect(opts.series[4]?.dash).toEqual([6, 4]);
    expect(opts.series[5]?.scale).toBe("cov");
    expect(opts.scales?.["cov"]?.range).toEqual([0, 1]);
    expect(withAlpha("#5b9dff", 0.5)).toBe("rgba(91, 157, 255, 0.5)");
    expect(withAlpha("red", 0.5)).toBe("red");
  });

  it("snaps a click to the bucket start", () => {
    expect(bucketAt([600, 900], 950, 1, 300)).toBe(900);
    expect(bucketAt([600, 900], 1250, null, 300)).toBe(1200);
  });
});

describe("range grade", () => {
  it("grades the mean relevant coverage with the server's thresholds", () => {
    expect(gradeOf(0.95)).toBe("good");
    expect(gradeOf(0.7)).toBe("partial");
    expect(gradeOf(0.69)).toBe("poor");
    expect(rangeGrade([])).toBe("none");
    const q = (analysed: number | null, listening: number | null = 1) =>
      qualityFixture({ analysed, listening });
    expect(rangeGrade([q(1), q(0.5)])).toBe("partial");
    expect(rangeGrade([q(null), q(0.4)])).toBe("poor");
    expect(rangeGrade([q(0.4, 1)], "audio")).toBe("good");
    expect(coverageNotice("good")).toBeNull();
    expect(coverageNotice("poor")).toMatch(/Poor coverage/);
    expect(coverageNotice("none")).toMatch(/No data/);
  });
});

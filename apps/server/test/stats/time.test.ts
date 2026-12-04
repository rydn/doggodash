import { afterEach, describe, expect, it } from "vitest";
import {
  addDays,
  ceilMinute,
  DAY_MS,
  DEFAULT_NIGHT,
  dayBounds,
  dayDiff,
  dayStartMs,
  daysBetween,
  daysTouched,
  floorMinute,
  HOUR_MS,
  hourIndexInDay,
  hourlyCount,
  hourlyMs,
  hourSlots,
  isDayKey,
  isNightHour,
  isValidTimeZone,
  localDayOf,
  localHourIndex,
  localParts,
  MINUTE_MS,
  periodBounds,
  periodOf,
  resolveTimeZone,
  sumHours,
  tzOffsetMs,
  wallHourStartMs,
} from "../../src/stats/time.js";

const H = HOUR_MS;
const hours = (arr: number[]) => arr.map((v) => v / H);
const ones = (n: number) => new Array<number>(n).fill(1);

/** Whole-day hourly array of a day: 24 slots, 1 = a normal hour. */
function wholeDayHours(day: string, tz: string): number[] {
  const { startMs, endMs } = dayBounds(day, tz);
  return hours(hourlyMs([{ start: startMs, end: endMs }], day, tz));
}

describe("minutes and day keys", () => {
  it("floors and ceils to minute keys", () => {
    const t = Date.UTC(2026, 5, 1, 12, 34, 56, 789);
    expect(floorMinute(t)).toBe(Date.UTC(2026, 5, 1, 12, 34));
    expect(ceilMinute(t)).toBe(Date.UTC(2026, 5, 1, 12, 35));
    expect(ceilMinute(floorMinute(t))).toBe(floorMinute(t));
    expect(floorMinute(t) % MINUTE_MS).toBe(0);
  });

  it("does calendar arithmetic without a zone", () => {
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-01-01", -1)).toBe("2025-12-31");
    expect(dayDiff("2026-03-01", "2026-03-29")).toBe(28);
    expect(daysBetween("2026-12-30", "2027-01-02")).toEqual([
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
    expect(daysBetween("2026-01-02", "2026-01-01")).toEqual([]);
  });

  it("validates day keys", () => {
    expect(isDayKey("2026-02-28")).toBe(true);
    expect(isDayKey("2026-02-30")).toBe(false);
    expect(isDayKey("2026-2-3")).toBe(false);
    expect(() => addDays("nope", 1)).toThrow(RangeError);
  });

  it("validates and resolves zones", () => {
    expect(isValidTimeZone("Europe/London")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
    expect(resolveTimeZone("America/New_York")).toBe("America/New_York");
    expect(resolveTimeZone(null)).toBe(new Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(() => resolveTimeZone("Mars/Olympus")).toThrow(/unknown time zone/);
  });
});

// The three zones of design K4 on their 2026 DST days.
const DST_CASES = [
  {
    tz: "Europe/London",
    spring: { day: "2026-03-29", start: Date.UTC(2026, 2, 29, 0), skipped: 1 },
    fall: { day: "2026-10-25", start: Date.UTC(2026, 9, 24, 23), repeated: 1 },
  },
  {
    tz: "America/New_York",
    spring: { day: "2026-03-08", start: Date.UTC(2026, 2, 8, 5), skipped: 2 },
    fall: { day: "2026-11-01", start: Date.UTC(2026, 10, 1, 4), repeated: 1 },
  },
  {
    // Southern hemisphere: clocks go back in April and forward in October.
    tz: "Australia/Sydney",
    spring: { day: "2026-10-04", start: Date.UTC(2026, 9, 3, 14), skipped: 2 },
    fall: { day: "2026-04-05", start: Date.UTC(2026, 3, 4, 13), repeated: 2 },
  },
] as const;

describe.each(DST_CASES)("DST in $tz", ({ tz, spring, fall }) => {
  it("a normal day is 24 h with 24 one-hour slots", () => {
    const day = addDays(spring.day, -7);
    expect(dayBounds(day, tz).lengthMs).toBe(DAY_MS);
    expect(hourSlots(day, tz).map((s) => s.hour)).toEqual([...Array(24).keys()]);
    expect(wholeDayHours(day, tz)).toEqual(ones(24));
  });

  it("the spring-forward day is 23 h and its skipped hour stays 0", () => {
    const b = dayBounds(spring.day, tz);
    expect(b.startMs).toBe(spring.start);
    expect(b.lengthMs).toBe(23 * H);
    expect(hourSlots(spring.day, tz)).toHaveLength(23);
    const expected = ones(24);
    expected[spring.skipped] = 0;
    expect(wholeDayHours(spring.day, tz)).toEqual(expected);
    // The skipped wall hour starts where the next one does.
    expect(wallHourStartMs(spring.day, spring.skipped, tz)).toBe(
      wallHourStartMs(spring.day, spring.skipped + 1, tz),
    );
  });

  it("the fall-back day is 25 h and the repeated hour sums into one slot", () => {
    const b = dayBounds(fall.day, tz);
    expect(b.startMs).toBe(fall.start);
    expect(b.lengthMs).toBe(25 * H);
    const expected = ones(24);
    expected[fall.repeated] = 2;
    expect(wholeDayHours(fall.day, tz)).toEqual(expected);
    // Both occurrences of the repeated hour land in its slot.
    const first = wallHourStartMs(fall.day, fall.repeated, tz);
    expect(hourIndexInDay(first + 10 * MINUTE_MS, fall.day, tz)).toBe(fall.repeated);
    expect(hourIndexInDay(first + H + 10 * MINUTE_MS, fall.day, tz)).toBe(fall.repeated);
    expect(
      hourlyCount([first + 1, first + H + 1, first + 2 * H + 1], fall.day, tz)[fall.repeated],
    ).toBe(2);
  });

  it("day keys round-trip through day starts across the DST days", () => {
    for (const day of daysBetween(addDays(spring.day, -2), addDays(spring.day, 2))) {
      const start = dayStartMs(day, tz);
      expect(localDayOf(start, tz)).toBe(day);
      expect(localDayOf(start - 1, tz)).toBe(addDays(day, -1));
      expect(localParts(start, tz)).toMatchObject({ hour: 0, minute: 0, second: 0 });
    }
  });

  it("lists the local days a range touches", () => {
    const end = dayBounds(spring.day, tz).endMs;
    expect(daysTouched(spring.start, end, tz)).toEqual([spring.day]);
    expect(daysTouched(spring.start - 1, end + 1, tz)).toEqual([
      addDays(spring.day, -1),
      spring.day,
      addDays(spring.day, 1),
    ]);
    expect(daysTouched(spring.start, spring.start, tz)).toEqual([]);
  });
});

describe("unusual zones", () => {
  it("a day whose midnight is skipped starts at the first instant that shows it", () => {
    // Chile springs forward at 24:00 on the first Saturday of September: 00:00 does not exist.
    const tz = "America/Santiago";
    const b = dayBounds("2026-09-06", tz);
    expect(localParts(b.startMs, tz)).toMatchObject({ day: 6, hour: 1, minute: 0 });
    expect(localDayOf(b.startMs - 1000, tz)).toBe("2026-09-05");
    expect(b.lengthMs).toBe(23 * H);
    expect(wholeDayHours("2026-09-06", tz)[0]).toBe(0);
    expect(wallHourStartMs("2026-09-06", 0, tz)).toBe(b.startMs);
  });

  it("half-hour offsets and half-hour DST shifts", () => {
    expect(dayStartMs("2026-06-01", "Asia/Kolkata")).toBe(Date.UTC(2026, 4, 31, 18, 30));
    expect(tzOffsetMs(Date.UTC(2026, 5, 1), "Asia/Kolkata")).toBe(5.5 * H);
    const lh = wholeDayHours("2026-10-04", "Australia/Lord_Howe");
    expect(lh[2]).toBe(0.5);
    expect(lh.reduce((a, b) => a + b, 0)).toBe(23.5);
  });

  it("UTC days are plain 24 h days", () => {
    expect(dayStartMs("2026-03-29", "UTC")).toBe(Date.UTC(2026, 2, 29));
    expect(dayBounds("2026-03-29", "UTC").lengthMs).toBe(DAY_MS);
  });
});

describe("process time zone independence", () => {
  const saved = process.env["TZ"];
  afterEach(() => {
    if (saved === undefined) delete process.env["TZ"];
    else process.env["TZ"] = saved;
  });

  it("gives the same answers whatever TZ the process runs in", () => {
    const probe = () => ({
      start: dayStartMs("2026-11-01", "America/New_York"),
      len: dayBounds("2026-03-29", "Europe/London").lengthMs,
      day: localDayOf(Date.UTC(2026, 3, 4, 13, 30), "Australia/Sydney"),
      hour: localHourIndex(Date.UTC(2026, 3, 4, 13, 30), "Australia/Sydney"),
    });
    process.env["TZ"] = "Pacific/Auckland";
    const a = probe();
    process.env["TZ"] = "America/Los_Angeles";
    const b = probe();
    expect(a).toEqual(b);
    expect(a).toEqual({
      start: Date.UTC(2026, 10, 1, 4),
      len: 23 * H,
      day: "2026-04-05",
      hour: 0,
    });
  });
});

describe("hourly helpers", () => {
  const tz = "Europe/London";
  const day = "2026-06-10"; // BST, UTC+1

  it("splits intervals across wall hours and ignores other days", () => {
    const start = wallHourStartMs(day, 9, tz) + 30 * MINUTE_MS; // 09:30 local
    const arr = hourlyMs(
      [
        { start, end: start + 90 * MINUTE_MS }, // 09:30-11:00
        { start: dayStartMs(day, tz) - H, end: dayStartMs(day, tz) + 15 * MINUTE_MS }, // over midnight
      ],
      day,
      tz,
    );
    expect(arr[0]).toBe(15 * MINUTE_MS);
    expect(arr[9]).toBe(30 * MINUTE_MS);
    expect(arr[10]).toBe(60 * MINUTE_MS);
    expect(arr.reduce((a, b) => a + b, 0)).toBe(105 * MINUTE_MS);
  });

  it("counts instants per hour and sums hour ranges", () => {
    const nine = wallHourStartMs(day, 9, tz);
    const counts = hourlyCount([nine, nine + 1, nine + H, dayStartMs(day, tz) - 1], day, tz);
    expect(counts[9]).toBe(2);
    expect(counts[10]).toBe(1);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(3);
    expect(hourIndexInDay(dayStartMs(day, tz) - 1, day, tz)).toBe(-1);
    expect(sumHours([...Array(24).keys()], 19, 24)).toBe(19 + 20 + 21 + 22 + 23);
    expect(sumHours([1, 2, 3], -5, 99)).toBe(6);
  });
});

describe("night window", () => {
  const tz = "America/New_York";

  it("classifies hours with a wrapping and a same-day window", () => {
    expect(isNightHour(19, DEFAULT_NIGHT)).toBe(true);
    expect(isNightHour(6, DEFAULT_NIGHT)).toBe(true);
    expect(isNightHour(7, DEFAULT_NIGHT)).toBe(false);
    expect(isNightHour(18, DEFAULT_NIGHT)).toBe(false);
    expect(isNightHour(2, { startHour: 1, endHour: 5 })).toBe(true);
    expect(isNightHour(5, { startHour: 1, endHour: 5 })).toBe(false);
    expect(isNightHour(3, { startHour: 4, endHour: 4 })).toBe(false);
    expect(() => isNightHour(3, { startHour: 24, endHour: 7 })).toThrow(RangeError);
  });

  it("attributes the small hours to the evening before", () => {
    const day = "2026-07-14";
    const at = (d: string, h: number) => wallHourStartMs(d, h, tz) + MINUTE_MS;
    expect(periodOf(at(day, 12), tz, DEFAULT_NIGHT)).toEqual({ day, period: "day" });
    expect(periodOf(at(day, 21), tz, DEFAULT_NIGHT)).toEqual({ day, period: "night" });
    expect(periodOf(at("2026-07-15", 3), tz, DEFAULT_NIGHT)).toEqual({ day, period: "night" });
    expect(periodOf(at("2026-07-15", 7), tz, DEFAULT_NIGHT)).toEqual({
      day: "2026-07-15",
      period: "day",
    });
  });

  it("period bounds cover 07:00 D to 07:00 D+1 and follow DST", () => {
    // The night of 2026-10-31 contains the fall-back hour: 19:00 to 07:00 lasts 13 h, not 12.
    const day = "2026-10-31";
    const p = periodBounds(day, tz, DEFAULT_NIGHT);
    expect(p.day).toEqual([
      { start: wallHourStartMs(day, 7, tz), end: wallHourStartMs(day, 19, tz) },
    ]);
    const night = p.night[0];
    expect(night?.start).toBe(wallHourStartMs(day, 19, tz));
    expect(night?.end).toBe(wallHourStartMs("2026-11-01", 7, tz));
    expect(((night?.end ?? 0) - (night?.start ?? 0)) / H).toBe(13);
    // Every instant of the night maps back to day D / night.
    for (let t = night?.start ?? 0; t < (night?.end ?? 0); t += 20 * MINUTE_MS) {
      expect(periodOf(t, tz, DEFAULT_NIGHT)).toEqual({ day, period: "night" });
    }
  });

  it("a same-day window splits the day period in two; an empty window has no night", () => {
    const day = "2026-07-14";
    const p = periodBounds(day, tz, { startHour: 1, endHour: 5 });
    expect(p.night).toEqual([
      { start: wallHourStartMs(day, 1, tz), end: wallHourStartMs(day, 5, tz) },
    ]);
    expect(p.day).toHaveLength(2);
    const none = periodBounds(day, tz, { startHour: 3, endHour: 3 });
    expect(none.night).toEqual([]);
    expect(none.day).toEqual([{ start: dayStartMs(day, tz), end: dayBounds(day, tz).endMs }]);
  });
});

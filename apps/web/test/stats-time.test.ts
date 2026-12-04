// Day and hour maths in the stats zone (pages/stats/stats-time.ts). The process runs in
// America/New_York and the stats zone is Europe/London (review F7): every answer must follow
// London, where the rollups put days and hours, not the browser.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rangeMs } from "../src/pages/stats/activity-math.js";
import { seriesPointLink, statsLinkHref } from "../src/pages/stats/links.js";
import {
  browserTimeZone,
  dayStartMs,
  isTimeZone,
  localDayIn,
  localHourIn,
  usableTimeZone,
  zonedDate,
} from "../src/pages/stats/stats-time.js";

const LONDON = "Europe/London";
const HOUR = 3_600_000;
let savedTz: string | undefined;

beforeAll(() => {
  savedTz = process.env["TZ"];
  process.env["TZ"] = "America/New_York";
});

afterAll(() => {
  if (savedTz === undefined) delete process.env["TZ"];
  else process.env["TZ"] = savedTz;
});

describe("stats zone vs browser zone", () => {
  it("runs with a browser zone 5 h behind the stats zone", () => {
    expect(browserTimeZone()).toBe("America/New_York");
    expect(new Date(Date.UTC(2026, 10, 24, 12)).getHours()).toBe(7);
  });

  it("puts the series window on London midnights", () => {
    const { fromMs, toMs } = rangeMs("2026-11-24", "2026-11-24", LONDON);
    expect(fromMs).toBe(Date.UTC(2026, 10, 24));
    expect(toMs).toBe(Date.UTC(2026, 10, 25));
    // What the browser-zone maths gave: New York midnight, 5 h later.
    expect(new Date(2026, 10, 24).getTime() - fromMs).toBe(5 * HOUR);
  });

  it("follows London's own DST days (25 h on 2026-10-25), not New York's", () => {
    const { fromMs, toMs } = rangeMs("2026-10-25", "2026-10-25", LONDON);
    expect(fromMs).toBe(Date.UTC(2026, 9, 24, 23)); // BST midnight
    expect(toMs - fromMs).toBe(25 * HOUR);
    // New York's DST ends a week later; London's day there is a plain 24 h.
    const ny = rangeMs("2026-11-01", "2026-11-01", LONDON);
    expect(ny.toMs - ny.fromMs).toBe(24 * HOUR);
  });

  it("reads hours and days in London", () => {
    const t = Date.UTC(2026, 10, 24, 2, 30); // 02:30 London, 21:30 the day before in New York
    expect(localHourIn(t, LONDON)).toBe(2);
    expect(localDayIn(t, LONDON)).toBe("2026-11-24");
    expect(new Date(t).getDate()).toBe(23);
    expect(statsLinkHref(seriesPointLink({ tSeconds: t / 1000, dogKey: 1 }, LONDON))).toBe(
      "/events?dog=1&from=2026-11-24&to=2026-11-24",
    );
  });

  it("shows London's wall clock on the chart axis", () => {
    const d = zonedDate(Date.UTC(2026, 10, 24, 2, 30, 15, 250), LONDON);
    expect([d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()]).toEqual([24, 2, 30, 15]);
    expect(d.getMilliseconds()).toBe(250);
  });

  it("finds the first instant of a day whose midnight is skipped", () => {
    // America/Havana springs forward at 00:00 -> 01:00 on 2026-03-08.
    expect(dayStartMs("2026-03-08", "America/Havana")).toBe(Date.UTC(2026, 2, 8, 5));
    expect(localDayIn(Date.UTC(2026, 2, 8, 5) - 1000, "America/Havana")).toBe("2026-03-07");
  });

  it("falls back to the browser zone for a zone it does not know", () => {
    expect(isTimeZone(LONDON)).toBe(true);
    expect(isTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(usableTimeZone("Mars/Olympus_Mons")).toBe("America/New_York");
    expect(usableTimeZone(undefined)).toBe("America/New_York");
    expect(usableTimeZone(LONDON)).toBe(LONDON);
  });
});

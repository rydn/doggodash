// Barks tab math (pages/stats/barks-math.ts): calendar and day x hour options, bout / kind /
// attribution rows, the listening grade, and every link parsed back by the target route.
import {
  STATS_DOG_KEYS,
  type StatsBarkCalendar,
  statsBarkCalendarSchema,
} from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import { tooltipElement } from "../src/components/charts/tooltip.js";
import { parseEventsSearch } from "../src/pages/events/filters.js";
import {
  attributionRows,
  barkBoutLink,
  barkCalendarOption,
  barkKindLink,
  barkPointDay,
  barksGrade,
  boutRows,
  DAY_HOUR_VISIBLE_ROWS,
  dayHourCells,
  dayHourHeight,
  dayHourOption,
  dogKeyLabel,
  kindRows,
  lastDayBarkFlag,
  rangeDays,
  shareBarOption,
  shareRowAt,
  totalBarkMs,
  unattributedLink,
} from "../src/pages/stats/barks-math.js";
import { type StatsLink, statsLinkHref } from "../src/pages/stats/links.js";
import { timelineRoute } from "../src/router.js";
import { DOG_A, DOG_B } from "./crop-fixtures.js";
import {
  HIGH_BARK_FLAGS,
  NORMAL_FLAGS,
  overviewFixture,
  STATS_T0,
  zeros24,
} from "./stats-fixtures.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const COLORS = { low: "#eeeeee", high: "#cc8800", text: "#666666" };

const at = (hour: number, value: number) => zeros24().map((v, i) => (i === hour ? value : v));

function calendarFixture(overrides: Partial<StatsBarkCalendar> = {}): StatsBarkCalendar {
  return statsBarkCalendarSchema.parse({
    days: [
      {
        day: "2026-11-23",
        barkMs: 4 * MIN,
        barkEpisodes: 3,
        hours: { barkMs: at(21, 4 * MIN), barkEpisodes: at(21, 3) },
        listening: 0.98,
      },
      {
        day: "2026-11-24",
        barkMs: 6 * MIN,
        barkEpisodes: 5,
        hours: { barkMs: at(7, 6 * MIN), barkEpisodes: at(7, 5) },
        listening: 0.5,
      },
    ],
    longest: [
      { episodeId: null, cameraId: "fake-2", startMs: STATS_T0 + 7 * HOUR, durationMs: 90_000 },
      { episodeId: 7, cameraId: "fake-1", startMs: STATS_T0 + 21 * HOUR, durationMs: 3 * MIN },
    ],
    kinds: { bark: 8 * MIN, howl: 0, whine: 2 * MIN, growl: 0 },
    attribution: [
      { dogKey: STATS_DOG_KEYS.hidden, barkMs: MIN },
      { dogKey: 2, barkMs: 2 * MIN },
      { dogKey: 1, barkMs: 4 * MIN },
      { dogKey: STATS_DOG_KEYS.unknown, barkMs: 0 },
    ],
    ...overrides,
  });
}

/** The link survives its target route's own search parser unchanged. */
function roundTrips(link: StatsLink): boolean {
  if (link.kind === "timeline") {
    const validate = timelineRoute.options.validateSearch as (s: Record<string, unknown>) => {
      t?: number;
    };
    const parsed = validate({ t: String(link.t) });
    return parsed.t === link.t;
  }
  const parsed: Record<string, unknown> = { ...parseEventsSearch({ ...link.search }) };
  const sent: Record<string, unknown> = { ...link.search };
  const keys = new Set([...Object.keys(parsed), ...Object.keys(sent)]);
  return [...keys].every((k) => parsed[k] === sent[k]);
}

/** The text a cspTooltip formatter renders for `params` (never HTML). */
function tooltipText(option: { tooltip?: unknown }, params: unknown): string {
  const tooltip = option.tooltip as { formatter: (p: unknown, t: string) => HTMLElement | string };
  const out = tooltip.formatter(params, "t");
  return typeof out === "string" ? out : (out.textContent ?? "");
}

describe("labels", () => {
  it("names dogs from the dog list only and the grey keys in words", () => {
    expect(dogKeyLabel(1, [DOG_A, DOG_B])).toBe("Dog A");
    expect(dogKeyLabel(9, [DOG_A])).toBe("Dog #9");
    expect(dogKeyLabel(-1, [])).toBe("Unknown dog");
    expect(dogKeyLabel(-2, [])).toBe("Hidden (blind review)");
    expect(dogKeyLabel(0, [])).toBe("All dogs");
  });
});

describe("calendar", () => {
  const cal = calendarFixture();

  it("draws the day totals in minutes over the range, items carrying their day", () => {
    const option = barkCalendarOption(cal.days, "2026-11-01", "2026-11-24", COLORS);
    const calendar = option.calendar as { range: string[] };
    expect(calendar.range).toEqual(["2026-11-01", "2026-11-24"]);
    const series = (option.series as { data: unknown[] }[])[0];
    expect(series?.data).toEqual([
      { value: ["2026-11-23", 4], day: "2026-11-23" },
      { value: ["2026-11-24", 6], day: "2026-11-24" },
    ]);
    expect((option.visualMap as { max: number }).max).toBe(6);
    expect(barkPointDay(series?.data[1])).toBe("2026-11-24");
    expect(barkPointDay({ value: 1 })).toBeNull();
  });

  it("shows the day's numbers and listening in a CSP-safe tooltip", () => {
    const option = barkCalendarOption(cal.days, "2026-11-01", "2026-11-24", COLORS);
    const text = tooltipText(option, { data: { day: "2026-11-24" } });
    expect(text).toContain("2026-11-24");
    expect(text).toContain("6 min");
    expect(text).toContain("50%");
    expect(tooltipText(option, { data: null })).toBe("");
  });

  it("keeps the colour scale usable on a silent range", () => {
    const option = barkCalendarOption([], "2026-11-01", "2026-11-24", COLORS);
    expect((option.visualMap as { max: number }).max).toBe(1);
  });
});

describe("day x hour heatmap", () => {
  const cal = calendarFixture();

  it("lists every day of the range and puts barking at its hour", () => {
    const rows = rangeDays("2026-11-22", "2026-11-24");
    expect(rows).toEqual(["2026-11-22", "2026-11-23", "2026-11-24"]);
    const cells = dayHourCells(cal.days, rows);
    expect(cells.map((c) => c.value)).toEqual([
      [21, 1, 4],
      [7, 2, 6],
    ]);
    expect(cells[1]).toMatchObject({ day: "2026-11-24", hour: 7, barkEpisodes: 5 });
    // Days outside the shown rows are skipped.
    expect(dayHourCells(cal.days, ["2026-11-24"]).map((c) => c.day)).toEqual(["2026-11-24"]);
  });

  it("scrolls long ranges, showing the latest days", () => {
    const short = dayHourOption(cal.days, "2026-11-22", "2026-11-24", COLORS);
    expect(short.dataZoom).toBeUndefined();
    const long = dayHourOption(cal.days, "2026-01-01", "2026-11-24", COLORS);
    const zoom = (long.dataZoom as { endValue?: number; startValue?: number }[])[0];
    const rows = rangeDays("2026-01-01", "2026-11-24").length;
    expect(zoom?.endValue).toBe(rows - 1);
    expect(zoom?.startValue).toBe(rows - DAY_HOUR_VISIBLE_ROWS);
    expect(dayHourHeight(3)).toBeLessThan(dayHourHeight(rows));
    expect(dayHourHeight(rows)).toBe(dayHourHeight(DAY_HOUR_VISIBLE_ROWS));
  });

  it("titles a cell with its day and hour", () => {
    const option = dayHourOption(cal.days, "2026-11-22", "2026-11-24", COLORS);
    const cell = dayHourCells(cal.days, rangeDays("2026-11-22", "2026-11-24"))[1];
    expect(tooltipText(option, { data: cell })).toContain("2026-11-24 07:00 – 08:00");
  });
});

describe("listening quality", () => {
  it("grades the range by its mean listening share", () => {
    expect(barksGrade(calendarFixture().days)).toMatchObject({ grade: "partial" });
    expect(barksGrade(calendarFixture().days).title).toContain("1 day below 70%");
    expect(barksGrade([]).grade).toBe("none");
    const quiet = calendarFixture().days.map((d) => ({ ...d, listening: 0.2 }));
    expect(barksGrade(quiet).grade).toBe("poor");
  });
});

describe("rows", () => {
  const cal = calendarFixture();

  it("orders bouts longest first", () => {
    const rows = boutRows(cal.longest, STATS_DOG_KEYS.household);
    expect(rows.map((r) => r.durationMs)).toEqual([3 * MIN, 90_000]);
    expect(statsLinkHref(rows[0]?.link as StatsLink)).toBe("/events?tab=barks&episode=7");
    expect(rows[1]?.link).toEqual({ kind: "timeline", cameraId: "fake-2", t: STATS_T0 + 7 * HOUR });
  });

  it("keeps kinds with time, with shares and a link per kind", () => {
    const rows = kindRows(cal.kinds, "2026-11-01", "2026-11-24");
    expect(rows.map((r) => [r.key, r.ms, r.share])).toEqual([
      ["bark", 8 * MIN, 0.8],
      ["whine", 2 * MIN, 0.2],
    ]);
    expect(statsLinkHref(rows[1]?.link as StatsLink)).toBe(
      "/events?tab=barks&kind=whine&from=2026-11-01&to=2026-11-24",
    );
  });

  it("attributes barking per dog in the user's order, then the grey keys and the rest", () => {
    const rows = attributionRows(
      cal.attribution,
      totalBarkMs(cal.days),
      [DOG_B, DOG_A],
      "2026-11-01",
      "2026-11-24",
    );
    expect(rows.map((r) => [r.label, r.ms])).toEqual([
      ["Dog A", 4 * MIN],
      ["Dog B", 2 * MIN],
      ["Hidden (blind review)", MIN],
      ["Unattributed", 3 * MIN],
    ]);
    expect(rows.reduce((s, r) => s + r.share, 0)).toBeCloseTo(1);
    expect(rows[0]?.color).toBe(DOG_A.color);
    expect(rows[2]?.grey).toBe(true);
    expect(statsLinkHref(rows[0]?.link as StatsLink)).toBe(
      "/events?dog=1&from=2026-11-01&to=2026-11-24",
    );
    expect(statsLinkHref(rows[3]?.link as StatsLink)).toBe(
      "/events?tab=barks&attribution=unattributed&from=2026-11-01&to=2026-11-24",
    );
  });

  it("leaves out the unattributed rest when the household total is unknown", () => {
    const rows = attributionRows(cal.attribution, null, [DOG_A, DOG_B], "2026-11-01", "2026-11-24");
    expect(rows.map((r) => r.key)).toEqual(["1", "2", "-2"]);
  });

  it("draws the shares as one stacked bar whose items find their row", () => {
    const rows = kindRows(cal.kinds, "2026-11-01", "2026-11-24");
    const option = shareBarOption(rows, ["#111111", "#222222"], "#999999", "Barking");
    const series = option.series as { stack: string; data: { value: number; key: string }[] }[];
    expect(series.map((s) => s.data[0]?.value)).toEqual([80, 20]);
    expect(new Set(series.map((s) => s.stack)).size).toBe(1);
    expect(shareRowAt(rows, series[1]?.data[0])?.key).toBe("whine");
    expect(shareRowAt(rows, null)).toBeNull();
    expect(tooltipText(option, { data: { key: "bark" } })).toContain("80%");
  });
});

describe("last day flag", () => {
  const overview = overviewFixture();

  it("takes the household's or the dog's barking with its flags", () => {
    expect(lastDayBarkFlag(overview, 0)).toEqual({
      day: overview.day,
      barkMs: overview.household.barkMs,
      flags: NORMAL_FLAGS,
    });
    expect(lastDayBarkFlag(overview, 1)?.flags).toEqual(HIGH_BARK_FLAGS);
    expect(lastDayBarkFlag(overview, 5)).toBeNull();
  });
});

describe("links", () => {
  const cal = calendarFixture();
  const from = "2026-11-01";
  const to = "2026-11-24";

  it("round-trips every link through the events and timeline parsers", () => {
    const links: StatsLink[] = [
      ...boutRows(cal.longest, 0).map((r) => r.link),
      ...kindRows(cal.kinds, from, to).map((r) => r.link),
      ...attributionRows(cal.attribution, totalBarkMs(cal.days), [DOG_A, DOG_B], from, to).map(
        (r) => r.link,
      ),
      barkKindLink("howl", from, to),
      unattributedLink(from, to),
    ];
    expect(links.length).toBeGreaterThan(6);
    for (const link of links) expect(roundTrips(link), statsLinkHref(link)).toBe(true);
  });

  it("never ties held-out tracks to an identity guess", () => {
    const bout = cal.longest[1];
    if (!bout) throw new Error("fixture");
    // The hidden view's bouts open the clip, not the episode drawer with its candidates.
    expect(barkBoutLink(bout, STATS_DOG_KEYS.hidden)).toEqual({
      kind: "timeline",
      cameraId: "fake-1",
      t: bout.startMs,
    });
    expect(barkBoutLink(bout, 1)).toEqual({
      kind: "events",
      search: { tab: "barks", episode: 7 },
    });
    for (const row of boutRows(cal.longest, STATS_DOG_KEYS.hidden)) {
      expect(row.link.kind).toBe("timeline");
      expect(roundTrips(row.link)).toBe(true);
    }
    // The hidden attribution row shows every dog track: no dog filter, no blind drawer.
    const hidden = attributionRows(cal.attribution, null, [DOG_A], from, to).find(
      (r) => r.key === "-2",
    );
    expect(hidden?.link).toEqual({ kind: "events", search: { class: "dog", from, to } });
    const href = statsLinkHref(hidden?.link as StatsLink);
    expect(href).not.toMatch(/dog=|track=|blind=/);
  });

  it("builds tooltip DOM from text only", () => {
    const el = tooltipElement({ title: "<b>x</b>", rows: [] });
    expect(el.innerHTML).not.toContain("<b>");
    expect(el.outerHTML).not.toContain("style=");
  });
});

// Every statistic links to an existing route (pages/stats/links.ts), and the targets parse back
// through the events page's own validateSearch unchanged.
import { describe, expect, it } from "vitest";
import { parseEventsSearch } from "../src/pages/events/filters.js";
import {
  barkDayLink,
  boutLink,
  dogDaysLink,
  dogKeyFilter,
  heatCellLink,
  type StatsLink,
  seriesPointLink,
  statsLinkHref,
  zoneLink,
} from "../src/pages/stats/links.js";
import { STATS_TZ, statsDayStart } from "./stats-fixtures.js";

/** The events search survives the events route's parser (no value is silently dropped). */
function roundTrips(link: StatsLink): boolean {
  if (link.kind !== "events") return true;
  const parsed: Record<string, unknown> = { ...parseEventsSearch({ ...link.search }) };
  const sent: Record<string, unknown> = { ...link.search };
  const keys = new Set([...Object.keys(parsed), ...Object.keys(sent)]);
  return [...keys].every((k) => parsed[k] === sent[k]);
}

describe("dog keys", () => {
  it("maps each stats dog key onto the events page filters", () => {
    expect(dogKeyFilter(2)).toEqual({ dog: 2 });
    expect(dogKeyFilter(-1)).toEqual({ dog: "unknown" });
    expect(dogKeyFilter(-3)).toEqual({ dog: "not_ours" });
    expect(dogKeyFilter(-4)).toEqual({ class: "person" });
    // Household and hidden: every dog track, never a filter that would expose a held-out guess.
    expect(dogKeyFilter(0)).toEqual({ class: "dog" });
    expect(dogKeyFilter(-2)).toEqual({ class: "dog" });
    expect(dogKeyFilter(undefined)).toEqual({ class: "dog" });
  });

  it("links a card metric to the dog's events of the day", () => {
    const link = dogDaysLink(1, "2026-11-24");
    expect(statsLinkHref(link)).toBe("/events?dog=1&from=2026-11-24&to=2026-11-24");
    expect(statsLinkHref(dogDaysLink(-1, "2026-11-01", "2026-11-07"))).toBe(
      "/events?dog=unknown&from=2026-11-01&to=2026-11-07",
    );
    expect(roundTrips(link)).toBe(true);
  });
});

describe("series points", () => {
  const t = (statsDayStart("2026-11-24") + 9 * 3_600_000 + 15 * 60_000) / 1000;

  it("opens the clip at that moment when one camera is shown", () => {
    const link = seriesPointLink({ tSeconds: t, dogKey: 1, cameraId: "fake-1" }, STATS_TZ);
    expect(link).toEqual({ kind: "timeline", cameraId: "fake-1", t: t * 1000 });
    expect(statsLinkHref(link)).toBe(`/timeline/fake-1?t=${t * 1000}`);
  });

  it("opens the day's events across cameras (no per-camera breakdown)", () => {
    expect(statsLinkHref(seriesPointLink({ tSeconds: t, dogKey: 2 }, STATS_TZ))).toBe(
      "/events?dog=2&from=2026-11-24&to=2026-11-24",
    );
    expect(statsLinkHref(seriesPointLink({ tSeconds: t }, STATS_TZ))).toBe(
      "/events?class=dog&from=2026-11-24&to=2026-11-24",
    );
  });

  it("names the bucket's day in the stats zone, where the rollups put it", () => {
    // 00:30 on the 24th in the stats zone is still the 23rd in the test process's zone.
    const early = (statsDayStart("2026-11-24") + 30 * 60_000) / 1000;
    expect(new Date(early * 1000).getDate()).not.toBe(24);
    expect(statsLinkHref(seriesPointLink({ tSeconds: early, dogKey: 1 }, STATS_TZ))).toBe(
      "/events?dog=1&from=2026-11-24&to=2026-11-24",
    );
  });
});

describe("barks, places", () => {
  it("links a calendar cell to that day's bark episodes", () => {
    expect(statsLinkHref(barkDayLink("2026-11-24"))).toBe(
      "/events?tab=barks&from=2026-11-24&to=2026-11-24",
    );
    const withCamera = barkDayLink("2026-11-24", "fake-1");
    expect(statsLinkHref(withCamera)).toBe(
      "/events?tab=barks&camera=fake-1&from=2026-11-24&to=2026-11-24",
    );
    expect(roundTrips(withCamera)).toBe(true);
  });

  it("opens a bout's episode drawer, or its clip once the episode was pruned", () => {
    const bout = { episodeId: 7, cameraId: "fake-1", startMs: 1_764_000_000_000, durationMs: 1 };
    expect(statsLinkHref(boutLink(bout))).toBe("/events?tab=barks&episode=7");
    expect(roundTrips(boutLink(bout))).toBe(true);
    expect(boutLink({ ...bout, episodeId: null })).toEqual({
      kind: "timeline",
      cameraId: "fake-1",
      t: 1_764_000_000_000,
    });
  });

  it("links heat cells and zone rows to the camera's events", () => {
    const heat = heatCellLink("fake-1", "2026-11-01", "2026-11-24");
    expect(statsLinkHref(heat)).toBe("/events?camera=fake-1&from=2026-11-01&to=2026-11-24");
    const zone = zoneLink("fake-1", 4, "2026-11-01", "2026-11-24");
    expect(statsLinkHref(zone)).toBe("/events?camera=fake-1&zone=4&from=2026-11-01&to=2026-11-24");
    expect(roundTrips(heat) && roundTrips(zone)).toBe(true);
  });
});

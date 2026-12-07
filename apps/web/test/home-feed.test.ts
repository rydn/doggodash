// The home page's live feed math (docs/ui-design.md 3.1): merge, filters, time groups, new
// rows and the blind-review rule for identity chips.
import { describe, expect, it } from "vitest";
import {
  buildFeed,
  FEED_WINDOW_MS,
  type FeedItem,
  feedFromMs,
  feedTitle,
  greeting,
  groupByTime,
  identityChip,
  isBlindBark,
  isHeldOut,
  newKeys,
  visibleIdentity,
} from "../src/pages/home/feed-math.js";
import { queueText } from "../src/pages/home/QuickActions.js";
import {
  HOME_ALERTS,
  HOME_EPISODES,
  HOME_NOW,
  HOME_TRACKS,
  HOUR,
  homeEpisode,
  homeTrack,
  MIN,
} from "./home-fixtures.js";
import { DOGS, spanFixture } from "./identity-fixtures.js";
import { labelSpanFixture } from "./label-fixtures.js";

const keys = (items: readonly FeedItem[]) => items.map((item) => item.key);
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("missing fixture value");
  return value;
}
const cameraName = (id: string) => ({ garden: "Garden", hall: "Hall" })[id] ?? id;

describe("buildFeed", () => {
  it("merges the three sources newest first and drops duplicate bark episodes", () => {
    const feed = buildFeed(HOME_TRACKS, HOME_EPISODES, HOME_ALERTS);
    expect(keys(feed)).toEqual(["t11", "b21", "t12", "n31", "t13", "n32"]);
    expect(feed.find((item) => item.key === "t11")).toMatchObject({ live: true });
    expect(feed.find((item) => item.key === "b21")).toMatchObject({ live: false });
  });

  it("filters by kind: dogs, people, animals (cat and bird), barks, alerts", () => {
    const tracks = [
      ...HOME_TRACKS,
      homeTrack(14, 4 * HOUR, { class: "bird" }),
      homeTrack(15, 5 * HOUR, { class: "dog" }),
    ];
    const feed = (filter: Parameters<typeof buildFeed>[3]) =>
      keys(buildFeed(tracks, HOME_EPISODES, HOME_ALERTS, filter));
    expect(feed("dogs")).toEqual(["t11", "t15"]);
    expect(feed("people")).toEqual(["t12"]);
    expect(feed("animals")).toEqual(["t13", "t14"]);
    expect(feed("barks")).toEqual(["b21"]);
    expect(feed("alerts")).toEqual(["n31", "n32"]);
  });

  it("is empty without data and marks open episodes live", () => {
    expect(buildFeed(undefined, undefined, undefined)).toEqual([]);
    const [open] = buildFeed([], [homeEpisode(5, MIN, { endMs: null })], []);
    expect(open).toMatchObject({ kind: "bark", live: true });
  });
});

describe("groupByTime", () => {
  it("groups into Now, Last hour, Earlier today, Yesterday and Older", () => {
    const midnight = new Date(HOME_NOW);
    midnight.setHours(0, 0, 0, 0);
    const tracks = [
      homeTrack(1, 3 * MIN),
      homeTrack(2, 40 * MIN),
      homeTrack(3, 2 * HOUR),
      homeTrack(4, HOME_NOW - midnight.getTime() + HOUR),
      homeTrack(5, HOME_NOW - midnight.getTime() + 30 * HOUR),
      // Live, but started long ago: still "Now".
      homeTrack(6, 3 * HOUR, { endMs: null }),
    ];
    const groups = groupByTime(buildFeed(tracks, [], []), HOME_NOW);
    expect(groups.map((g) => [g.label, keys(g.items)])).toEqual([
      ["Now", ["t1", "t6"]],
      ["Last hour", ["t2"]],
      ["Earlier today", ["t3"]],
      ["Yesterday", ["t4"]],
      ["Older", ["t5"]],
    ]);
  });

  it("leaves out empty groups", () => {
    expect(groupByTime([], HOME_NOW)).toEqual([]);
  });
});

describe("newKeys", () => {
  it("marks nothing on the first render, then only the keys that appeared", () => {
    const first = buildFeed(HOME_TRACKS, [], []);
    expect(newKeys(null, first).size).toBe(0);
    const next = buildFeed([homeTrack(99, 0), ...HOME_TRACKS], HOME_EPISODES, []);
    expect([...newKeys(new Set(keys(first)), next)]).toEqual(["t99", "b21"]);
  });
});

describe("identity chips and the blind review", () => {
  const guess = homeTrack(1, MIN, { identity: { status: "dog", dogId: 2, corrected: false } });
  const corrected = homeTrack(2, MIN, {
    identity: { status: "dog", dogId: 1, corrected: true },
  });
  const heldOut = spanFixture({
    id: 9,
    cameraId: null,
    startMs: HOME_NOW - HOUR,
    endMs: HOME_NOW + HOUR,
    heldOut: true,
  });

  it("shows the guess outside held-out spans", () => {
    expect(visibleIdentity(guess, [])).toEqual(guess.identity);
    expect(identityChip(must(guess.identity), DOGS)).toEqual({ text: "Dog B", color: "#1c7ed6" });
  });

  it("hides a held-out track's guess but keeps its correction", () => {
    expect(isHeldOut(guess, [heldOut])).toBe(true);
    expect(visibleIdentity(guess, [heldOut])).toBeNull();
    expect(visibleIdentity(corrected, [heldOut])).toEqual(corrected.identity);
    expect(
      feedTitle(
        { kind: "track", key: "t1", atMs: 0, live: false, track: guess },
        cameraName,
        DOGS,
        [heldOut],
        [],
      ),
    ).toBe("Dog on Garden");
  });

  it("hides guesses while the spans are loading", () => {
    expect(visibleIdentity(guess, undefined)).toBeNull();
    expect(visibleIdentity(corrected, undefined)).toEqual(corrected.identity);
  });

  it("only applies a span to its own camera and time", () => {
    const otherCamera = { ...heldOut, cameraId: "hall" };
    const notHeldOut = { ...heldOut, heldOut: false };
    const earlier = { ...heldOut, startMs: HOME_NOW - 3 * HOUR, endMs: HOME_NOW - 2 * HOUR };
    for (const span of [otherCamera, notHeldOut, earlier]) {
      expect(visibleIdentity(guess, [span])).toEqual(guess.identity);
    }
  });

  it("names unknown dogs and leaves tracks without identity to the class", () => {
    const unknown = homeTrack(3, MIN, {
      identity: { status: "unknown", dogId: null, corrected: false },
    });
    expect(identityChip(must(unknown.identity), DOGS).text).toBe("Unknown dog");
    const at = { atMs: 0, live: false } as const;
    expect(
      feedTitle({ kind: "track", key: "t3", ...at, track: unknown }, cameraName, DOGS, [], []),
    ).toBe("Unknown dog on Garden");
    expect(
      feedTitle({ kind: "track", key: "t2", ...at, track: corrected }, cameraName, DOGS, [], []),
    ).toBe("Dog A on Garden");
    const [, person] = HOME_TRACKS;
    expect(
      feedTitle(
        { kind: "track", key: "t12", ...at, track: must(person) },
        cameraName,
        DOGS,
        [],
        [],
      ),
    ).toBe("Person on Garden");
    const episode = must(HOME_EPISODES[0]);
    expect(feedTitle({ kind: "bark", key: "b21", ...at, episode }, cameraName, DOGS, [], [])).toBe(
      "Bark on Garden",
    );
    const notification = must(HOME_ALERTS[0]);
    expect(
      feedTitle({ kind: "alert", key: "n31", atMs: 0, notification }, cameraName, DOGS, [], []),
    ).toBe("Long barking on Garden");
  });
});

describe("helpers", () => {
  it("rounds the feed window down to the minute", () => {
    const from = feedFromMs(HOME_NOW + 12_345);
    expect(from % 60_000).toBe(0);
    expect(HOME_NOW + 12_345 - from).toBeGreaterThanOrEqual(FEED_WINDOW_MS);
    expect(HOME_NOW + 12_345 - from).toBeLessThan(FEED_WINDOW_MS + 60_000);
  });

  it("greets by the local hour", () => {
    const at = (h: number) => new Date(2026, 11, 7, h).getTime();
    expect(greeting(at(8))).toBe("Good morning");
    expect(greeting(at(15))).toBe("Good afternoon");
    expect(greeting(at(22))).toBe("Good evening");
    expect(greeting(at(2))).toBe("Good evening");
  });

  it("words the queue calls to action", () => {
    expect(queueText("Tag", "dog track", null)).toBe("Tag dog tracks");
    expect(queueText("Tag", "dog track", "1")).toBe("Tag 1 dog track");
    expect(queueText("Review", "bark", "20+")).toBe("Review 20+ barks");
  });
});

describe("held-out bark episodes (blind review)", () => {
  const howl = homeEpisode(21, 10 * MIN, { kind: "howl", barkCount: 6 });
  const item = {
    kind: "bark",
    key: "b21",
    atMs: howl.startMs,
    live: false,
    episode: howl,
  } as const;
  const span = labelSpanFixture({
    cameraId: "garden",
    startMs: howl.startMs - HOUR,
    endMs: howl.startMs + HOUR,
    heldOut: true,
  });

  it("titles a held-out episode without its detected kind", () => {
    expect(isBlindBark(item, [span])).toBe(true);
    expect(feedTitle(item, cameraName, DOGS, [], [span])).toBe("Bark (blind review) on Garden");
  });

  it("stays blind while the audio spans are not loaded", () => {
    expect(isBlindBark(item, undefined)).toBe(true);
    expect(feedTitle(item, cameraName, DOGS, [], undefined)).not.toMatch(/Howl/);
  });

  it("uses the overlap rule: an episode starting just before a held-out span is blind", () => {
    const into = { ...span, startMs: howl.startMs + 1_000 };
    expect(isBlindBark(item, [into])).toBe(true);
  });

  it("keeps the kind of an episode outside held-out spans", () => {
    for (const spans of [[], [{ ...span, heldOut: false }], [{ ...span, cameraId: "hall" }]]) {
      expect(isBlindBark(item, spans)).toBe(false);
      expect(feedTitle(item, cameraName, DOGS, [], spans)).toBe("Howl on Garden");
    }
  });
});

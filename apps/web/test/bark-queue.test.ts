// Pure logic of the bark review queue (/barks/review) and the barks hub (/barks): the queue
// reducer, clip window, label bodies, undo requests, key map, blind (held-out) detection and the
// hub's day / hour / kind / per-dog math.
import { BARK_PLAY_PREROLL_MS, STATS_DOG_KEYS } from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import {
  BARK_CLIP_TAIL_MS,
  barkProgress,
  barkProgressLabel,
  barkQueueable,
  barkQueueReducer,
  choiceForKey,
  choiceLabel,
  clipWindow,
  initialBarkQueue,
  isHeldOut,
  kindOrder,
  labelFor,
  undoFor,
  undoRequest,
} from "../src/pages/barks/bark-queue.js";
import { isEpisodeBlind, isEpisodeHeldOut } from "../src/pages/barks/held-out.js";
import {
  dogBarkRows,
  episodesPerDay,
  episodesPerHour,
  hourRangeLabel,
  kindShares,
  lastDays,
  shiftDay,
  sumEpisodes,
  topHours,
} from "../src/pages/barks/hub-math.js";
import { BARK_T0, episodeFixture, labelFixture } from "./audio-fixtures.js";
import { DOG_A, DOG_B } from "./crop-fixtures.js";
import { labelSpanFixture } from "./label-fixtures.js";
import { statsDayFixture, zeros24 } from "./stats-fixtures.js";

const ep = (id: number, overrides = {}) =>
  episodeFixture({ id, startMs: BARK_T0 - id * 60_000, ...overrides });

function loaded(ids: number[], nextCursor: string | null = null) {
  return barkQueueReducer(initialBarkQueue(), {
    type: "load",
    cursor: null,
    episodes: ids.map((id) => ep(id)),
    nextCursor,
  });
}

describe("barkQueueReducer", () => {
  it("keeps only ended, unreviewed, non-duplicate episodes", () => {
    expect(barkQueueable(ep(1))).toBe(true);
    expect(barkQueueable(ep(2, { endMs: null }))).toBe(false);
    expect(barkQueueable(ep(3, { duplicateOfId: 9 }))).toBe(false);
    expect(barkQueueable(ep(4, { review: "confirmed" }))).toBe(false);
    const state = barkQueueReducer(initialBarkQueue(), {
      type: "load",
      cursor: null,
      episodes: [ep(1), ep(2, { endMs: null }), ep(3, { duplicateOfId: 9 }), ep(4)],
      nextCursor: null,
    });
    expect(state.items.map((e) => e.id)).toEqual([1, 4]);
    expect(state.loaded).toBe(true);
  });

  it("acts on the front card, never re-adds handled episodes and undoes to the front", () => {
    let state = loaded([1, 2, 3]);
    state = barkQueueReducer(state, { type: "act", choice: "bark", previous: null });
    state = barkQueueReducer(state, { type: "act", choice: "skip", previous: null });
    expect(state.items.map((e) => e.id)).toEqual([3]);
    expect(state.reviewed).toBe(1);
    // An SSE refetch returns the handled episodes again (unsure stays unreviewed): not re-added.
    state = barkQueueReducer(state, {
      type: "load",
      cursor: null,
      episodes: [ep(1), ep(2), ep(3), ep(5)],
      nextCursor: null,
    });
    expect(state.items.map((e) => e.id)).toEqual([3, 5]);

    state = barkQueueReducer(state, { type: "undo" });
    expect(state.items.map((e) => e.id)).toEqual([2, 3, 5]);
    expect(state.reviewed).toBe(1);
    state = barkQueueReducer(state, { type: "fail", episodeId: 1 });
    expect(state.items.map((e) => e.id)).toEqual([1, 2, 3, 5]);
    expect(state.reviewed).toBe(0);
    expect(state.gone).toEqual([]);
  });

  it("pages with the cursor and reports progress", () => {
    let state = loaded([1], "c1");
    expect(barkProgressLabel(barkProgress(state))).toBe("0 reviewed this session · 1+ left");
    state = barkQueueReducer(state, { type: "more" });
    expect(state).toMatchObject({ cursor: "c1", nextCursor: null, loaded: false });
    // A late answer of the previous page does not mark the new one loaded.
    state = barkQueueReducer(state, { type: "load", cursor: null, episodes: [], nextCursor: "c1" });
    expect(state.loaded).toBe(false);
    state = barkQueueReducer(state, {
      type: "load",
      cursor: "c1",
      episodes: [ep(2)],
      nextCursor: null,
    });
    expect(state.items.map((e) => e.id)).toEqual([1, 2]);
    expect(barkProgressLabel(barkProgress(state))).toBe("0 reviewed this session · 2 left");
    state = barkQueueReducer(state, { type: "drop", episodeId: 1 });
    expect(state.items.map((e) => e.id)).toEqual([2]);
    expect(state.gone).toEqual([1]);
  });
});

describe("clip, label and undo", () => {
  it("plays the stored clip, else the preroll to 2 s after the end", () => {
    expect(clipWindow(ep(1))).toEqual({
      startMs: BARK_T0 - 60_000 - 3_000,
      endMs: BARK_T0 - 60_000 + 5_000,
    });
    const bare = episodeFixture({ clipStartMs: null, clipEndMs: null });
    expect(clipWindow(bare)).toEqual({
      startMs: BARK_T0 - BARK_PLAY_PREROLL_MS,
      endMs: BARK_T0 + 4_000 + BARK_CLIP_TAIL_MS,
    });
  });

  it("builds the episode label body; skip writes nothing", () => {
    const e = episodeFixture();
    expect(labelFor(e, "howl", 0)).toEqual({
      cameraId: "fake-1",
      episodeId: 1,
      startMs: BARK_T0,
      endMs: BARK_T0 + 4_000,
      label: "howl",
    });
    expect(labelFor(e, "skip", 0)).toBeNull();
  });

  it("reverts to the previous label, or deletes the new one", () => {
    expect(undoFor(undefined)).toBeNull();
    expect(undoFor({ label: null })).toBeNull();
    const previous = undoFor({ label: labelFixture({ id: 40, label: "unsure" }) });
    expect(previous).toEqual({ id: 40, label: "unsure" });
    expect(undoRequest(previous, 40)).toEqual({ kind: "patch", labelId: 40, label: "unsure" });
    expect(undoRequest(null, 41)).toEqual({ kind: "delete", labelId: 41 });
  });
});

describe("keys and blind review", () => {
  it("orders the detected kind first, or the fixed order when blind", () => {
    expect(kindOrder("whine")).toEqual(["whine", "bark", "howl", "growl"]);
    expect(kindOrder(null)).toEqual(["bark", "howl", "whine", "growl"]);
  });

  it("maps the shortcuts", () => {
    const kinds = kindOrder("howl");
    expect(choiceForKey("1", kinds)).toBe("howl");
    expect(choiceForKey("2", kinds)).toBe("bark");
    expect(choiceForKey("5", kinds)).toBeNull();
    expect(choiceForKey("N", kinds)).toBe("not_dog");
    expect(choiceForKey("o", kinds)).toBe("other_dog");
    expect(choiceForKey("u", kinds)).toBe("unsure");
    expect(choiceForKey("s", kinds)).toBe("skip");
    expect(choiceForKey("z", kinds)).toBe("undo");
    expect(choiceForKey(" ", kinds)).toBe("play");
    expect(choiceForKey("q", kinds)).toBeNull();
    expect(choiceLabel("growl")).toBe("Labelled Growl");
    expect(choiceLabel("not_dog")).toBe("Marked not a dog");
  });

  it("detects episodes that start inside a held-out span of their camera", () => {
    const e = episodeFixture({ startMs: 1_000_000 });
    const span = labelSpanFixture({ startMs: 900_000, endMs: 1_100_000, heldOut: true });
    expect(isHeldOut(e, [span])).toBe(true);
    expect(isHeldOut(e, [{ ...span, heldOut: false }])).toBe(false);
    expect(isHeldOut(e, [{ ...span, cameraId: "fake-2" }])).toBe(false);
    expect(isHeldOut(e, [{ ...span, endMs: 1_000_000 }])).toBe(false);
  });

  it("uses the server's overlap rule: an episode running into a held-out span is held out", () => {
    // Starts 2 s before the held-out span and ends 2 s inside it (export.ts inHeldOut overlaps).
    const e = episodeFixture({ startMs: 1_000_000, endMs: 1_004_000 });
    const span = labelSpanFixture({ startMs: 1_002_000, endMs: 1_100_000, heldOut: true });
    expect(isHeldOut(e, [span])).toBe(true);
    expect(isEpisodeHeldOut(e, [span])).toBe(true);
    // Touching is not overlapping: a span from the episode's end on, or up to its start.
    expect(isHeldOut(e, [{ ...span, startMs: 1_004_000 }])).toBe(false);
    expect(isHeldOut(e, [{ ...span, startMs: 900_000, endMs: 1_000_000 }])).toBe(false);
    // An open episode still runs: a later held-out span of its camera blinds it.
    expect(isHeldOut({ ...e, endMs: null }, [{ ...span, startMs: 1_050_000 }])).toBe(true);
    // A zero-length episode counts as its start millisecond.
    expect(isHeldOut({ ...e, endMs: e.startMs }, [{ ...span, startMs: 1_000_000 }])).toBe(true);
  });

  it("is blind while the spans are unknown", () => {
    const e = episodeFixture({ startMs: 1_000_000 });
    expect(isEpisodeBlind(e, undefined)).toBe(true);
    expect(isEpisodeBlind(e, [])).toBe(false);
  });
});

describe("hub math", () => {
  it("walks local days across month ends", () => {
    expect(shiftDay("2026-12-01", -1)).toBe("2026-11-30");
    expect(lastDays("2026-03-02", 3)).toEqual(["2026-02-28", "2026-03-01", "2026-03-02"]);
  });

  it("counts episodes per day and per hour and finds the busiest hours", () => {
    const days = lastDays("2026-11-24", 3);
    const rows = [statsDayFixture("2026-11-24"), statsDayFixture("2026-11-22")];
    expect(episodesPerDay(rows, days)).toEqual([rows[1]?.barkEpisodes, 0, rows[0]?.barkEpisodes]);
    const hourly = { ...statsDayFixture("2026-11-24").hourly, barkEpisodes: zeros24() };
    hourly.barkEpisodes[7] = 2;
    const perHour = episodesPerHour([...rows, statsDayFixture("2026-11-23", { hourly })]);
    expect(perHour[21]).toBe(8);
    expect(perHour[7]).toBe(2);
    expect(topHours(perHour)).toEqual([
      { hour: 21, episodes: 8 },
      { hour: 7, episodes: 2 },
    ]);
    expect(hourRangeLabel(7)).toBe("07:00-08:00");
    expect(hourRangeLabel(23)).toBe("23:00-00:00");
    expect(sumEpisodes(rows)).toBe((rows[0]?.barkEpisodes ?? 0) * 2);
  });

  it("splits bark time by kind", () => {
    const shares = kindShares({ bark: 3, howl: 1, whine: 0, growl: 0 });
    expect(shares.map((s) => [s.kind, s.share])).toEqual([
      ["bark", 0.75],
      ["howl", 0.25],
      ["whine", 0],
      ["growl", 0],
    ]);
    expect(kindShares({ bark: 0, howl: 0, whine: 0, growl: 0 })[0]?.share).toBe(0);
  });

  it("lists dogs in the user's order, then grey rows that barked", () => {
    const day = (barkEpisodes: number) => ({ barkEpisodes, barkMs: barkEpisodes * 1000 });
    const rows = dogBarkRows(
      [
        { dogKey: 2, day: day(1) },
        { dogKey: 1, day: day(3) },
        { dogKey: STATS_DOG_KEYS.unknown, day: day(0) },
        { dogKey: STATS_DOG_KEYS.hidden, day: day(2) },
      ],
      [DOG_A, DOG_B],
    );
    expect(rows.map((r) => [r.title, r.todayEpisodes, r.grey])).toEqual([
      ["Dog A", 3, false],
      ["Dog B", 1, false],
      ["Hidden (blind review)", 2, true],
    ]);
  });
});

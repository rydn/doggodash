// Pure state of the dog tagging queue (pages/tag/tag-queue.ts): loading pages, acting, undo,
// failure restore, progress, the visible guess (never for a held-out track) and the keys.
import { describe, expect, it } from "vitest";
import {
  actionForKey,
  actionLabel,
  correctionFor,
  initialQueue,
  progress,
  progressLabel,
  type QueueState,
  queueable,
  queueReducer,
  undoEntryFor,
  visibleGuess,
} from "../src/pages/tag/tag-queue.js";
import { DOG_A, DOG_B } from "./crop-fixtures.js";
import { trackFixture } from "./events-fixtures.js";
import { trackIdentityFixture } from "./identity-fixtures.js";

const unknown = (id: number) =>
  trackFixture({ id, identity: { status: "unknown", dogId: null, corrected: false } });

function loaded(ids: number[], nextCursor: string | null = null): QueueState {
  return queueReducer(initialQueue("unknown"), {
    type: "load",
    cursor: null,
    tracks: ids.map(unknown),
    nextCursor,
  });
}

describe("queueable", () => {
  it("keeps closed dog tracks of the mode", () => {
    expect(queueable(unknown(1), "unknown")).toBe(true);
    expect(queueable(trackFixture({ id: 1, endMs: null }), "unknown")).toBe(false);
    expect(queueable(trackFixture({ id: 1, class: "cat" }), "unknown")).toBe(false);
    const guessed = trackFixture({
      id: 2,
      identity: { status: "dog", dogId: 1, corrected: false },
    });
    const confirmed = trackFixture({
      id: 3,
      identity: { status: "dog", dogId: 1, corrected: true },
    });
    expect(queueable(guessed, "guesses")).toBe(true);
    expect(queueable(confirmed, "guesses")).toBe(false);
    expect(queueable(guessed, "unknown")).toBe(false);
  });
});

describe("queueReducer", () => {
  it("loads pages without duplicates and asks for more pages", () => {
    let s = loaded([1, 2], "c1");
    expect(s.items.map((t) => t.id)).toEqual([1, 2]);
    expect(s.loaded).toBe(true);
    // A refetch of the same page adds nothing twice.
    s = queueReducer(s, {
      type: "load",
      cursor: null,
      tracks: [unknown(2), unknown(3)],
      nextCursor: "c1",
    });
    expect(s.items.map((t) => t.id)).toEqual([1, 2, 3]);
    s = queueReducer(s, { type: "more" });
    expect(s).toMatchObject({ cursor: "c1", nextCursor: null, loaded: false });
    // A late refetch of the older page does not reset the cursor of the newer one.
    s = queueReducer(s, { type: "load", cursor: null, tracks: [], nextCursor: "c1" });
    expect(s.nextCursor).toBeNull();
    s = queueReducer(s, { type: "load", cursor: "c1", tracks: [unknown(4)], nextCursor: null });
    expect(s.items.map((t) => t.id)).toEqual([1, 2, 3, 4]);
    expect(s.loaded).toBe(true);
    expect(queueReducer(s, { type: "more" })).toBe(s);
  });

  it("acts on the front card, counts tags but not skips, and never reloads handled tracks", () => {
    let s = loaded([1, 2, 3]);
    s = queueReducer(s, { type: "act", action: { kind: "dog", dogId: 1 }, previous: null });
    s = queueReducer(s, { type: "act", action: { kind: "skip" }, previous: null });
    expect(s.items.map((t) => t.id)).toEqual([3]);
    expect(s.tagged).toBe(1);
    s = queueReducer(s, {
      type: "load",
      cursor: null,
      tracks: [unknown(1), unknown(2)],
      nextCursor: null,
    });
    expect(s.items.map((t) => t.id)).toEqual([3]);
  });

  it("undoes the last action or a given track, back to the front", () => {
    let s = loaded([1, 2, 3]);
    s = queueReducer(s, { type: "act", action: { kind: "not_ours" }, previous: null });
    s = queueReducer(s, { type: "act", action: { kind: "mixed" }, previous: null });
    s = queueReducer(s, { type: "undo" });
    expect(s.items.map((t) => t.id)).toEqual([2, 3]);
    expect(s.tagged).toBe(1);
    s = queueReducer(s, { type: "undo", trackId: 1 });
    expect(s.items.map((t) => t.id)).toEqual([1, 2, 3]);
    expect(s.tagged).toBe(0);
    expect(s.handled).toEqual([]);
    expect(queueReducer(s, { type: "undo" })).toBe(s);
  });

  it("restores a failed write at the front and drops tracks without history", () => {
    let s = loaded([1, 2]);
    s = queueReducer(s, { type: "act", action: { kind: "dog", dogId: 2 }, previous: null });
    s = queueReducer(s, { type: "fail", trackId: 1 });
    expect(s.items.map((t) => t.id)).toEqual([1, 2]);
    expect(s.tagged).toBe(0);
    s = queueReducer(s, { type: "drop", trackId: 1 });
    expect(s.items.map((t) => t.id)).toEqual([2]);
    expect(s.handled).toEqual([]);
    s = queueReducer(s, { type: "load", cursor: null, tracks: [unknown(1)], nextCursor: null });
    expect(s.items.map((t) => t.id)).toEqual([2]);
  });
});

describe("corrections", () => {
  it("maps actions to request bodies", () => {
    expect(correctionFor({ kind: "dog", dogId: 2 })).toEqual({ kind: "dog", dogId: 2 });
    expect(correctionFor({ kind: "not_ours" })).toEqual({ kind: "not_ours" });
    expect(correctionFor({ kind: "not_a_dog" })).toEqual({ kind: "not_a_dog" });
    expect(correctionFor({ kind: "mixed" })).toEqual({ kind: "mixed" });
    expect(correctionFor({ kind: "skip" })).toBeNull();
  });

  it("restores the previous correction on undo, or none", () => {
    expect(undoEntryFor(undefined)).toBeNull();
    expect(undoEntryFor(trackIdentityFixture())).toBeNull();
    expect(
      undoEntryFor(trackIdentityFixture({ correction: { kind: "dog", dogId: 2, correctedMs: 1 } })),
    ).toEqual({ kind: "dog", dogId: 2 });
    expect(
      undoEntryFor(
        trackIdentityFixture({ correction: { kind: "not_ours", dogId: null, correctedMs: 1 } }),
      ),
    ).toEqual({ kind: "not_ours" });
  });

  it("labels actions with dog names from the dogs list", () => {
    const dogs = new Map([
      [1, DOG_A],
      [2, DOG_B],
    ]);
    expect(actionLabel({ kind: "dog", dogId: 2 }, dogs)).toBe("Tagged Dog B");
    expect(actionLabel({ kind: "not_a_dog" }, dogs)).toBe("Marked not a dog");
    expect(actionLabel({ kind: "skip" }, dogs)).toBe("Skipped");
  });
});

describe("progress", () => {
  it("counts tagged and left, with + while more pages exist", () => {
    let s = loaded([1, 2, 3], "c1");
    s = queueReducer(s, { type: "act", action: { kind: "dog", dogId: 1 }, previous: null });
    expect(progress(s)).toEqual({ tagged: 1, left: 2, more: true });
    expect(progressLabel(progress(s))).toBe("1 tagged this session · 2+ left");
    expect(progressLabel(progress(loaded([1])))).toBe("0 tagged this session · 1 left");
  });
});

describe("visibleGuess", () => {
  it("shows the automatic dog of an uncorrected, not held-out track", () => {
    expect(visibleGuess(trackIdentityFixture())).toEqual({ dogId: 1, confidence: 0.83 });
  });

  it("never shows a guess for a held-out (blind review) track", () => {
    expect(visibleGuess(trackIdentityFixture({ heldOut: true }))).toBeNull();
  });

  it("shows nothing for corrected, non-dog or missing details", () => {
    expect(
      visibleGuess(trackIdentityFixture({ correction: { kind: "dog", dogId: 1, correctedMs: 1 } })),
    ).toBeNull();
    expect(
      visibleGuess(
        trackIdentityFixture({
          auto: { ...trackIdentityFixture().auto, status: "unknown", dogId: null },
        }),
      ),
    ).toBeNull();
    expect(visibleGuess(undefined)).toBeNull();
  });
});

describe("actionForKey", () => {
  it("maps digits to dogs in key order and letters to actions", () => {
    expect(actionForKey("1", [1, 2])).toEqual({ kind: "dog", dogId: 1 });
    expect(actionForKey("2", [1, 2])).toEqual({ kind: "dog", dogId: 2 });
    expect(actionForKey("3", [1, 2])).toBeNull();
    expect(actionForKey("n", [])).toEqual({ kind: "not_ours" });
    expect(actionForKey("X", [])).toEqual({ kind: "not_a_dog" });
    expect(actionForKey("m", [])).toEqual({ kind: "mixed" });
    expect(actionForKey("s", [])).toEqual({ kind: "skip" });
    expect(actionForKey("ArrowRight", [])).toEqual({ kind: "skip" });
    expect(actionForKey("z", [])).toBe("undo");
    expect(actionForKey("Backspace", [])).toBe("undo");
    expect(actionForKey("q", [])).toBeNull();
  });
});

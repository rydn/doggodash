// The crop labelling page's pure logic (label-keys.ts), the dogs page helpers and the identity
// SSE invalidations.
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { keyedDogs } from "../src/api/dogs.js";
import { applyServerEvent } from "../src/api/events.js";
import { queryKeys } from "../src/api/keys.js";
import { dogWarnings, nextPresetColor, reorderPatches } from "../src/pages/dogs/dogs-math.js";
import {
  allLabelled,
  digitOf,
  galleryProgress,
  keyAction,
  labelRequest,
  mergePage,
  moveFocus,
  pushUndo,
  recordSession,
  sessionCounts,
  UNDO_LIMIT,
  undoBatch,
  withIdentity,
  withPosture,
} from "../src/pages/identity-label/label-keys.js";
import { CROP_T0, cropFixture, DOG_A, DOG_B, dogFixture, galleryFixture } from "./crop-fixtures.js";

const DOGS = [DOG_A, DOG_B];

describe("keyAction", () => {
  it("maps digits to the keyed dogs, 0 to not our dog, Shift to the whole track", () => {
    expect(keyAction({ key: "1", code: "Digit1" }, DOGS)).toEqual({
      type: "identity",
      choice: { identity: "dog", dogId: 1 },
      wholeTrack: false,
    });
    expect(keyAction({ key: "@", code: "Digit2", shiftKey: true }, DOGS)).toEqual({
      type: "identity",
      choice: { identity: "dog", dogId: 2 },
      wholeTrack: true,
    });
    expect(keyAction({ key: "0", code: "Numpad0" }, DOGS)).toEqual({
      type: "identity",
      choice: { identity: "not_ours", dogId: null },
      wholeTrack: false,
    });
    // No third dog: the key does nothing.
    expect(keyAction({ key: "3", code: "Digit3" }, DOGS)).toBeNull();
  });

  it("maps the letter keys", () => {
    const act = (key: string, shiftKey = false) => keyAction({ key, shiftKey }, DOGS);
    expect(act("u")).toMatchObject({ type: "identity", choice: { identity: "unsure" } });
    expect(act("b")).toMatchObject({ type: "identity", choice: { identity: "bad_crop" } });
    expect(act("y")).toEqual({ type: "posture", posture: "lying" });
    expect(act("s")).toEqual({ type: "posture", posture: "sitting" });
    expect(act("t")).toEqual({ type: "posture", posture: "standing" });
    expect(act("o")).toEqual({ type: "posture", posture: "other" });
    expect(act("Backspace")).toEqual({ type: "clear" });
    expect(act("z")).toEqual({ type: "undo" });
    expect(act("Enter")).toEqual({ type: "nextPage" });
    expect(act("?", true)).toEqual({ type: "help" });
    expect(act("Escape")).toEqual({ type: "closeHelp" });
    expect(act("h")).toEqual({ type: "move", direction: "left" });
    expect(act("j")).toEqual({ type: "move", direction: "down" });
    expect(act("k")).toEqual({ type: "move", direction: "up" });
    expect(act("l")).toEqual({ type: "move", direction: "right" });
    expect(act("ArrowDown")).toEqual({ type: "move", direction: "down" });
    expect(act("Y")).toEqual({ type: "posture", posture: "lying" });
    expect(act("U", true)).toBeNull();
    expect(act("q")).toBeNull();
  });

  it("reads digits from code before key", () => {
    expect(digitOf({ key: "!", code: "Digit1" })).toBe(1);
    expect(digitOf({ key: "7" })).toBe(7);
    expect(digitOf({ key: "a", code: "KeyA" })).toBeNull();
  });
});

describe("moveFocus", () => {
  it("moves in a grid and stays inside it", () => {
    expect(moveFocus(0, 10, 4, "right")).toBe(1);
    expect(moveFocus(0, 10, 4, "left")).toBe(0);
    expect(moveFocus(1, 10, 4, "down")).toBe(5);
    expect(moveFocus(7, 10, 4, "down")).toBe(7);
    expect(moveFocus(5, 10, 4, "up")).toBe(1);
    expect(moveFocus(9, 10, 4, "right")).toBe(9);
    expect(moveFocus(30, 10, 4, "left")).toBe(8);
    expect(moveFocus(0, 0, 4, "right")).toBe(0);
  });
});

describe("labels", () => {
  it("keeps the posture when the identity changes and toggles the posture", () => {
    const label = withIdentity(
      { identity: null, dogId: null, posture: "lying" },
      {
        identity: "dog",
        dogId: 2,
      },
    );
    expect(label).toEqual({ identity: "dog", dogId: 2, posture: "lying" });
    expect(withPosture(label, "sitting")).toEqual({
      identity: "dog",
      dogId: 2,
      posture: "sitting",
    });
    expect(withPosture(label, "lying")).toEqual({ identity: "dog", dogId: 2, posture: null });
    expect(withPosture({ identity: null, dogId: null, posture: "lying" }, "lying")).toBeNull();
    expect(withPosture(null, "other")).toEqual({ identity: null, dogId: null, posture: "other" });
  });

  it("builds PUT bodies that pass the contract (dogId only with dog)", () => {
    expect(labelRequest({ identity: "dog", dogId: 1, posture: null })).toEqual({
      identity: "dog",
      dogId: 1,
      posture: null,
    });
    expect(labelRequest({ identity: "unsure", dogId: null, posture: "standing" })).toEqual({
      identity: "unsure",
      posture: "standing",
    });
  });

  it("undoes with a batch restoring each crop's previous label", () => {
    expect(
      undoBatch({
        previous: [
          { embeddingId: 1, label: null },
          { embeddingId: 2, label: { identity: "dog", dogId: 2, posture: "lying" } },
          { embeddingId: 3, label: { identity: "not_ours", dogId: null, posture: null } },
        ],
      }),
    ).toEqual({
      items: [
        { embeddingId: 1, identity: null, posture: null },
        { embeddingId: 2, identity: "dog", dogId: 2, posture: "lying" },
        { embeddingId: 3, identity: "not_ours", posture: null },
      ],
    });
  });

  it("caps the undo stack", () => {
    let stack = pushUndo([], { previous: [] });
    for (let i = 0; i < UNDO_LIMIT + 5; i++) stack = pushUndo(stack, { previous: [] });
    expect(stack).toHaveLength(UNDO_LIMIT);
  });

  it("pages on once every crop has an identity (held-out crops do not count)", () => {
    const labelled = cropFixture({
      embeddingId: 1,
      label: { identity: "unsure", dogId: null, posture: null },
    });
    const postureOnly = cropFixture({
      embeddingId: 2,
      label: { identity: null, dogId: null, posture: "lying" },
    });
    const heldOut = cropFixture({ embeddingId: 3, heldOut: true });
    expect(allLabelled([labelled, heldOut])).toBe(true);
    expect(allLabelled([labelled, postureOnly])).toBe(false);
  });

  it("merges a refetch into the visible tiles without dropping labelled crops", () => {
    const local = { identity: "dog" as const, dogId: 1, posture: null };
    const visible = [
      cropFixture({ embeddingId: 1, label: local }),
      cropFixture({ embeddingId: 2 }),
    ];
    const fresh = [cropFixture({ embeddingId: 2, prediction: null, hasImage: false })];
    const merged = mergePage(visible, fresh);
    expect(merged.map((c) => c.embeddingId)).toEqual([1, 2]);
    expect(merged[0]?.label).toEqual(local);
    expect(merged[1]).toMatchObject({ prediction: null, hasImage: false });
  });
});

describe("session counters", () => {
  it("count the last label per crop by class and lighting", () => {
    let s = recordSession(new Map(), 1, "day", { identity: "dog", dogId: 1, posture: null });
    s = recordSession(s, 2, "ir", { identity: "dog", dogId: 1, posture: null });
    s = recordSession(s, 3, "day", { identity: "not_ours", dogId: null, posture: null });
    s = recordSession(s, 4, "day", { identity: "unsure", dogId: null, posture: null });
    s = recordSession(s, 2, "ir", { identity: "dog", dogId: 2, posture: null });
    s = recordSession(s, 3, "day", null);
    expect(Object.fromEntries(sessionCounts(s))).toEqual({
      1: { day: 1, ir: 0 },
      2: { day: 0, ir: 1 },
    });
  });

  it("measures gallery progress", () => {
    expect(galleryProgress(0, 3)).toBe(0);
    expect(galleryProgress(2, 4)).toBe(0.5);
    expect(galleryProgress(9, 3)).toBe(1);
    expect(galleryProgress(0, 0)).toBe(1);
  });
});

describe("dogs helpers", () => {
  it("keys the active dogs by sortOrder, nine at most", () => {
    const many = Array.from({ length: 11 }, (_, i) =>
      dogFixture({ id: i + 1, name: `Dog ${i + 1}`, sortOrder: 10 - i }),
    );
    const keyed = keyedDogs([...many, dogFixture({ id: 99, archived: true, sortOrder: 0 })]);
    expect(keyed).toHaveLength(9);
    expect(keyed[0]?.id).toBe(11);
    expect(keyed.some((d) => d.archived)).toBe(false);
  });

  it("renumbers the active dogs when one moves", () => {
    const dogs = [
      dogFixture({ id: 1, sortOrder: 0 }),
      dogFixture({ id: 2, sortOrder: 0 }),
      dogFixture({ id: 3, sortOrder: 5 }),
    ];
    expect(reorderPatches(dogs, 3, -1)).toEqual([
      { dogId: 3, sortOrder: 1 },
      { dogId: 2, sortOrder: 2 },
    ]);
    expect(reorderPatches(dogs, 1, -1)).toEqual([]);
  });

  it("picks the first unused preset colour", () => {
    expect(nextPresetColor([])).toBe("#e4572e");
    expect(nextPresetColor([DOG_A])).toBe("#2e86ab");
  });

  it("warns per dog about missing day and night crops", () => {
    const gallery = galleryFixture();
    expect(dogWarnings(gallery, 1, 3)).toEqual(["No night crops yet - night tracks stay unknown"]);
    expect(dogWarnings(gallery, 2, 3)).toEqual([
      "Day crops 1/3 - day tracks stay unknown",
      "Night crops 2/3 - night tracks stay unknown",
    ]);
    expect(dogWarnings(gallery, 7, 3)).toEqual(["No labelled crops yet - its tracks stay unknown"]);
  });
});

describe("identity SSE events", () => {
  function cached(client: QueryClient, keys: Record<string, readonly unknown[]>) {
    for (const key of Object.values(keys)) client.setQueryData(key, { cached: true });
    return () =>
      Object.fromEntries(
        Object.entries(keys).map(([name, key]) => [
          name,
          client.getQueryState(key)?.isInvalidated ?? null,
        ]),
      );
  }

  const KEYS = {
    trackList: queryKeys.analytics.trackList({}),
    track7: queryKeys.identity.track(7),
    track8: queryKeys.identity.track(8),
    crops: queryKeys.identity.cropList({ status: "unlabelled" }),
    review: queryKeys.identity.reviewList(5),
    gallery: queryKeys.identity.gallery(),
    evaluation: queryKeys.identity.evaluationOf({ heldOut: true }),
    tuning: queryKeys.identity.tuningOf({}),
    spans: queryKeys.identity.spans(),
    dogs: queryKeys.identity.dogs(),
    lanes1: [...queryKeys.activity.lanes("fake-1"), CROP_T0, CROP_T0 + 1000],
    lanes2: [...queryKeys.activity.lanes("fake-2"), CROP_T0, CROP_T0 + 1000],
    segments: queryKeys.activity.segments({ dogId: 1 }),
  };

  it("track.identity refreshes the track, lists, crops, review and that camera's lanes", () => {
    const client = new QueryClient();
    const state = cached(client, KEYS);
    applyServerEvent(client, {
      type: "track.identity",
      trackId: 7,
      cameraId: "fake-1",
      status: "dog",
      dogId: 1,
    });
    expect(state()).toEqual({
      trackList: true,
      track7: true,
      track8: false,
      crops: true,
      review: true,
      gallery: false,
      evaluation: false,
      tuning: false,
      spans: false,
      dogs: false,
      lanes1: true,
      lanes2: false,
      segments: false,
    });
  });

  it("identity.gallery refreshes the gallery, crops, evaluation and tuning", () => {
    const client = new QueryClient();
    const state = cached(client, KEYS);
    applyServerEvent(client, { type: "identity.gallery", rev: 5 });
    expect(state()).toMatchObject({
      trackList: false,
      track7: false,
      crops: true,
      review: false,
      gallery: true,
      evaluation: true,
      tuning: true,
      dogs: false,
      lanes1: false,
    });
  });

  it("activity.updated refreshes every activity query", () => {
    const client = new QueryClient();
    const state = cached(client, KEYS);
    applyServerEvent(client, { type: "activity.updated", trackId: 7 });
    expect(state()).toMatchObject({
      crops: false,
      gallery: false,
      lanes1: true,
      lanes2: true,
      segments: true,
    });
  });
});

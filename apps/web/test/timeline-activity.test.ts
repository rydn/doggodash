// Activity lane geometry (timeline-activity-math.ts).
import { describe, expect, it } from "vitest";
import {
  activityBlockAt,
  activityBlockLabel,
  activityBlocks,
  activityBridges,
  activityLanes,
  laneAtY,
  laneIndex,
  stateColor,
  UNKNOWN_LANE,
} from "../src/pages/timeline/timeline-activity-math.js";

const VIEW = { startMs: 0, endMs: 1000 };
const dog = (id: number, name: string, sortOrder: number, color = "#ff0000") => ({
  id,
  name,
  color,
  sortOrder,
  archived: false,
});
const seg = (
  trackId: number,
  dogId: number | null,
  startMs: number,
  endMs: number,
  state: "stationary" | "walking" | "running" = "walking",
  posture: "lying" | null = null,
) => ({ trackId, dogId, startMs, endMs, state, posture });

describe("activityLanes", () => {
  it("lists used dogs by sort order, then deleted ids, then Unknown", () => {
    const lanes = activityLanes(
      {
        segments: [seg(1, 2, 0, 10), seg(2, 1, 0, 10), seg(3, null, 0, 10), seg(4, 9, 0, 10)],
        interactions: [],
      },
      [dog(1, "Rex", 1), dog(2, "Ada", 0), dog(3, "Unused", 2)],
    );
    expect(lanes.map((l) => l.label)).toEqual(["Ada", "Rex", "Dog 9", "Unknown"]);
    expect(lanes[3]?.key).toBe(UNKNOWN_LANE);
    expect(laneIndex(lanes, null)).toBe(3);
    expect(laneIndex(lanes, 3)).toBe(-1);
  });

  it("has no lanes without data", () => {
    expect(activityLanes({ segments: [], interactions: [] }, [dog(1, "Rex", 0)])).toEqual([]);
  });

  it("includes dogs that only appear in an interaction", () => {
    const lanes = activityLanes(
      {
        segments: [],
        interactions: [{ id: 1, trackA: 1, trackB: 2, dogA: 1, dogB: 2, startMs: 0, endMs: 5 }],
      },
      [dog(1, "Rex", 0), dog(2, "Ada", 1)],
    );
    expect(lanes.map((l) => l.label)).toEqual(["Rex", "Ada"]);
  });
});

describe("activityBlocks", () => {
  it("keeps only the lane's segments, clips them to the view and enforces 2 px", () => {
    const blocks = activityBlocks(
      [
        seg(1, 1, -500, 100),
        seg(2, 1, 400, 401),
        seg(3, 2, 0, 1000),
        seg(4, 1, 2000, 3000),
        seg(5, 1, 900, 5000),
      ],
      1,
      VIEW,
      100,
    );
    expect(blocks.map((b) => b.trackId)).toEqual([1, 2, 5]);
    expect(blocks[0]).toMatchObject({ x: 0, width: 10 });
    expect(blocks[1]?.width).toBe(2);
    expect(blocks[2]).toMatchObject({ x: 90, width: 10 });
  });

  it("matches the Unknown lane with a null dog and handles an empty view", () => {
    expect(activityBlocks([seg(1, null, 0, 500)], null, VIEW, 100)).toHaveLength(1);
    expect(activityBlocks([seg(1, null, 0, 500)], null, VIEW, 0)).toEqual([]);
    expect(activityBlocks([seg(1, null, 0, 500)], null, { startMs: 5, endMs: 5 }, 100)).toEqual([]);
  });

  it("finds the latest block under a pixel", () => {
    const blocks = activityBlocks([seg(1, 1, 0, 500), seg(2, 1, 250, 750)], 1, VIEW, 100);
    expect(activityBlockAt(blocks, 30)?.trackId).toBe(2);
    expect(activityBlockAt(blocks, 10)?.trackId).toBe(1);
    expect(activityBlockAt(blocks, 90)).toBeNull();
  });
});

describe("activityBridges", () => {
  const lanes = activityLanes(
    { segments: [seg(1, 1, 0, 10), seg(2, 2, 0, 10), seg(3, null, 0, 10)], interactions: [] },
    [dog(1, "Rex", 0), dog(2, "Ada", 1)],
  );
  const play = (dogA: number | null, dogB: number | null, startMs = 100, endMs = 300) => ({
    id: 7,
    trackA: 1,
    trackB: 2,
    dogA,
    dogB,
    startMs,
    endMs,
  });

  it("joins two lanes upper first", () => {
    const [b] = activityBridges([play(2, 1)], lanes, VIEW, 100);
    expect(b).toMatchObject({ laneA: 0, laneB: 1, x: 10, width: 20, interactionId: 7 });
  });

  it("bridges to the Unknown lane but not within one lane or outside the view", () => {
    expect(activityBridges([play(1, null)], lanes, VIEW, 100)[0]).toMatchObject({
      laneA: 0,
      laneB: 2,
    });
    expect(activityBridges([play(null, null)], lanes, VIEW, 100)).toEqual([]);
    expect(activityBridges([play(1, 1)], lanes, VIEW, 100)).toEqual([]);
    expect(activityBridges([play(1, 2, 2000, 3000)], lanes, VIEW, 100)).toEqual([]);
    expect(activityBridges([play(1, 99)], lanes, VIEW, 100)).toEqual([]);
  });
});

describe("colours, labels and lane hit tests", () => {
  it("shades the dog colour by state, light to dark", () => {
    expect(stateColor("#ff8000", "stationary")).toBe("rgba(255, 128, 0, 0.3)");
    expect(stateColor("#ff8000", "walking")).toBe("rgba(255, 128, 0, 0.6)");
    expect(stateColor("#ff8000", "running")).toBe("rgba(255, 128, 0, 1)");
    expect(stateColor("nope", "running")).toBe("rgba(154, 161, 178, 1)");
  });

  it("words a block", () => {
    expect(activityBlockLabel({ state: "running", posture: null }, "Rex", "13:02:10")).toBe(
      "Rex: running from 13:02:10",
    );
    expect(activityBlockLabel({ state: "stationary", posture: "lying" }, "Ada", "01:00:00")).toBe(
      "Ada: resting, lying from 01:00:00",
    );
  });

  it("maps y to a stacked lane", () => {
    expect(laneAtY(5, 10, 11, 2, 2)).toBe(-1);
    expect(laneAtY(10, 10, 11, 2, 2)).toBe(0);
    expect(laneAtY(23, 10, 11, 2, 2)).toBe(1);
    expect(laneAtY(36, 10, 11, 2, 2)).toBe(-1);
  });
});

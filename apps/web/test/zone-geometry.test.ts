import { ZONE_MAX_POINTS, type ZonePoint, zonePolygonSchema } from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import {
  arrowDelta,
  clamp01,
  closesPolygon,
  doubledArea,
  edgeMidpoint,
  frameSize,
  insertPoint,
  movePoint,
  NUDGE_STEP,
  NUDGE_STEP_LARGE,
  nudgePoint,
  pointFromClient,
  polygonArea,
  polygonProblem,
  presetPose,
  removePoint,
  roundPoint,
  segmentsIntersect,
  selfIntersects,
  svgPoints,
  zonesForPreset,
} from "../src/pages/camera/zone-geometry.js";
import { LAWN_POSITION, poseEntryFixture, zoneFixture } from "./analytics-fixtures.js";
import { cameraFixture, ptzStateFixture } from "./fixtures.js";

const square: ZonePoint[] = [
  [0.2, 0.2],
  [0.6, 0.2],
  [0.6, 0.6],
  [0.2, 0.6],
];

describe("normalised coordinates", () => {
  it("clamps to the frame and rounds to 4 decimals", () => {
    expect(clamp01(-0.2)).toBe(0);
    expect(clamp01(1.7)).toBe(1);
    expect(clamp01(Number.NaN)).toBe(0);
    expect(roundPoint([0.123456, 0.987654])).toEqual([0.1235, 0.9877]);
    expect(roundPoint([-1, 2])).toEqual([0, 1]);
  });

  it("maps a pointer inside the element's box to 0..1, whatever the display size", () => {
    const rect = { left: 100, top: 50, width: 800, height: 450 };
    expect(pointFromClient(100, 50, rect)).toEqual([0, 0]);
    expect(pointFromClient(900, 500, rect)).toEqual([1, 1]);
    expect(pointFromClient(500, 275, rect)).toEqual([0.5, 0.5]);
    expect(pointFromClient(300, 140, rect)).toEqual([0.25, 0.2]);
    // Outside the box (a drag past the edge) clamps to the frame.
    expect(pointFromClient(0, 1000, rect)).toEqual([0, 1]);
    // An element without a box yet (not laid out) gives the origin, never NaN.
    expect(pointFromClient(10, 10, { left: 0, top: 0, width: 0, height: 0 })).toEqual([0, 0]);
  });

  it("draws in the sub stream's pixel space so handles stay round", () => {
    expect(frameSize(cameraFixture())).toEqual({ width: 640, height: 360 });
    const mainOnly = cameraFixture({
      streams: [
        {
          kind: "main",
          width: 2880,
          height: 1620,
          fps: 20,
          videoCodec: "h264",
          audioCodec: null,
          state: "online",
        },
      ],
    });
    expect(frameSize(mainOnly)).toEqual({ width: 2880, height: 1620 });
    expect(frameSize(cameraFixture({ streams: [] }))).toEqual({ width: 640, height: 360 });
    expect(svgPoints(square, { width: 640, height: 360 })).toBe("128,72 384,72 384,216 128,216");
  });
});

describe("polygon checks", () => {
  it("computes the area as a fraction of the frame", () => {
    expect(polygonArea(square)).toBeCloseTo(0.16, 10);
    expect(doubledArea(square)).toBeCloseTo(0.32, 10);
    expect(doubledArea([...square].reverse())).toBeCloseTo(-0.32, 10);
  });

  it("detects crossing edges", () => {
    expect(segmentsIntersect([0, 0], [1, 1], [0, 1], [1, 0])).toBe(true);
    expect(segmentsIntersect([0, 0], [1, 0], [0, 1], [1, 1])).toBe(false);
    // Collinear and overlapping counts as touching.
    expect(segmentsIntersect([0, 0], [0.5, 0], [0.4, 0], [1, 0])).toBe(true);
    expect(selfIntersects(square)).toBe(false);
    const bowtie: ZonePoint[] = [
      [0.2, 0.2],
      [0.6, 0.6],
      [0.6, 0.2],
      [0.2, 0.6],
    ];
    expect(selfIntersects(bowtie)).toBe(true);
    expect(selfIntersects(square.slice(0, 3))).toBe(false);
  });

  it("explains why a polygon cannot be saved", () => {
    expect(polygonProblem(square)).toBeNull();
    expect(polygonProblem(square.slice(0, 2))).toMatch(/at least 3/);
    const tooMany = Array.from({ length: ZONE_MAX_POINTS + 1 }, (_, i): ZonePoint => {
      const a = (i / (ZONE_MAX_POINTS + 1)) * 2 * Math.PI;
      return roundPoint([0.5 + 0.4 * Math.cos(a), 0.5 + 0.4 * Math.sin(a)]);
    });
    expect(polygonProblem(tooMany)).toMatch(/at most 32/);
    expect(polygonProblem(tooMany.slice(0, ZONE_MAX_POINTS))).toBeNull();
    expect(
      polygonProblem([
        [0.2, 0.2],
        [0.6, 0.6],
        [0.6, 0.2],
        [0.2, 0.6],
      ]),
    ).toMatch(/must not cross/);
    // Collinear points enclose nothing; the shared schema agrees.
    const flat: ZonePoint[] = [
      [0.1, 0.1],
      [0.5, 0.1],
      [0.9, 0.1],
    ];
    expect(polygonProblem(flat)).toMatch(/enclose an area/);
    expect(zonePolygonSchema.safeParse(flat).success).toBe(false);
  });

  it("only passes polygons the shared schema accepts", () => {
    expect(zonePolygonSchema.safeParse(square).success).toBe(true);
  });
});

describe("editing operations", () => {
  it("inserts, moves, nudges and removes corners without mutating the input", () => {
    const frozen = Object.freeze([...square]) as readonly ZonePoint[];
    const mid = edgeMidpoint(frozen, 0);
    expect(mid).toEqual([0.4, 0.2]);
    expect(edgeMidpoint(frozen, 3)).toEqual([0.2, 0.4]);

    const inserted = insertPoint(frozen, 0, mid);
    expect(inserted).toHaveLength(5);
    expect(inserted[1]).toEqual([0.4, 0.2]);
    // Appending while drawing = insert after the last point.
    expect(insertPoint([], -1, [0.3, 0.3])).toEqual([[0.3, 0.3]]);
    expect(insertPoint(frozen, frozen.length - 1, [0.1, 0.9]).at(-1)).toEqual([0.1, 0.9]);

    expect(movePoint(frozen, 2, [1.4, 0.75555555])[2]).toEqual([1, 0.7556]);
    expect(movePoint(frozen, 9, [0.5, 0.5])).toEqual(square);

    expect(nudgePoint(frozen, 0, NUDGE_STEP, -NUDGE_STEP)[0]).toEqual([0.205, 0.195]);
    expect(nudgePoint(frozen, 0, -1, -1)[0]).toEqual([0, 0]);

    expect(removePoint(inserted, 1)).toEqual(square);
    expect(removePoint(frozen, 0)).toEqual(square.slice(1));
    // A zone keeps at least 3 corners.
    const triangle = square.slice(0, 3);
    expect(removePoint(triangle, 0)).toEqual(triangle);
    expect(removePoint(frozen, 7)).toEqual(square);
    expect(frozen).toEqual(square);
  });

  it("stops inserting at the maximum number of corners", () => {
    const full = Array.from({ length: ZONE_MAX_POINTS }, (_, i): ZonePoint => [i / 100, 0.5]);
    expect(insertPoint(full, 3, [0.5, 0.5])).toHaveLength(ZONE_MAX_POINTS);
  });

  it("closes a drawn outline when clicking near its first corner", () => {
    expect(closesPolygon(square, [0.205, 0.21])).toBe(true);
    expect(closesPolygon(square, [0.3, 0.3])).toBe(false);
    expect(closesPolygon(square.slice(0, 2), [0.2, 0.2])).toBe(false);
  });

  it("maps arrow keys to nudges", () => {
    expect(arrowDelta("ArrowLeft", false)).toEqual([-NUDGE_STEP, 0]);
    expect(arrowDelta("ArrowDown", true)).toEqual([0, NUDGE_STEP_LARGE]);
    expect(arrowDelta("Enter", false)).toBeNull();
  });
});

describe("zones and presets", () => {
  it("lists only the zones of the preset", () => {
    const zones = [
      zoneFixture({ id: 1, presetId: 1 }),
      zoneFixture({ id: 2, presetId: 2 }),
      zoneFixture({ id: 3, presetId: 1 }),
    ];
    expect(zonesForPreset(zones, 1).map((z) => z.id)).toEqual([1, 3]);
    expect(zonesForPreset(zones, null)).toEqual([]);
    expect(zonesForPreset([zoneFixture({ presetId: null })], null)).toHaveLength(1);
  });

  it("knows when a PTZ camera rests on a preset", () => {
    const ptz = ptzStateFixture({ position: LAWN_POSITION });
    expect(presetPose(undefined, [])).toEqual({ kind: "unknown" });
    expect(presetPose(ptz, undefined)).toEqual({ kind: "unknown" });
    expect(presetPose(ptz, [poseEntryFixture()])).toEqual({
      kind: "preset",
      presetId: 1,
      name: "Lawn",
    });
    expect(presetPose(ptz, [poseEntryFixture({ event: "startup", source: "system" })])).toEqual({
      kind: "preset",
      presetId: 1,
      name: "Lawn",
    });
  });

  it("refuses off-preset, while moving and for unknown presets", () => {
    const ptz = ptzStateFixture({ position: LAWN_POSITION });
    expect(presetPose({ ...ptz, moving: true }, [poseEntryFixture()])).toEqual({ kind: "moving" });
    expect(presetPose(ptz, [poseEntryFixture({ presetId: null })])).toEqual({
      kind: "off_preset",
    });
    expect(presetPose(ptz, [])).toEqual({ kind: "off_preset" });
    expect(presetPose(ptz, [poseEntryFixture({ event: "goto_preset" })])).toEqual({
      kind: "moving",
    });
    expect(presetPose(ptz, [poseEntryFixture({ event: "move_start", presetId: null })])).toEqual({
      kind: "moving",
    });
    expect(presetPose(ptz, [poseEntryFixture({ event: "external_move", presetId: null })])).toEqual(
      { kind: "off_preset" },
    );
    // A preset deleted since the move ended.
    expect(presetPose({ ...ptz, presets: [] }, [poseEntryFixture()])).toEqual({
      kind: "off_preset",
    });
    // The PTZ state already has the new position (ptz.stopped) but the pose log is not
    // refetched yet: still settling, not the previous preset.
    const arrived = { ...ptz, position: { pan: -0.4, tilt: 0.3, zoom: 0 } };
    expect(presetPose(arrived, [poseEntryFixture()])).toEqual({ kind: "moving" });
    // Reading noise within POSE_EPSILON is the same resting position.
    const jitter = { ...ptz, position: { pan: 0.51, tilt: -0.01, zoom: 0 } };
    expect(presetPose(jitter, [poseEntryFixture()])).toMatchObject({ kind: "preset" });
    expect(presetPose({ ...ptz, position: null }, [poseEntryFixture()])).toMatchObject({
      kind: "preset",
    });
    // Only the newest entry counts (the pose log is newest first).
    expect(
      presetPose(ptz, [
        poseEntryFixture({ id: 12, presetId: null }),
        poseEntryFixture({ id: 11, presetId: 1 }),
      ]),
    ).toEqual({ kind: "off_preset" });
  });
});

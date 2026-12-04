import { analyticsCoverage, type DbHandle } from "@doggodash/db";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CoverageTracker, coverageStateOf } from "../../src/analytics/coverage.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { memoryDb, silentLogger, testConfigs } from "../helpers.js";

const T0 = 1_764_000_000_000;

function rows(db: DbHandle) {
  return db.db
    .select({
      cameraId: analyticsCoverage.cameraId,
      startMs: analyticsCoverage.startMs,
      endMs: analyticsCoverage.endMs,
      state: analyticsCoverage.state,
    })
    .from(analyticsCoverage)
    .orderBy(asc(analyticsCoverage.id))
    .all();
}

describe("coverageStateOf", () => {
  it("maps daemon camera states; starting has no coverage state", () => {
    expect(coverageStateOf("analysing")).toBe("analysing");
    expect(coverageStateOf("paused")).toBe("paused_talk");
    expect(coverageStateOf("ptz_moving")).toBe("ptz_moving");
    expect(coverageStateOf("stream_error")).toBe("stream_error");
    expect(coverageStateOf("disabled")).toBe("disabled");
    expect(coverageStateOf("error")).toBe("error");
    expect(coverageStateOf("starting")).toBeNull();
  });
});

describe("CoverageTracker", () => {
  let db: DbHandle;
  let tracker: CoverageTracker;

  beforeEach(() => {
    db = memoryDb();
    reconcileCameras(db.db, testConfigs("/tmp/unused").cameras, T0);
    tracker = new CoverageTracker(db, silentLogger());
  });
  afterEach(() => db.sqlite.close());

  it("keeps one open row per camera and starts the next where the last one ends", () => {
    tracker.set("fake-1", "analysing", T0, T0);
    tracker.set("fake-1", "analysing", T0 + 5000, T0 + 5000); // same state: no new row
    tracker.extend(T0 + 60_000);
    tracker.set("fake-1", "paused_talk", T0 + 70_000, T0 + 70_000);
    tracker.set("fake-1", null, T0 + 90_000, T0 + 90_000); // starting: gap
    tracker.set("fake-1", "analysing", T0 + 95_000, T0 + 95_000);
    expect(tracker.state("fake-1")).toBe("analysing");
    expect(rows(db)).toEqual([
      { cameraId: "fake-1", startMs: T0, endMs: T0 + 70_000, state: "analysing" },
      { cameraId: "fake-1", startMs: T0 + 70_000, endMs: T0 + 90_000, state: "paused_talk" },
      { cameraId: "fake-1", startMs: T0 + 95_000, endMs: T0 + 95_000, state: "analysing" },
    ]);
  });

  it("never lets replayed or future states make rows overlap", () => {
    tracker.set("fake-1", "analysing", T0 + 10_000, T0 + 10_000);
    // An older state (a replay) starts no earlier than the open row ...
    tracker.set("fake-1", "stream_error", T0, T0 + 20_000);
    // ... and a state from the future no later than now.
    tracker.set("fake-1", "analysing", T0 + 99_000, T0 + 30_000);
    tracker.set("fake-1", null, T0 + 40_000, T0 + 40_000);
    // After a gap, not before the last row's end.
    tracker.set("fake-1", "disabled", T0 + 35_000, T0 + 50_000);
    expect(rows(db)).toEqual([
      { cameraId: "fake-1", startMs: T0 + 10_000, endMs: T0 + 10_000, state: "analysing" },
      { cameraId: "fake-1", startMs: T0 + 10_000, endMs: T0 + 30_000, state: "stream_error" },
      { cameraId: "fake-1", startMs: T0 + 30_000, endMs: T0 + 40_000, state: "analysing" },
      { cameraId: "fake-1", startMs: T0 + 40_000, endMs: T0 + 40_000, state: "disabled" },
    ]);
  });

  it("extends open rows and closes them all on stop", () => {
    tracker.set("fake-1", "analysing", T0, T0);
    tracker.set("fake-2", "daemon_down", T0, T0);
    tracker.extend(T0 + 60_000, ["fake-1"]);
    expect(rows(db).map((r) => r.endMs)).toEqual([T0 + 60_000, T0]);
    tracker.closeAll(T0 + 61_000);
    expect(rows(db).map((r) => r.endMs)).toEqual([T0 + 61_000, T0 + 61_000]);
    expect(tracker.state("fake-1")).toBeNull();
    // The next row starts after the closed one.
    tracker.set("fake-1", "analysing", T0 + 1000, T0 + 70_000);
    expect(rows(db)[2]).toMatchObject({ startMs: T0 + 61_000, state: "analysing" });
  });

  it("computes the analysing fraction of a window, live part included", () => {
    expect(tracker.fraction("fake-1", T0, T0 + 100_000)).toBeNull();
    tracker.set("fake-1", "analysing", T0, T0);
    tracker.set("fake-1", "ptz_moving", T0 + 25_000, T0 + 25_000);
    tracker.set("fake-1", "analysing", T0 + 50_000, T0 + 50_000);
    // Stored: 25 s analysing; the open row is stored up to its start only.
    expect(tracker.fraction("fake-1", T0, T0 + 100_000)).toBeCloseTo(0.25);
    // Connected: the open analysing row counts up to "now".
    expect(tracker.fraction("fake-1", T0, T0 + 100_000, T0 + 100_000)).toBeCloseTo(0.75);
    // Clipped to the window.
    expect(tracker.fraction("fake-1", T0 + 10_000, T0 + 30_000)).toBeCloseTo(0.75);
    expect(tracker.fraction("fake-2", T0, T0 + 100_000)).toBeNull();
  });
});

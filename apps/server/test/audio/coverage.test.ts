import { audioCoverage, type DbHandle } from "@doggodash/db";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AudioCoverageTracker,
  audioCoverageStateOf,
  lastListeningEnd,
} from "../../src/audio/coverage.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { memoryDb, silentLogger, testConfigs } from "../helpers.js";

const T0 = 1_764_000_000_000;

describe("audioCoverageStateOf", () => {
  it("maps the daemon's audio states (design-5)", () => {
    expect(audioCoverageStateOf("listening", null)).toBe("listening");
    expect(audioCoverageStateOf("starting", null)).toBe("no_stream");
    expect(audioCoverageStateOf("off", "disabled")).toBe("disabled");
    expect(audioCoverageStateOf("off", "no_stream")).toBe("no_stream");
    expect(audioCoverageStateOf("off", null)).toBe("disabled");
    expect(audioCoverageStateOf("off", null, () => "no_stream")).toBe("no_stream");
    expect(audioCoverageStateOf("paused", "talk")).toBe("paused_talk");
    expect(audioCoverageStateOf("stream_error", "eof")).toBe("stream_error");
    expect(audioCoverageStateOf("no_model", null)).toBe("no_model");
    expect(audioCoverageStateOf("error", null)).toBe("error");
  });
});

describe("AudioCoverageTracker", () => {
  let db: DbHandle;
  let tracker: AudioCoverageTracker;
  const rows = () =>
    db.db
      .select({
        cameraId: audioCoverage.cameraId,
        startMs: audioCoverage.startMs,
        endMs: audioCoverage.endMs,
        state: audioCoverage.state,
      })
      .from(audioCoverage)
      .orderBy(asc(audioCoverage.id))
      .all();

  beforeEach(() => {
    db = memoryDb();
    reconcileCameras(db.db, testConfigs("/tmp/unused").cameras, T0);
    tracker = new AudioCoverageTracker(db, silentLogger());
  });
  afterEach(() => db.sqlite.close());

  it("keeps one open row per camera, closed by the next state at the same instant", () => {
    tracker.set("fake-1", "no_stream", T0, T0);
    tracker.set("fake-1", "listening", T0 + 1000, T0 + 1000);
    tracker.set("fake-1", "listening", T0 + 2000, T0 + 2000); // same state: nothing
    tracker.extend(T0 + 60_000);
    tracker.set("fake-1", "paused_talk", T0 + 70_000, T0 + 70_000);
    expect(tracker.state("fake-1")).toBe("paused_talk");
    expect(rows()).toEqual([
      { cameraId: "fake-1", startMs: T0, endMs: T0 + 1000, state: "no_stream" },
      { cameraId: "fake-1", startMs: T0 + 1000, endMs: T0 + 70_000, state: "listening" },
      { cameraId: "fake-1", startMs: T0 + 70_000, endMs: T0 + 70_000, state: "paused_talk" },
    ]);
  });

  it("never lets replayed or future states overlap rows, and closes on null and closeAll", () => {
    tracker.set("fake-2", "listening", T0 + 5000, T0 + 5000);
    // An older state (a replay) starts where the open row started.
    tracker.set("fake-2", "stream_error", T0, T0 + 6000);
    // A future one is clamped to now.
    tracker.set("fake-2", "listening", T0 + 99_000, T0 + 7000);
    tracker.set("fake-2", null, T0 + 8000, T0 + 8000);
    expect(tracker.state("fake-2")).toBeNull();
    tracker.set("fake-2", "daemon_down", T0 + 1000, T0 + 9000); // floor: the last end
    tracker.closeAll(T0 + 20_000);
    expect(rows()).toEqual([
      { cameraId: "fake-2", startMs: T0 + 5000, endMs: T0 + 5000, state: "listening" },
      { cameraId: "fake-2", startMs: T0 + 5000, endMs: T0 + 7000, state: "stream_error" },
      { cameraId: "fake-2", startMs: T0 + 7000, endMs: T0 + 8000, state: "listening" },
      { cameraId: "fake-2", startMs: T0 + 8000, endMs: T0 + 20_000, state: "daemon_down" },
    ]);
    expect(tracker.state("fake-2")).toBeNull();
  });

  it("finds the last listening end before a bound", () => {
    expect(lastListeningEnd(db.db, "fake-1", T0)).toBeNull();
    tracker.set("fake-1", "listening", T0, T0);
    tracker.extend(T0 + 50_000);
    tracker.set("fake-1", "daemon_down", T0 + 50_000, T0 + 50_000);
    tracker.extend(T0 + 90_000);
    expect(lastListeningEnd(db.db, "fake-1", T0 + 100_000)).toBe(T0 + 50_000);
    expect(lastListeningEnd(db.db, "fake-1", T0 + 20_000)).toBe(T0 + 20_000);
    expect(lastListeningEnd(db.db, "fake-2", T0 + 100_000)).toBeNull();
  });
});

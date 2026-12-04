import type { DbHandle } from "@doggodash/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordingFile } from "../../src/playback/files.js";
import {
  computeGaps,
  recordingDays,
  resolveAt,
  segmentsInRange,
  timeline,
} from "../../src/playback/timeline.js";
import { memoryDb } from "../helpers.js";
import { insertCamera, insertSegment } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 1, 23, 58, 0);
const MIN = 60_000;

describe("computeGaps", () => {
  it("reports holes over 2 s and the edges", () => {
    const segs = [
      { startMs: 10_000, endMs: 20_000 },
      { startMs: 21_500, endMs: 30_000 }, // 1.5 s hole: not a gap
      { startMs: 40_000, endMs: 50_000 },
    ];
    expect(computeGaps(segs, 0, 60_000, 1e12)).toEqual([
      { startMs: 0, endMs: 10_000 },
      { startMs: 30_000, endMs: 40_000 },
      { startMs: 50_000, endMs: 60_000 },
    ]);
  });

  it("is the whole range when nothing is recorded, but never extends past now", () => {
    expect(computeGaps([], 0, 60_000, 1e12)).toEqual([{ startMs: 0, endMs: 60_000 }]);
    expect(computeGaps([], 0, 60_000, 30_000)).toEqual([{ startMs: 0, endMs: 30_000 }]);
    expect(computeGaps([], 50_000, 60_000, 10_000)).toEqual([]);
  });

  it("handles overlapping segments and segments that straddle the range", () => {
    const segs = [
      { startMs: -5_000, endMs: 12_000 },
      { startMs: 5_000, endMs: 30_000 },
      { startMs: 10_000, endMs: 15_000 }, // inside the previous one
      { startMs: 31_000, endMs: 70_000 },
    ];
    expect(computeGaps(segs, 0, 60_000, 1e12)).toEqual([]);
  });
});

describe("recording index queries", () => {
  let handle: DbHandle;

  beforeEach(() => {
    handle = memoryDb();
    insertCamera(handle.db, "fake-1");
    insertCamera(handle.db, "fake-2");
    // Two contiguous minutes across UTC midnight, a 3 min hole, one degraded (sub) minute.
    insertSegment(handle.db, { path: "a", startMs: T0, durationMs: MIN, bytes: 100 });
    insertSegment(handle.db, { path: "b", startMs: T0 + MIN, durationMs: MIN, bytes: 200 });
    insertSegment(handle.db, {
      path: "c",
      startMs: T0 + 5 * MIN,
      durationMs: MIN,
      bytes: 300,
      streamKind: "sub",
      hasGap: true,
    });
    insertSegment(handle.db, { cameraId: "fake-2", path: "x", startMs: T0, durationMs: MIN });
  });
  afterEach(() => handle.sqlite.close());

  it("timeline lists overlapping segments of one camera and the gaps", () => {
    const tl = timeline(handle.db, "fake-1", T0 + 30_000, T0 + 7 * MIN, T0 + 10 * MIN);
    expect(tl.segments.map((s) => [s.startMs - T0, s.endMs - T0, s.stream, s.hasGap])).toEqual([
      [0, MIN, "main", false],
      [MIN, 2 * MIN, "main", false],
      [5 * MIN, 6 * MIN, "sub", true],
    ]);
    expect(tl.gaps.map((g) => [g.startMs - T0, g.endMs - T0])).toEqual([
      [2 * MIN, 5 * MIN],
      [6 * MIN, 7 * MIN],
    ]);
  });

  it("range bounds are half-open", () => {
    expect(segmentsInRange(handle.db, "fake-1", T0 + MIN, T0 + 2 * MIN)).toHaveLength(1);
    expect(segmentsInRange(handle.db, "fake-1", T0 + 2 * MIN, T0 + 5 * MIN)).toHaveLength(0);
  });

  it("days groups bytes and duration by UTC day of the segment start", () => {
    expect(recordingDays(handle.db, "fake-1", T0 - 86_400_000, T0 + 86_400_000)).toEqual([
      { day: "2026-12-01", bytes: 300, recordedMs: 2 * MIN },
      { day: "2026-12-02", bytes: 300, recordedMs: MIN },
    ]);
    expect(recordingDays(handle.db, "fake-1", T0 + 10 * MIN, T0 + 20 * MIN)).toEqual([]);
  });

  it("at resolves a time to a segment and offset, else the next start", () => {
    expect(resolveAt(handle.db, "fake-1", T0 + MIN + 1234)).toEqual({
      found: { segmentId: 2, offsetMs: 1234 },
    });
    expect(resolveAt(handle.db, "fake-1", T0)).toEqual({ found: { segmentId: 1, offsetMs: 0 } });
    expect(resolveAt(handle.db, "fake-1", T0 + 3 * MIN)).toEqual({
      found: null,
      nextStartMs: T0 + 5 * MIN,
    });
    expect(resolveAt(handle.db, "fake-1", T0 + 6 * MIN)).toEqual({
      found: null,
      nextStartMs: null,
    });
  });
});

describe("recordingFile", () => {
  const root = "/data/recordings";

  it("resolves database paths inside the recordings dir", () => {
    expect(recordingFile(root, "fake-1/2026-12-01/10-00-00.mp4")).toBe(
      "/data/recordings/fake-1/2026-12-01/10-00-00.mp4",
    );
    expect(recordingFile(`${root}/`, "fake-1/./x.mp4")).toBe("/data/recordings/fake-1/x.mp4");
  });

  it("refuses anything that leaves it", () => {
    for (const bad of [
      "../db/doggodash.sqlite",
      "fake-1/../../etc/passwd",
      "/etc/passwd",
      "..",
      "",
      ".",
      "a\0b",
    ]) {
      expect(recordingFile(root, bad), bad).toBeNull();
    }
  });
});

// Marker lane math (phase 2): track blocks, hit testing, seeking and coverage hatching. The
// phase-1 timeline math keeps its own tests in timeline-math.test.ts.
import { type CoverageSpan, TRACK_PLAY_PREROLL_MS, type TrackMarker } from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import {
  adjacentMarker,
  analyticsOffSpans,
  COVERAGE_GRACE_MS,
  DAY_MS,
  HOUR_MS,
  MARKER_MIN_PX,
  MINUTE_MS,
  markerAt,
  markerBlocks,
  markerEndMs,
  markerSeekMs,
  offStateAt,
  spanBars,
} from "../src/pages/timeline/timeline-math.js";

const T0 = Date.UTC(2026, 11, 3, 0, 0, 0);
const DAY = { startMs: T0, endMs: T0 + DAY_MS };
// One pixel per minute.
const WIDTH = 1440;
const LATER = T0 + 2 * DAY_MS;

function at(min: number): number {
  return T0 + min * MINUTE_MS;
}

function marker(
  id: number,
  startMin: number,
  endMin: number | null,
  cls: TrackMarker["class"] = "dog",
): TrackMarker {
  return { id, class: cls, startMs: at(startMin), endMs: endMin === null ? null : at(endMin) };
}

function cov(startMin: number, endMin: number, state: CoverageSpan["state"]): CoverageSpan {
  return { startMs: at(startMin), endMs: at(endMin), state };
}

describe("markerBlocks", () => {
  it("places a track at its time with its class", () => {
    expect(markerBlocks([marker(1, 60, 70)], DAY, WIDTH, LATER)).toEqual([
      { x: 60, width: 10, class: "dog", startMs: at(60), endMs: at(70), trackIds: [1] },
    ]);
  });

  it("keeps short tracks visible", () => {
    const [block] = markerBlocks([marker(1, 60, 60.1)], DAY, WIDTH, LATER);
    expect(block?.width).toBe(MARKER_MIN_PX);
  });

  it("merges blocks of one class less than 2 px apart, not further", () => {
    const merged = markerBlocks([marker(2, 102.5, 103), marker(1, 100, 101)], DAY, WIDTH, LATER);
    // Each track is at least MARKER_MIN_PX wide: 100..102, then 102.5..104.5 joins it.
    expect(merged).toEqual([
      { x: 100, width: 4.5, class: "dog", startMs: at(100), endMs: at(103), trackIds: [1, 2] },
    ]);
    const apart = markerBlocks([marker(1, 100, 101), marker(2, 105, 106)], DAY, WIDTH, LATER);
    expect(apart.map((b) => b.trackIds)).toEqual([[1], [2]]);
  });

  it("never merges different classes and draws dogs last", () => {
    const blocks = markerBlocks(
      [marker(1, 100, 101), marker(2, 101.5, 102, "person"), marker(3, 50, 51, "bird")],
      DAY,
      WIDTH,
      LATER,
    );
    expect(blocks.map((b) => b.class)).toEqual(["bird", "person", "dog"]);
  });

  it("runs open tracks to now, clipped to the view", () => {
    const now = at(200);
    expect(markerEndMs(marker(1, 190, null), now)).toBe(now);
    expect(markerBlocks([marker(1, 190, null)], DAY, WIDTH, now)[0]).toMatchObject({
      x: 190,
      width: 10,
      endMs: now,
    });
    expect(markerBlocks([marker(1, 1430, null)], DAY, WIDTH, LATER)[0]).toMatchObject({
      x: 1430,
      width: 10,
    });
  });

  it("clips to the view and drops tracks outside it", () => {
    const blocks = markerBlocks(
      [marker(1, -10, 5), marker(2, -30, -20), marker(3, 1500, 1510), marker(4, 1439.95, 1440)],
      DAY,
      WIDTH,
      LATER,
    );
    expect(blocks.map((b) => [b.trackIds[0], b.x, b.width])).toEqual([
      [1, 0, 5],
      [4, WIDTH - MARKER_MIN_PX, MARKER_MIN_PX],
    ]);
  });

  it("is empty without a width", () => {
    expect(markerBlocks([marker(1, 60, 70)], DAY, 0, LATER)).toEqual([]);
  });
});

describe("markerAt", () => {
  const blocks = markerBlocks(
    [marker(1, 100, 110), marker(2, 105, 120, "person"), marker(3, 300, 301)],
    DAY,
    WIDTH,
    LATER,
  );

  it("returns the block under x, dogs first where blocks overlap", () => {
    expect(markerAt(blocks, 107)?.trackIds).toEqual([1]);
    expect(markerAt(blocks, 115)?.trackIds).toEqual([2]);
  });

  it("forgives a few pixels and picks the nearest", () => {
    expect(markerAt(blocks, 304)?.trackIds).toEqual([3]);
    expect(markerAt(blocks, 297)?.trackIds).toEqual([3]);
    expect(markerAt(blocks, 310)).toBeNull();
    expect(markerAt([], 10)).toBeNull();
  });
});

describe("markerSeekMs", () => {
  it("seeks a little before the track, never before the day", () => {
    expect(markerSeekMs(at(60), DAY)).toBe(at(60) - TRACK_PLAY_PREROLL_MS);
    expect(markerSeekMs(T0 + 1000, DAY)).toBe(T0);
  });
});

describe("adjacentMarker", () => {
  const markers = [marker(2, 660, 661), marker(1, 600, 601), marker(3, 720, null)];
  const seek = (min: number) => at(min) - TRACK_PLAY_PREROLL_MS;

  it("starts at the first track without a playhead", () => {
    expect(adjacentMarker(markers, null, 1, DAY, LATER)?.marker.id).toBe(1);
    expect(adjacentMarker(markers, null, -1, DAY, LATER)).toBeNull();
  });

  it("moves to the neighbours of the playhead", () => {
    const next = adjacentMarker(markers, at(630), 1, DAY, LATER);
    expect(next).toEqual({ marker: markers[0], seekMs: seek(660) });
    expect(adjacentMarker(markers, at(630), -1, DAY, LATER)?.marker.id).toBe(1);
  });

  it("moves on right after jumping to a track", () => {
    expect(adjacentMarker(markers, seek(660) + 500, 1, DAY, LATER)?.marker.id).toBe(3);
    expect(adjacentMarker(markers, seek(660) + 500, -1, DAY, LATER)?.marker.id).toBe(1);
  });

  it("stops at the ends and ignores other days", () => {
    expect(adjacentMarker(markers, at(800), 1, DAY, LATER)).toBeNull();
    expect(adjacentMarker(markers, at(500), -1, DAY, LATER)).toBeNull();
    const other = [marker(9, 1500, 1501)];
    expect(adjacentMarker(other, null, 1, DAY, LATER)).toBeNull();
  });
});

describe("analyticsOffSpans", () => {
  const now = at(12 * 60);

  it("hatches unknown time and non-analysing rows up to now", () => {
    const spans = analyticsOffSpans(
      [
        cov(5 * 60, 5 * 60 + 10, "paused_talk"),
        cov(60, 5 * 60, "analysing"),
        cov(310, 719, "analysing"),
      ],
      DAY,
      now,
    );
    expect(spans).toEqual([
      { startMs: T0, endMs: at(60), state: "unknown" },
      { startMs: at(300), endMs: at(310), state: "paused_talk" },
    ]);
  });

  it("does not trust an analysing row that stopped being extended", () => {
    const stale = now - COVERAGE_GRACE_MS - MINUTE_MS;
    const spans = analyticsOffSpans([{ startMs: T0, endMs: stale, state: "analysing" }], DAY, now);
    expect(spans).toEqual([{ startMs: stale, endMs: now, state: "unknown" }]);
  });

  it("is all unknown without coverage, and empty for the future", () => {
    expect(analyticsOffSpans([], DAY, now)).toEqual([
      { startMs: T0, endMs: now, state: "unknown" },
    ]);
    expect(analyticsOffSpans([], DAY, T0 - 1)).toEqual([]);
    expect(analyticsOffSpans([], DAY, LATER)).toEqual([
      { startMs: T0, endMs: T0 + DAY_MS, state: "unknown" },
    ]);
  });

  it("merges touching rows of one state and resolves overlaps in order", () => {
    expect(
      analyticsOffSpans(
        [cov(0, 60, "stream_error"), cov(60, 120, "stream_error"), cov(120, 1440, "analysing")],
        DAY,
        LATER,
      ),
    ).toEqual([{ startMs: T0, endMs: at(120), state: "stream_error" }]);
    expect(
      analyticsOffSpans(
        [cov(0, 180, "analysing"), cov(120, 240, "daemon_down"), cov(240, 1440, "analysing")],
        DAY,
        LATER,
      ),
    ).toEqual([{ startMs: at(180), endMs: at(240), state: "daemon_down" }]);
  });

  it("clips rows that start before the view", () => {
    expect(
      analyticsOffSpans([cov(-60, 30, "disabled"), cov(30, 1440, "analysing")], DAY, LATER),
    ).toEqual([{ startMs: T0, endMs: at(30), state: "disabled" }]);
  });
});

describe("offStateAt", () => {
  const spans = analyticsOffSpans(
    [cov(60, 120, "ptz_moving"), cov(120, 1440, "analysing")],
    DAY,
    LATER,
  );
  it("names the state at a time, null where analysed", () => {
    expect(offStateAt(spans, at(30))).toBe("unknown");
    expect(offStateAt(spans, at(90))).toBe("ptz_moving");
    expect(offStateAt(spans, at(120))).toBeNull();
  });
});

describe("spanBars", () => {
  it("merges touching spans, clips and keeps 1 px", () => {
    const spans = [
      { startMs: at(-10), endMs: at(10) },
      { startMs: at(10), endMs: at(20) },
      { startMs: at(100), endMs: at(100) + 1000 },
      { startMs: at(2000), endMs: at(2001) },
    ];
    expect(spanBars(spans, DAY, WIDTH)).toEqual([
      { x: 0, width: 20 },
      { x: 100, width: 1 },
    ]);
  });

  it("works on a zoomed hour", () => {
    const hour = { startMs: at(60), endMs: at(60) + HOUR_MS };
    expect(spanBars([{ startMs: at(90), endMs: at(120) }], hour, 600)).toEqual([
      { x: 300, width: 300 },
    ]);
  });
});

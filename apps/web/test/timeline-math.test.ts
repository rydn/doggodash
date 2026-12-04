import { CLIP_MAX_SPAN_MS, type TimelineSegment, VOD_MAX_SPAN_MS } from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import { healthRuns } from "../src/pages/health/index.js";
import { settingsPatch, validatePasswordChange } from "../src/pages/settings/index.js";
import { formatBytes, formatDuration } from "../src/pages/storage/format.js";
import { dailyStacks, lastUtcDays, volumeShares } from "../src/pages/storage/index.js";
import {
  choosePlaybackMode,
  mediaMapFromFragments,
} from "../src/pages/timeline/playback-source.js";
import {
  buildMediaMap,
  clipRange,
  DAY_MS,
  HOUR_MS,
  localDayBounds,
  localDayKey,
  MINUTE_MS,
  mediaToWall,
  segmentsIn,
  timelineBars,
  timelineTicks,
  timeToX,
  vodWindow,
  wallToMedia,
  xToTime,
  zoomView,
} from "../src/pages/timeline/timeline-math.js";
import { settingsFixture, storageFixture } from "./admin-fixtures.js";

const T0 = Date.UTC(2026, 11, 3, 0, 0, 0);
const DAY = { startMs: T0, endMs: T0 + DAY_MS };

function seg(
  id: number,
  startMin: number,
  endMin: number,
  stream: "main" | "sub" = "main",
): TimelineSegment {
  return {
    id,
    startMs: T0 + startMin * MINUTE_MS,
    endMs: T0 + endMin * MINUTE_MS,
    stream,
    hasGap: false,
  };
}

describe("time <-> pixel", () => {
  it("maps a 24 h day onto the width and back", () => {
    expect(timeToX(T0, DAY, 1440)).toBe(0);
    expect(timeToX(T0 + 12 * HOUR_MS, DAY, 1440)).toBe(720);
    expect(timeToX(T0 + DAY_MS, DAY, 1440)).toBe(1440);
    expect(xToTime(720, DAY, 1440)).toBe(T0 + 12 * HOUR_MS);
    // One pixel is one minute at 1440 px.
    expect(xToTime(61, DAY, 1440)).toBe(T0 + 61 * MINUTE_MS);
  });

  it("clamps times outside the view and survives zero width", () => {
    expect(xToTime(-50, DAY, 1440)).toBe(T0);
    expect(xToTime(5000, DAY, 1440)).toBe(T0 + DAY_MS);
    expect(xToTime(10, DAY, 0)).toBe(T0);
  });

  it("zooms to one hour around a time and stays inside the day", () => {
    expect(zoomView(DAY, T0 + 6 * HOUR_MS, HOUR_MS)).toEqual({
      startMs: T0 + 5.5 * HOUR_MS,
      endMs: T0 + 6.5 * HOUR_MS,
    });
    expect(zoomView(DAY, T0 + 10 * MINUTE_MS, HOUR_MS)).toEqual({
      startMs: T0,
      endMs: T0 + HOUR_MS,
    });
    expect(zoomView(DAY, T0 + DAY_MS, HOUR_MS).endMs).toBe(T0 + DAY_MS);
    expect(zoomView(DAY, T0, 2 * DAY_MS)).toEqual(DAY);
  });
});

describe("timelineBars", () => {
  it("merges touching segments of a kind and keeps degraded runs and gaps separate", () => {
    const segments = [
      seg(1, 0, 1),
      seg(2, 1, 2),
      seg(3, 2, 3),
      seg(4, 3, 4, "sub"),
      seg(5, 10, 11),
    ];
    const gaps = [{ startMs: T0 + 4 * MINUTE_MS, endMs: T0 + 10 * MINUTE_MS }];
    const bars = timelineBars(segments, gaps, DAY, 1440);
    expect(bars).toEqual([
      { x: 0, width: 3, kind: "main" },
      { x: 3, width: 1, kind: "sub" },
      { x: 4, width: 6, kind: "gap" },
      { x: 10, width: 1, kind: "main" },
    ]);
  });

  it("clips to the view and gives short pieces at least one pixel", () => {
    const view = { startMs: T0 + HOUR_MS, endMs: T0 + 2 * HOUR_MS };
    const segments = [
      seg(1, 50, 70),
      { ...seg(2, 90, 90), endMs: T0 + 90 * MINUTE_MS + 500 },
      seg(3, 200, 201),
    ];
    const bars = timelineBars(segments, [], view, 600);
    expect(bars[0]).toEqual({ x: 0, width: 100, kind: "main" });
    expect(bars[1]?.x).toBe(300);
    expect(bars[1]?.width).toBe(1);
    expect(bars).toHaveLength(2);
  });
});

describe("timelineTicks", () => {
  it("uses hourly-ish ticks for a day and 5 minute ticks for an hour", () => {
    const day = localDayBounds("2026-12-03");
    const dayTicks = timelineTicks(day, 1440);
    const gapMin = ((dayTicks[1]?.t ?? 0) - (dayTicks[0]?.t ?? 0)) / MINUTE_MS;
    expect(gapMin).toBe(60);
    expect(dayTicks[0]?.label).toBe("00:00");
    const hour = { startMs: day.startMs + 3 * HOUR_MS, endMs: day.startMs + 4 * HOUR_MS };
    const hourTicks = timelineTicks(hour, 1000);
    expect(hourTicks.map((t) => t.label).slice(0, 3)).toEqual(["03:00", "03:05", "03:10"]);
    expect(hourTicks.every((t) => t.x >= 0 && t.x <= 1000)).toBe(true);
  });
});

describe("local days", () => {
  it("round-trips a day key and spans to the next local midnight", () => {
    const b = localDayBounds("2026-12-03");
    expect(localDayKey(b.startMs)).toBe("2026-12-03");
    expect(localDayKey(b.endMs)).toBe("2026-12-04");
    expect(localDayKey(b.endMs - 1)).toBe("2026-12-03");
  });
});

describe("media map", () => {
  // Three 60 s files with a 5 minute hole after the second one.
  const map = buildMediaMap([
    { startMs: T0 + 7 * MINUTE_MS, durationMs: 60_000 },
    { startMs: T0, durationMs: 60_000 },
    { startMs: T0 + MINUTE_MS, durationMs: 60_000 },
  ]);

  it("lays files end to end in start order", () => {
    expect(map.map((e) => e.mediaStart)).toEqual([0, 60, 120]);
  });

  it("maps wall time to media time and back", () => {
    expect(wallToMedia(map, T0 + 30_000)).toEqual({ mediaS: 30, wallMs: T0 + 30_000 });
    expect(wallToMedia(map, T0 + 7 * MINUTE_MS + 15_000)?.mediaS).toBe(135);
    expect(mediaToWall(map, 135)).toBe(T0 + 7 * MINUTE_MS + 15_000);
    expect(mediaToWall(map, 90)).toBe(T0 + 90_000);
  });

  it("snaps a time in a gap to the next recording and is null after the last", () => {
    expect(wallToMedia(map, T0 + 3 * MINUTE_MS)).toEqual({
      mediaS: 120,
      wallMs: T0 + 7 * MINUTE_MS,
    });
    expect(wallToMedia(map, T0 - 1000)).toEqual({ mediaS: 0, wallMs: T0 });
    expect(wallToMedia(map, T0 + 8 * MINUTE_MS)).toBeNull();
    expect(mediaToWall(map, 500)).toBeNull();
    expect(mediaToWall([], 1)).toBeNull();
  });

  it("reads PROGRAM-DATE-TIME fragments from hls.js", () => {
    expect(
      mediaMapFromFragments([
        { programDateTime: T0, start: 0, duration: 60 },
        { programDateTime: null, start: 60, duration: 1 },
        { programDateTime: T0 + 7 * MINUTE_MS, start: 61, duration: 60 },
      ]),
    ).toEqual([
      { startMs: T0, durationMs: 60_000, mediaStart: 0 },
      { startMs: T0 + 7 * MINUTE_MS, durationMs: 60_000, mediaStart: 61 },
    ]);
  });
});

describe("vodWindow", () => {
  it("starts 30 min before t, spans at most the VOD maximum and stays in bounds", () => {
    const t = T0 + 12 * HOUR_MS;
    expect(vodWindow(t, DAY, VOD_MAX_SPAN_MS)).toEqual({
      startMs: t - 30 * MINUTE_MS,
      endMs: t - 30 * MINUTE_MS + VOD_MAX_SPAN_MS,
    });
    expect(vodWindow(T0 + 5 * MINUTE_MS, DAY, VOD_MAX_SPAN_MS).startMs).toBe(T0);
    const late = vodWindow(T0 + DAY_MS - MINUTE_MS, DAY, VOD_MAX_SPAN_MS);
    expect(late.endMs).toBe(T0 + DAY_MS);
    expect(late.endMs - late.startMs).toBeLessThanOrEqual(VOD_MAX_SPAN_MS);
  });

  it("selects overlapping segments like the server", () => {
    const segs = [seg(1, 0, 1), seg(2, 1, 2), seg(3, 2, 3)];
    expect(
      segmentsIn(segs, { startMs: T0 + 90_000, endMs: T0 + 2 * MINUTE_MS }).map((s) => s.id),
    ).toEqual([2]);
    expect(
      segmentsIn(segs, { startMs: T0 + 60_000, endMs: T0 + 150_000 }).map((s) => s.id),
    ).toEqual([2, 3]);
  });
});

describe("clipRange", () => {
  it("orders marks and enforces the limits", () => {
    expect(clipRange(T0 + 60_000, T0)).toEqual({ ok: true, fromMs: T0, toMs: T0 + 60_000 });
    expect(clipRange(null, T0).ok).toBe(false);
    expect(clipRange(T0, T0 + 500).ok).toBe(false);
    expect(clipRange(T0, T0 + CLIP_MAX_SPAN_MS).ok).toBe(true);
    const tooLong = clipRange(T0, T0 + CLIP_MAX_SPAN_MS + 1);
    expect(tooLong.ok ? "" : tooLong.reason).toMatch(/at most 30 minutes/);
  });
});

describe("choosePlaybackMode", () => {
  it("prefers hls.js, then native HLS, then single files", () => {
    expect(choosePlaybackMode(true, true)).toBe("hls.js");
    expect(choosePlaybackMode(false, true)).toBe("native");
    expect(choosePlaybackMode(false, false)).toBe("file");
  });
});

describe("storage helpers", () => {
  it("stacks daily bytes per camera with empty days filled in", () => {
    const days = lastUtcDays(Date.UTC(2026, 11, 3, 15), 3);
    expect(days).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
    const stacks = dailyStacks(
      [
        { day: "2026-12-01", cameraId: "fake-1", bytes: 100 },
        { day: "2026-12-01", cameraId: "fake-2", bytes: 50 },
        { day: "2026-12-03", cameraId: "fake-2", bytes: 7 },
        { day: "2026-11-01", cameraId: "fake-1", bytes: 999 },
      ],
      ["fake-1", "fake-2"],
      days,
    );
    expect(stacks.map((s) => s.total)).toEqual([150, 0, 7]);
    expect(stacks[2]?.parts).toEqual([
      { cameraId: "fake-1", bytes: 0 },
      { cameraId: "fake-2", bytes: 7 },
    ]);
  });

  it("computes the gauge shares, or null when the volume is missing", () => {
    const s = storageFixture();
    expect(volumeShares(s)).toEqual({ used: 0.75, threshold: 0.95 });
    expect(
      volumeShares(
        storageFixture({
          volume: { path: "/v", mounted: false, totalBytes: null, freeBytes: null },
        }),
      ),
    ).toBeNull();
  });

  it("formats bytes and durations", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1_500_000)).toBe("1.5 MB");
    expect(formatBytes(250e9)).toBe("250 GB");
    expect(formatBytes(null)).toBe("-");
    expect(formatDuration(42_000)).toBe("42 s");
    expect(formatDuration(3 * HOUR_MS + 5 * MINUTE_MS)).toBe("3 h 5 min");
    expect(formatDuration(2 * DAY_MS + HOUR_MS)).toBe("2 d 1 h");
  });
});

describe("healthRuns", () => {
  it("merges minutes into runs and marks missing minutes", () => {
    const m = (i: number) => T0 + i * MINUTE_MS;
    const entries = [
      { minuteMs: m(0), kind: "main" as const, state: "online" as const, kbps: 1, fps: 20 },
      { minuteMs: m(1), kind: "main" as const, state: "online" as const, kbps: 1, fps: 20 },
      { minuteMs: m(2), kind: "main" as const, state: "degraded" as const, kbps: 1, fps: 20 },
      { minuteMs: m(4), kind: "main" as const, state: "offline" as const, kbps: null, fps: null },
      { minuteMs: m(1), kind: "sub" as const, state: "offline" as const, kbps: null, fps: null },
    ];
    expect(healthRuns(entries, "main", m(0) + 30_000, m(5))).toEqual([
      { startMs: m(0), endMs: m(2), state: "online" },
      { startMs: m(2), endMs: m(3), state: "degraded" },
      { startMs: m(3), endMs: m(4), state: "none" },
      { startMs: m(4), endMs: m(5), state: "offline" },
    ]);
    expect(healthRuns(entries, "sub", m(0), m(3)).map((r) => r.state)).toEqual([
      "none",
      "offline",
      "none",
    ]);
  });
});

describe("settings helpers", () => {
  it("patches only changed fields", () => {
    const current = settingsFixture();
    expect(settingsPatch(current, current)).toBeNull();
    expect(
      settingsPatch(current, {
        ...current,
        retentionDays: 7,
        notify: { ...current.notify, diskLow: false },
      }),
    ).toEqual({ retentionDays: 7, notify: { diskLow: false } });
  });

  it("validates a password change", () => {
    expect(validatePasswordChange("", "x".repeat(12), "x".repeat(12))).toMatch(/current/);
    expect(validatePasswordChange("old", "short", "short")).toMatch(/at least 12/);
    expect(validatePasswordChange("old", "x".repeat(12), "y".repeat(12))).toMatch(/do not match/);
    expect(validatePasswordChange("x".repeat(12), "x".repeat(12), "x".repeat(12))).toMatch(/same/);
    expect(validatePasswordChange("old password", "x".repeat(12), "x".repeat(12))).toBeNull();
  });
});

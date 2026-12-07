// Recording days (docs/summaries-design.md 1.2): facts per camera and local day, closed days
// cached, today never cached.
import { recordingActivityDaysSchema } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DAYS_CACHE_TTL_MS, RecordingDaysCache, recordingDays } from "../../src/summaries/days.js";
import { DAY, type Fixture, HOUR, insertTrack, MIN, NOW, openFixture, segment } from "./fixture.js";

// NOW is 2026-12-07 12:00 UTC.
const TODAY = Date.UTC(2026, 11, 7);

describe("recording days", () => {
  let f: Fixture;

  beforeEach(() => {
    f = openFixture();
  });
  afterEach(() => f.cleanup());

  it("sums each camera's local days, oldest first", async () => {
    segment(f, TODAY - DAY + HOUR, { motion: 500, classes: { dog: { seenMs: 2000 } } });
    segment(f, TODAY - DAY + 2 * HOUR, null);
    segment(f, TODAY - DAY + 3 * HOUR, { bark: 300 }, { cameraId: "fake-2" });
    segment(f, TODAY + HOUR, { classes: { person: { seenMs: 1000, movingMs: 1000 } } });
    segment(f, TODAY - 5 * DAY, {}); // outside 3 days
    insertTrack(f.handle.db, { startMs: TODAY - DAY + HOUR, endMs: TODAY - DAY + HOUR + 5000 });

    const out = await recordingDays(f.handle, f.base, NOW, { days: 3 }, "UTC");
    expect(recordingActivityDaysSchema.parse(out)).toEqual(out);
    expect(out.timezone).toBe("UTC");
    expect(out.days.map((d) => [d.day, d.cameraId])).toEqual([
      ["2026-12-06", "fake-1"],
      ["2026-12-06", "fake-2"],
      ["2026-12-07", "fake-1"],
    ]);
    expect(out.days[0]).toMatchObject({
      recordedMs: 2 * MIN,
      analysedMs: MIN,
      motionMs: 500,
      dogMs: 2000,
      unsummarisedMs: MIN,
      tierMs: { quiet: 0, motion: MIN, active: 0, dog: MIN, pinned: 0 },
    });
    expect(out.days[1]).toMatchObject({ barkMs: 300, tierMs: { active: MIN } });
    expect(out.days[2]).toMatchObject({ personMs: 1000, tierMs: { active: MIN } });

    const one = await recordingDays(f.handle, f.base, NOW, { days: 3, cameraId: "fake-2" }, "UTC");
    expect(one.days.map((d) => d.cameraId)).toEqual(["fake-2"]);
  });

  it("uses the stats time zone for the day bounds", async () => {
    // 03:00 UTC on the 7th is still the 6th in New York.
    segment(f, TODAY + 3 * HOUR, {});
    const out = await recordingDays(f.handle, f.base, NOW, { days: 2 }, "America/New_York");
    expect(out.days.map((d) => d.day)).toEqual(["2026-12-06"]);
  });

  it("caches closed days for a while but never today", async () => {
    segment(f, TODAY - DAY + HOUR, {});
    segment(f, TODAY + HOUR, {});
    const cache = new RecordingDaysCache();
    const run = (nowMs: number) =>
      recordingDays(f.handle, f.base, nowMs, { days: 2 }, "UTC", cache);
    const first = await run(NOW);
    expect(cache.size).toBe(1);
    segment(f, TODAY - DAY + 2 * HOUR, {});
    segment(f, TODAY + 2 * HOUR, {});
    const second = await run(NOW + MIN);
    expect(second.days[0]?.recordedMs).toBe(first.days[0]?.recordedMs);
    expect(second.days[1]?.recordedMs).toBe(2 * MIN);
    const later = await run(NOW + DAYS_CACHE_TTL_MS + MIN);
    expect(later.days[0]?.recordedMs).toBe(2 * MIN);
  });
});

// Summaries contracts (docs/summaries-design.md): recording activity, window summary, recording
// days, digest, caption search, caption.updated and the digest settings. Synthetic data only.
import { describe, expect, it } from "vitest";
import {
  apiRoutes,
  CAPTION_SEARCH_DEFAULT_LIMIT,
  CAPTION_SEARCH_MAX_TOKENS,
  captionHitSchema,
  captionSearchQuerySchema,
  captionSearchSchema,
  captionSearchTokens,
  DIGEST_MAX_LINES,
  decodeCaptionCursor,
  defaultRecordingStep,
  defaultStatsSettings,
  digestQuerySchema,
  digestSchema,
  encodeCaptionCursor,
  mergeStatsSettings,
  notificationKindSchema,
  notifyTogglesSchema,
  parseServerEvent,
  RECORDING_ACTIVITY_MAX_SPAN_MS,
  RECORDING_DAYS_DEFAULT,
  recordingActivityDaysQuerySchema,
  recordingActivityDaysSchema,
  recordingActivityQuerySchema,
  recordingActivitySchema,
  settingsPatchSchema,
  statsSettingsPatchSchema,
  statsSettingsSchema,
  WINDOW_SUMMARY_MAX_SPAN_MS,
  windowSummaryQuerySchema,
  windowSummarySchema,
} from "../src/api/index.js";

const NOW = 1_796_000_000_000;
const HOUR = 3_600_000;

const tierMs = { quiet: 0, motion: 1_000, active: 2_000, dog: 3_000, pinned: 0 };
const recording = {
  recordedMs: 3_600_000,
  analysedMs: 3_000_000,
  motionMs: 600_000,
  activeMs: 180_000,
  quietMs: 2_000_000,
  unsummarisedMs: 60_000,
  tierMs,
};

const hit = {
  id: 7,
  text: "The dog digs near the fence.",
  model: "fake-vlm",
  createdMs: NOW,
  provider: "local" as const,
  subjectKind: "track" as const,
  subjectId: 3,
  cameraId: "fake-1",
  startMs: NOW - 60_000,
  endMs: NOW,
  promptVersion: 3,
  topBehaviour: "digging" as const,
};

const flag = {
  window: 28 as const,
  state: "normal" as const,
  median: 1,
  mad: 0,
  z: 0,
  ratio: 1,
  validDays: 20,
};
const flags = { w7: { ...flag, window: 7 as const }, w28: flag, headline: flag };
const quality = {
  uptime: 1,
  analysed: 0.9,
  listening: 0.9,
  identified: 1,
  tracks: 4,
  unknown: 0,
  hidden: 1,
  corrections: 0,
  grade: "partial" as const,
  partial: false,
};
const dogDay = {
  visibleMs: 1,
  activeMs: 1,
  runningMs: 0,
  restingMs: 1,
  restActiveRatio: 1,
  longestRestMs: 1,
  longestRestStartMs: NOW,
  firstActiveMs: NOW,
  lastActiveMs: NOW,
  distanceBl: 2,
  barkMs: 0,
  barkEpisodes: 0,
  longestBout: null,
  kinds: { bark: 0, howl: 0, whine: 0, growl: 0 },
};

describe("recording activity", () => {
  it("parses the query and picks the step by span", () => {
    const q = recordingActivityQuerySchema.parse({ from: String(NOW), to: String(NOW + HOUR) });
    expect(q).toEqual({ from: NOW, to: NOW + HOUR });
    expect(defaultRecordingStep(NOW, NOW + 2 * HOUR)).toBe("segment");
    expect(defaultRecordingStep(NOW, NOW + 2 * HOUR + 1)).toBe("5m");
    expect(defaultRecordingStep(NOW, NOW + 24 * HOUR)).toBe("5m");
    expect(defaultRecordingStep(NOW, NOW + 24 * HOUR + 1)).toBe("15m");
    expect(recordingActivityQuerySchema.parse({ from: NOW, to: NOW + HOUR, step: "1h" }).step).toBe(
      "1h",
    );
  });

  it("rejects a bad range, a too long span and an unknown step", () => {
    const bad = [
      { from: NOW, to: NOW },
      { from: NOW, to: NOW + RECORDING_ACTIVITY_MAX_SPAN_MS + 1 },
      { from: NOW, to: NOW + HOUR, step: "2m" },
    ];
    for (const q of bad) expect(recordingActivityQuerySchema.safeParse(q).success).toBe(false);
    expect(
      recordingActivityQuerySchema.safeParse({
        from: NOW,
        to: NOW + RECORDING_ACTIVITY_MAX_SPAN_MS,
      }).success,
    ).toBe(true);
  });

  it("parses a response, with a pinned bucket that has no end", () => {
    const bucket = {
      startMs: NOW,
      endMs: NOW + 60_000,
      segmentId: 1,
      summarised: true,
      tier: "dog",
      recordedMs: 60_000,
      analysedMs: 60_000,
      motionMs: 5_000,
      dogMs: 30_000,
      personMs: 0,
      otherMs: 0,
      movingMs: 10_000,
      barkMs: 0,
      keptUntilMs: NOW + 30 * 24 * HOUR,
      keptBy: "dog",
    };
    const body = {
      cameraId: "fake-1",
      step: "segment",
      profile: { continuousDays: 3, mode: "active_objects", modeDays: 14 },
      guardTier: null,
      buckets: [bucket, { ...bucket, tier: "pinned", keptUntilMs: null, keptBy: "pinned" }],
    };
    expect(recordingActivitySchema.parse(body)).toEqual(body);
    expect(
      recordingActivitySchema.safeParse({ ...body, buckets: [{ ...bucket, keptBy: "forever" }] })
        .success,
    ).toBe(false);
  });
});

describe("window summary", () => {
  it("parses the query with an optional camera and a 26 h limit", () => {
    expect(windowSummaryQuerySchema.parse({ from: NOW, to: NOW + HOUR })).toEqual({
      from: NOW,
      to: NOW + HOUR,
    });
    expect(
      windowSummaryQuerySchema.safeParse({ from: NOW, to: NOW + WINDOW_SUMMARY_MAX_SPAN_MS })
        .success,
    ).toBe(true);
    expect(
      windowSummaryQuerySchema.safeParse({ from: NOW, to: NOW + WINDOW_SUMMARY_MAX_SPAN_MS + 1 })
        .success,
    ).toBe(false);
    expect(
      windowSummaryQuerySchema.safeParse({ from: NOW, to: NOW + HOUR, cameraId: "Bad Id" }).success,
    ).toBe(false);
  });

  it("parses a summary with a hidden dog key and caps captions and bouts", () => {
    const body = {
      fromMs: NOW,
      toMs: NOW + HOUR,
      cameraId: "fake-1",
      recording,
      dogs: [
        { dogKey: 1, visibleMs: 60_000, firstMs: NOW, lastMs: NOW + 60_000 },
        { dogKey: -2, visibleMs: 5_000, firstMs: NOW, lastMs: NOW + 5_000 },
      ],
      people: { visibleMs: 0, tracks: 0 },
      otherAnimals: { visibleMs: 0 },
      barks: {
        episodes: 2,
        totalMs: 9_000,
        longest: [
          { episodeId: 4, cameraId: "fake-1", startMs: NOW, durationMs: 6_000, kind: "bark" },
        ],
      },
      behaviours: [
        { dogId: null, kind: "digging", count: 1, totalMs: 4_000, firstStartMs: NOW },
        { dogId: 1, kind: "eating", count: 2, totalMs: 9_000, firstStartMs: NOW },
      ],
      captions: [hit],
      captionCount: 1,
    };
    expect(windowSummarySchema.parse(body)).toEqual(body);
    expect(
      windowSummarySchema.safeParse({ ...body, captions: Array.from({ length: 6 }, () => hit) })
        .success,
    ).toBe(false);
    const bout = body.barks.longest[0];
    expect(
      windowSummarySchema.safeParse({
        ...body,
        barks: { ...body.barks, longest: [bout, bout, bout, bout] },
      }).success,
    ).toBe(false);
  });
});

describe("recording days", () => {
  it("defaults to 7 days and bounds the count", () => {
    expect(recordingActivityDaysQuerySchema.parse({})).toEqual({ days: RECORDING_DAYS_DEFAULT });
    expect(recordingActivityDaysQuerySchema.parse({ days: "30", cameraId: "fake-2" })).toEqual({
      days: 30,
      cameraId: "fake-2",
    });
    for (const days of ["0", "32", "x"]) {
      expect(recordingActivityDaysQuerySchema.safeParse({ days }).success).toBe(false);
    }
  });

  it("parses a response", () => {
    const body = {
      timezone: "Europe/London",
      days: [
        {
          day: "2026-12-06",
          cameraId: "fake-1",
          recordedMs: 86_400_000,
          analysedMs: 80_000_000,
          motionMs: 1_000_000,
          dogMs: 500_000,
          personMs: 10_000,
          barkMs: 2_000,
          unsummarisedMs: 0,
          tierMs,
        },
      ],
    };
    expect(recordingActivityDaysSchema.parse(body)).toEqual(body);
  });
});

describe("digest", () => {
  it("takes an optional real day", () => {
    expect(digestQuerySchema.parse({})).toEqual({});
    expect(digestQuerySchema.parse({ day: "2026-12-06" })).toEqual({ day: "2026-12-06" });
    expect(digestQuerySchema.safeParse({ day: "2026-02-30" }).success).toBe(false);
  });

  it("parses a digest and caps the lines", () => {
    const body = {
      day: "2026-12-06",
      timezone: "Europe/London",
      partial: false,
      builtMs: NOW,
      headline: "Yesterday: 2 dogs seen, 3 h 10 min active, 4 bark episodes.",
      lines: ["Dog A: active 1 h 50 min.", "Some sightings are hidden during a blind review."],
      household: {
        barkEpisodes: 4,
        barkMs: 120_000,
        longestBout: { episodeId: 4, cameraId: "fake-1", startMs: NOW, durationMs: 60_000 },
        togetherMs: 0,
        personMs: 0,
        otherAnimalMs: 0,
      },
      dogs: [
        {
          dogKey: 1,
          line: "Dog A: active 1 h 50 min.",
          day: dogDay,
          flags: { activeMs: flags, restingMs: flags, visibleMs: flags, barkMs: flags },
          behaviours: [{ kind: "eating", count: 2, totalMs: 60_000 }],
        },
      ],
      cameras: [{ cameraId: "fake-1", line: "fake-1: 14 h recorded.", recording, quality }],
      captions: [hit],
      quality,
      prose: null,
    };
    expect(digestSchema.parse(body)).toEqual(body);
    expect(
      digestSchema.safeParse({
        ...body,
        lines: Array.from({ length: DIGEST_MAX_LINES + 1 }, () => "x"),
      }).success,
    ).toBe(false);
  });
});

describe("caption search", () => {
  it("applies defaults and checks the cursor and range", () => {
    expect(captionSearchQuerySchema.parse({ q: "  digging  " })).toEqual({
      q: "digging",
      limit: CAPTION_SEARCH_DEFAULT_LIMIT,
    });
    const q = captionSearchQuerySchema.parse({
      cameraId: "fake-1",
      from: String(NOW),
      to: String(NOW + HOUR),
      kind: "bark",
      behaviour: "digging",
      cursor: `${NOW}~12`,
      limit: "100",
    });
    expect(q).toMatchObject({ from: NOW, to: NOW + HOUR, kind: "bark", limit: 100 });
    const bad = [
      { cursor: `${NOW}-12` },
      { limit: "101" },
      { from: NOW, to: NOW },
      { behaviour: "barking" },
      { q: "x".repeat(101) },
    ];
    for (const b of bad) expect(captionSearchQuerySchema.safeParse(b).success).toBe(false);
  });

  it("round-trips the cursor", () => {
    const cursor = encodeCaptionCursor({ startMs: NOW, id: 12 });
    expect(decodeCaptionCursor(cursor)).toEqual({ startMs: NOW, id: 12 });
    expect(decodeCaptionCursor(`${NOW}~0`)).toBeNull();
    expect(decodeCaptionCursor("nope")).toBeNull();
  });

  it("keeps only letter and digit tokens, so FTS syntax in the input is inert", () => {
    expect(captionSearchTokens('Dog "digs" NEAR(fence) OR x* -cat')).toEqual([
      "dog",
      "digs",
      "near",
      "fence",
      "or",
      "cat",
    ]);
    expect(captionSearchTokens("Café ＤＯＧ dog")).toEqual(["café", "dog"]);
    expect(captionSearchTokens("a * ( ) \" '")).toEqual([]);
    const many = Array.from({ length: 12 }, (_, i) => `w${i}`).join(" ");
    expect(captionSearchTokens(many)).toHaveLength(CAPTION_SEARCH_MAX_TOKENS);
  });

  it("parses hits and pages", () => {
    expect(captionHitSchema.parse({ ...hit, topBehaviour: null }).topBehaviour).toBeNull();
    const body = { items: [hit], nextCursor: `${hit.startMs}~${hit.id}` };
    expect(captionSearchSchema.parse(body)).toEqual(body);
  });
});

describe("caption.updated", () => {
  it("is a server event without caption text", () => {
    const event = {
      type: "caption.updated",
      subjectKind: "bark",
      subjectId: 3,
      cameraId: "fake-1",
    };
    expect(parseServerEvent(JSON.stringify(event))).toEqual(event);
    expect(parseServerEvent(JSON.stringify({ ...event, subjectKind: "zone" }))).toBeNull();
  });
});

describe("digest settings", () => {
  it("defaults the digest off at 20:00, also for settings stored before it", () => {
    expect(defaultStatsSettings().digestHour).toBe(20);
    const { digestHour: _, ...stored } = defaultStatsSettings();
    expect(statsSettingsSchema.parse(stored).digestHour).toBe(20);
    const toggles = {
      cameraOffline: true,
      diskLow: true,
      recorderDegraded: true,
      anomalies: true,
      longBark: true,
      unknownAnimal: true,
    };
    expect(notifyTogglesSchema.parse(toggles).dailyDigest).toBe(false);
    expect(notificationKindSchema.parse("daily_digest")).toBe("daily_digest");
  });

  it("patches and merges the digest hour and toggle", () => {
    const patch = statsSettingsPatchSchema.parse({ digestHour: 7 });
    expect(mergeStatsSettings(defaultStatsSettings(), patch).digestHour).toBe(7);
    expect(
      mergeStatsSettings(defaultStatsSettings(), { night: { startHour: 20 } }).digestHour,
    ).toBe(20);
    for (const digestHour of [-1, 24, 1.5]) {
      expect(statsSettingsPatchSchema.safeParse({ digestHour }).success).toBe(false);
    }
    expect(settingsPatchSchema.parse({ notify: { dailyDigest: true } })).toEqual({
      notify: { dailyDigest: true },
    });
  });
});

describe("routes", () => {
  it("registers the summary and caption search routes", () => {
    expect(apiRoutes.summaries.recording.path).toBe("/api/summaries/cameras/:cameraId/recording");
    expect(apiRoutes.summaries.window.path).toBe("/api/summaries/window");
    expect(apiRoutes.summaries.days.path).toBe("/api/summaries/recording-days");
    expect(apiRoutes.summaries.digest.path).toBe("/api/summaries/digest");
    expect(apiRoutes.captions.search.path).toBe("/api/captions/search");
  });
});

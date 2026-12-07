// Digest wording (docs/summaries-design.md 3.3): deterministic text for "Dog A"/"Dog B", the
// hidden key never named, flag words, behaviour counts, caption and quality lines.
import type { CaptionHit, MetricFlags, Quality, WindowRecording } from "@doggodash/shared";
import { describe, expect, it } from "vitest";
import {
  type DigestFacts,
  type DigestNames,
  type DigestTextDog,
  digestText,
  HIDDEN_LINE,
  times,
} from "../../src/digest/text.js";
import { dogDayOf } from "../../src/stats/queries.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = "UTC";
const T0 = Date.UTC(2026, 11, 6, 0, 0, 0);

const flag = (state: "insufficient" | "normal" | "high" | "low") => ({
  window: 28 as const,
  state,
  median: 0,
  mad: 0,
  z: null,
  ratio: null,
  validDays: 0,
});
const flags = (state: "insufficient" | "normal" | "high" | "low" = "normal"): MetricFlags => ({
  w7: flag(state),
  w28: flag(state),
  headline: flag(state),
});

const quality = (grade: Quality["grade"], analysed: number | null = 1): Quality => ({
  uptime: analysed,
  analysed,
  listening: analysed,
  identified: null,
  tracks: 0,
  unknown: 0,
  hidden: 0,
  corrections: 0,
  grade,
  partial: false,
});

const recording = (recordedMs: number, motionMs = 0): WindowRecording => ({
  recordedMs,
  analysedMs: recordedMs,
  motionMs,
  activeMs: 0,
  quietMs: 0,
  unsummarisedMs: 0,
  tierMs: { quiet: 0, motion: 0, active: 0, dog: 0, pinned: 0 },
});

function dog(
  dogKey: number,
  values: Partial<ReturnType<typeof dogDayOf>> = {},
  extra: Partial<DigestTextDog> = {},
): DigestTextDog {
  return {
    dogKey,
    day: { ...dogDayOf(undefined), ...values },
    flags: { activeMs: flags(), restingMs: flags() },
    behaviours: [],
    ...extra,
  };
}

const names: DigestNames = {
  dogs: new Map([
    [1, "Dog A"],
    [2, "Dog B"],
  ]),
  cameras: new Map([
    ["fake-1", "Garden"],
    ["fake-2", "Hall"],
  ]),
};

function facts(over: Partial<DigestFacts> = {}): DigestFacts {
  return {
    day: "2026-12-06",
    partial: false,
    yesterday: true,
    household: {
      barkEpisodes: 0,
      longestBout: null,
      togetherMs: 0,
      personMs: 0,
      otherAnimalMs: 0,
    },
    dogs: [],
    cameras: [],
    captions: [],
    quality: quality("good"),
    ...over,
  };
}

const hit = (over: Partial<CaptionHit>): CaptionHit => ({
  id: 1,
  text: "A dog digs near the fence.",
  model: "test-vlm",
  createdMs: T0,
  provider: "local",
  subjectKind: "track",
  subjectId: 1,
  cameraId: "fake-1",
  startMs: T0 + 14 * HOUR + 5 * MIN,
  endMs: T0 + 14 * HOUR + 6 * MIN,
  promptVersion: 1,
  topBehaviour: null,
  ...over,
});

describe("digest text", () => {
  it("counts once, twice, n times", () => {
    expect([times(1), times(2), times(3)]).toEqual(["once", "twice", "3 times"]);
  });

  it("writes the headline, dog, camera and caption lines", () => {
    const out = digestText(
      facts({
        household: {
          barkEpisodes: 4,
          longestBout: {
            episodeId: 9,
            cameraId: "fake-1",
            startMs: T0 + 14 * HOUR + 5 * MIN,
            durationMs: 2 * MIN,
          },
          togetherMs: 40 * MIN,
          personMs: 0,
          otherAnimalMs: 0,
        },
        dogs: [
          dog(
            1,
            { visibleMs: 8 * HOUR, activeMs: 110 * MIN, restingMs: 6 * HOUR, barkEpisodes: 3 },
            {
              flags: { activeMs: flags("high"), restingMs: flags("normal") },
              behaviours: [
                { kind: "eating", count: 2, totalMs: 4 * MIN },
                { kind: "digging", count: 1, totalMs: MIN },
              ],
            },
          ),
          dog(2, { visibleMs: 2 * HOUR, activeMs: 80 * MIN }),
        ],
        cameras: [
          { cameraId: "fake-1", recording: recording(14 * HOUR, 130 * MIN), dogMs: 35 * MIN },
          { cameraId: "fake-2", recording: recording(0), dogMs: 0 },
        ],
        captions: [hit({})],
      }),
      names,
      TZ,
    );
    expect(out.headline).toBe(
      "Yesterday: 2 dogs seen, 3 h 10 min active, 4 bark episodes (longest 2 min at 14:05).",
    );
    expect(out.dogLines).toEqual([
      "Dog A: active 1 h 50 min (more than usual), rested 6 h, ate twice, dug once, barked 3 times.",
      "Dog B: active 1 h 20 min.",
    ]);
    expect(out.cameraLines).toEqual([
      "Garden: 14 h recorded, 2 h 10 min with movement, 35 min with a dog.",
      "Hall: nothing recorded.",
    ]);
    expect(out.lines).toEqual([
      "Dogs were together for 40 min.",
      "14:05 Garden: a dog digs near the fence (VLM, can be wrong).",
    ]);
  });

  it("never names the hidden key and says so in the lines", () => {
    const out = digestText(
      facts({
        partial: true,
        yesterday: false,
        dogs: [dog(-1, { visibleMs: 5 * MIN }), dog(-2, { visibleMs: HOUR, activeMs: HOUR })],
      }),
      names,
      TZ,
    );
    expect(out.headline).toBe("So far today: unidentified dogs seen, 1 h active, no barking.");
    expect(out.dogLines).toEqual(["An unidentified dog: seen for 5 min.", HIDDEN_LINE]);
    expect(out.lines).toEqual([HIDDEN_LINE]);
    expect(JSON.stringify(out)).not.toMatch(/Dog A|Dog B/);
  });

  it("states partial coverage and caps the lines", () => {
    const out = digestText(
      facts({
        yesterday: false,
        quality: quality("partial", 0.62),
        household: {
          barkEpisodes: 1,
          longestBout: null,
          togetherMs: MIN,
          personMs: 2 * MIN,
          otherAnimalMs: 3 * MIN,
        },
        dogs: [dog(1), dog(-2)],
        captions: [1, 2, 3, 4, 5].map((id) => hit({ id, startMs: T0 + id * HOUR })),
      }),
      names,
      TZ,
    );
    expect(out.headline).toBe("On 2026-12-06: no dogs seen, 1 bark episode.");
    expect(out.dogLines[0]).toBe("Dog A: not seen.");
    expect(out.lines).toHaveLength(8);
    expect(out.lines.slice(0, 5)).toEqual([
      "Coverage was partial (analysed 62 % of the day): numbers may be low.",
      HIDDEN_LINE,
      "Dogs were together for 1 min.",
      "People were seen for 2 min.",
      "Other animals were seen for 3 min.",
    ]);
    expect(out.lines[5]).toBe("01:00 Garden: a dog digs near the fence (VLM, can be wrong).");
  });
});

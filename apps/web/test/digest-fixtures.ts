// Daily digest fixtures, parsed with the shared schema so they cannot drift from the contract.
// Synthetic data only: dogs "Dog A" / "Dog B" (identity-fixtures), cameras "garden" / "hall".
import {
  type CaptionHit,
  captionHitSchema,
  type Digest,
  type DigestDog,
  digestSchema,
} from "@doggodash/shared/api";
import { dogDayFixture, NORMAL_FLAGS, qualityFixture } from "./stats-fixtures.js";

export const DIGEST_TZ = "UTC";
export const DIGEST_TODAY = "2026-12-07";
export const DIGEST_YESTERDAY = "2026-12-06";
const MIN = 60_000;
const HOUR = 60 * MIN;
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`);

const recording = {
  recordedMs: 14 * HOUR,
  analysedMs: 13 * HOUR,
  motionMs: 2 * HOUR,
  activeMs: HOUR,
  quietMs: 12 * HOUR,
  unsummarisedMs: 0,
  tierMs: { pinned: 0, dog: HOUR, active: 0, motion: HOUR, quiet: 12 * HOUR },
};

export function digestCaptionFixture(overrides: Partial<CaptionHit> = {}): CaptionHit {
  const startMs = dayStart(DIGEST_TODAY) + 14 * HOUR + 5 * MIN;
  return captionHitSchema.parse({
    id: 91,
    text: "A dog digs near the fence.",
    model: "qwen3-vl-2b-instruct-q4_k_m",
    createdMs: startMs + MIN,
    provider: "local",
    subjectKind: "track",
    subjectId: 501,
    cameraId: "garden",
    startMs,
    endMs: startMs + MIN,
    promptVersion: 3,
    topBehaviour: "digging",
    ...overrides,
  });
}

export function digestDogFixture(overrides: Partial<DigestDog> = {}): DigestDog {
  return {
    dogKey: 1,
    line: "Dog A: active 40 min, rested 1 h 20 min, dug once, barked 4 times.",
    day: dogDayFixture(),
    flags: {
      activeMs: NORMAL_FLAGS,
      restingMs: NORMAL_FLAGS,
      visibleMs: NORMAL_FLAGS,
      barkMs: NORMAL_FLAGS,
    },
    behaviours: [{ kind: "digging", count: 1, totalMs: 3 * MIN }],
    ...overrides,
  };
}

export function digestFixture(overrides: Partial<Digest> = {}): Digest {
  const day = overrides.day ?? DIGEST_TODAY;
  return digestSchema.parse({
    day,
    timezone: DIGEST_TZ,
    partial: day === DIGEST_TODAY,
    builtMs: dayStart(day) + 14 * HOUR,
    headline:
      "So far today: 2 dogs seen, 1 h 10 min active, 4 bark episodes (longest 3 min at 14:05).",
    lines: [
      "Dog A: active 40 min, rested 1 h 20 min, dug once, barked 4 times.",
      "Dog B: active 30 min, rested 2 h.",
      "Garden: 14 h recorded, 2 h with movement, 1 h with a dog.",
      "14:05 Garden: a dog digs near the fence (VLM, can be wrong).",
    ],
    household: {
      barkEpisodes: 4,
      barkMs: 6 * MIN,
      longestBout: {
        episodeId: 77,
        cameraId: "garden",
        startMs: dayStart(day) + 14 * HOUR + 5 * MIN,
        durationMs: 3 * MIN,
      },
      togetherMs: 20 * MIN,
      personMs: 30 * MIN,
      otherAnimalMs: 2 * MIN,
    },
    dogs: [
      digestDogFixture(),
      digestDogFixture({
        dogKey: 2,
        line: "Dog B: active 30 min, rested 2 h.",
        behaviours: [],
      }),
    ],
    cameras: [
      {
        cameraId: "garden",
        line: "Garden: 14 h recorded, 2 h with movement, 1 h with a dog.",
        recording,
        quality: qualityFixture(),
      },
    ],
    captions: [digestCaptionFixture()],
    quality: qualityFixture(),
    prose: null,
    ...overrides,
  });
}

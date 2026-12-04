// Identity fixtures for the review page and the event drawer, parsed with the shared schemas so
// they cannot drift from the contracts (the server routes are built separately).
import {
  type Dog,
  dogSchema,
  type IdentityEvaluation,
  type IdentitySpan,
  identityEvaluationSchema,
  identitySpanSchema,
  type ReviewList,
  reviewListSchema,
  type TrackIdentity,
  trackIdentitySchema,
} from "@doggodash/shared/api";
import { EVENT_T0 } from "./events-fixtures.js";

export function dogFixture(overrides: Partial<Dog> = {}): Dog {
  return dogSchema.parse({
    id: 1,
    name: "Dog A",
    color: "#e8590c",
    sortOrder: 0,
    archived: false,
    createdMs: EVENT_T0 - 1_000_000,
    ...overrides,
  });
}

export const DOGS = [
  dogFixture({ id: 1, name: "Dog A", color: "#e8590c", sortOrder: 0 }),
  dogFixture({ id: 2, name: "Dog B", color: "#1c7ed6", sortOrder: 1 }),
];

export function spanFixture(overrides: Partial<IdentitySpan> = {}): IdentitySpan {
  return identitySpanSchema.parse({
    id: 5,
    cameraId: null,
    startMs: EVENT_T0 - 7 * 86_400_000,
    endMs: EVENT_T0,
    complete: false,
    heldOut: true,
    note: null,
    createdMs: EVENT_T0,
    updatedMs: EVENT_T0,
    counts: { tracks: 2, labelled: 1, cropLabels: 0 },
    ...overrides,
  });
}

export function reviewFixture(overrides: Partial<ReviewList> = {}): ReviewList {
  return reviewListSchema.parse({
    heldOut: true,
    items: [
      {
        trackId: 11,
        cameraId: "fake-1",
        startMs: EVENT_T0,
        endMs: EVENT_T0 + 30_000,
        crops: [101, 102],
        thumbnailUrl: null,
        truth: null,
      },
      {
        trackId: 12,
        cameraId: "fake-1",
        startMs: EVENT_T0 + 60_000,
        endMs: EVENT_T0 + 90_000,
        crops: [],
        thumbnailUrl: "/api/analytics/tracks/12/thumbnail",
        truth: { kind: "dog", dogId: 2 },
      },
    ],
    nextCursor: null,
    counts: { tracks: 2, labelled: 1 },
    ...overrides,
  });
}

export function evaluationFixture(overrides: Partial<IdentityEvaluation> = {}): IdentityEvaluation {
  return identityEvaluationSchema.parse({
    spanIds: [5],
    n: 20,
    excluded: { mixed: 1, notADog: 0, unlabelled: 2 },
    accuracy: 0.85,
    coverage: 0.9,
    accuracyIdentified: 0.94,
    perClass: [
      { class: 1, support: 10, precision: 0.9, recall: 0.8 },
      { class: 2, support: 10, precision: 0.8, recall: 0.9 },
    ],
    confusion: {
      labels: [1, 2, "unknown"],
      matrix: [
        [8, 1, 1],
        [0, 9, 1],
      ],
    },
    byLighting: [
      { lighting: "day", n: 14, accuracy: 0.9 },
      { lighting: "ir", n: 6, accuracy: 0.7 },
    ],
    byEmbeddings: [{ bucket: "5+", n: 20, accuracy: 0.85 }],
    galleryRev: 4,
    thresholds: { minScore: 0.5, minMargin: 0.05, minVotes: 2, minShare: 0.6 },
    target: 0.9,
    pass: false,
    ...overrides,
  });
}

export function trackIdentityFixture(overrides: Partial<TrackIdentity> = {}): TrackIdentity {
  return trackIdentitySchema.parse({
    trackId: 3,
    auto: {
      status: "dog",
      dogId: 1,
      confidence: 0.83,
      votes: { dogs: { "1": 5 }, notOurs: 0, unknown: 1, total: 6 },
      galleryRev: 4,
      reason: null,
      computedMs: EVENT_T0,
    },
    correction: null,
    effective: { status: "dog", dogId: 1 },
    embeddings: [
      {
        embeddingId: 201,
        tsMs: EVENT_T0 + 1000,
        lighting: "day",
        source: "sub",
        prediction: { vote: "dog", dogId: 1, s1: 0.8, s2: 0.2 },
        posture: null,
        label: null,
        hasImage: true,
      },
    ],
    heldOut: false,
    ...overrides,
  });
}

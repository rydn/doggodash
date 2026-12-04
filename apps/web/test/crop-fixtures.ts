// Fixtures of the dogs page and the crop labelling page (T12), parsed with the shared schemas so
// they cannot drift from the contracts. Dog names are synthetic ("Dog A", "Dog B").
import {
  type Crop,
  type CropList,
  cropListSchema,
  cropSchema,
  type Dog,
  dogSchema,
  type Gallery,
  gallerySchema,
  type IdentityTuning,
  identityTuningSchema,
} from "@doggodash/shared/api";

export const CROP_T0 = Date.UTC(2026, 11, 3, 12, 0, 0);

export function dogFixture(overrides: Partial<Dog> = {}): Dog {
  return dogSchema.parse({
    id: 1,
    name: "Dog A",
    color: "#e4572e",
    sortOrder: 0,
    archived: false,
    createdMs: CROP_T0 - 1_000_000,
    ...overrides,
  });
}

export const DOG_A = dogFixture({ id: 1, name: "Dog A", color: "#e4572e", sortOrder: 0 });
export const DOG_B = dogFixture({ id: 2, name: "Dog B", color: "#2e86ab", sortOrder: 1 });

export function cropFixture(overrides: Partial<Crop> = {}): Crop {
  return cropSchema.parse({
    embeddingId: 101,
    trackId: 11,
    cameraId: "fake-1",
    tsMs: CROP_T0,
    lighting: "day",
    pxH: 180,
    source: "sub",
    box: { x: 0.1, y: 0.2, w: 0.2, h: 0.3 },
    prediction: { vote: "dog", dogId: 1, s1: 0.81, s2: 0.42 },
    label: null,
    heldOut: false,
    hasImage: true,
    ...overrides,
  });
}

export function cropListFixture(items: Crop[], nextCursor: string | null = null): CropList {
  return cropListSchema.parse({ items, nextCursor });
}

export function galleryFixture(overrides: Partial<Gallery> = {}): Gallery {
  return gallerySchema.parse({
    rev: 4,
    model: "dinov2-s-test",
    perDog: [
      { dogId: 1, day: 5, ir: 0, cohesion: 0.72 },
      { dogId: 2, day: 1, ir: 2, cohesion: 0.65 },
      { dogId: "not_ours", day: 3, ir: 1, cohesion: null },
    ],
    decisive: { day: false, ir: false },
    warnings: ["no_ir_gallery"],
    ...overrides,
  });
}

export function tuningFixture(overrides: Partial<IdentityTuning> = {}): IdentityTuning {
  const rows = [
    { minScore: 0.4, minMargin: 0.05, accuracy: 0.8, coverage: 0.95, n: 20 },
    { minScore: 0.5, minMargin: 0.1, accuracy: 0.92, coverage: 0.85, n: 20 },
  ];
  return identityTuningSchema.parse({ rows, best: rows[1], n: 20, ...overrides });
}

// Identity and activity contracts (phase 4): the rules beyond the round-trip fixtures.
import { describe, expect, it } from "vitest";
import {
  activityLanesQuerySchema,
  activitySegmentsQuerySchema,
  analyticsSettingsPatchSchema,
  analyticsSettingsSchema,
  apiPath,
  CROP_PATH_PATTERN,
  cropLabelBatchSchema,
  cropLabelRequestSchema,
  cropsQuerySchema,
  defaultAnalyticsSettings,
  defaultEmbedSettings,
  defaultIdentitySettings,
  detectionOverridesSchema,
  dogCreateSchema,
  dogPatchSchema,
  identityEvaluationQuerySchema,
  identityExportRequestSchema,
  identityRoutes,
  identitySettingsSchema,
  identitySpanCreateSchema,
  identitySpanDeleteQuerySchema,
  identitySpanPatchSchema,
  identityTuningQuerySchema,
  interactionsQuerySchema,
  mergeAnalyticsSettings,
  mergeIdentitySettings,
  parseServerEvent,
  reviewItemSchema,
  trackCorrectionRequestSchema,
  zoneVisitsQuerySchema,
} from "../src/api/index.js";
import { embedSettings, identitySettings, T0 } from "./api-identity-fixtures.js";

const DAY = 86_400_000;
const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe("identity settings", () => {
  it("defaults are the design's values and fresh objects", () => {
    expect(defaultIdentitySettings()).toEqual(identitySettings);
    expect(defaultEmbedSettings()).toEqual(embedSettings);
    const a = defaultIdentitySettings();
    a.embed.maxPerTrack = 1;
    expect(defaultIdentitySettings().embed.maxPerTrack).toBe(24);
    expect(defaultAnalyticsSettings().identity).toEqual(identitySettings);
  });

  it("requires runSpeed above walkSpeed and bounds values", () => {
    expect(ok(identitySettingsSchema, { ...identitySettings, runSpeed: 0.3 })).toBe(false);
    expect(ok(identitySettingsSchema, { ...identitySettings, minShare: 0.4 })).toBe(false);
    expect(ok(identitySettingsSchema, { ...identitySettings, minVotes: 0 })).toBe(false);
    expect(
      ok(identitySettingsSchema, { ...identitySettings, embed: { ...embedSettings, extra: 1 } }),
    ).toBe(false);
    expect(
      ok(identitySettingsSchema, {
        ...identitySettings,
        embed: { ...embedSettings, minCropPx: 8 },
      }),
    ).toBe(false);
  });

  it("merges a patch key by key, embed included", () => {
    const current = defaultIdentitySettings();
    const next = mergeIdentitySettings(current, { minScore: 0.6, embed: { maxPerSecond: 1 } });
    expect(next).toEqual({
      ...identitySettings,
      minScore: 0.6,
      embed: { ...embedSettings, maxPerSecond: 1 },
    });
    expect(current).toEqual(identitySettings);
  });

  it("merges through mergeAnalyticsSettings and validates there", () => {
    const current = defaultAnalyticsSettings();
    const patch = analyticsSettingsPatchSchema.parse({ identity: { walkSpeed: 0.5 } });
    const merged = mergeAnalyticsSettings(current, patch);
    expect(merged.identity.walkSpeed).toBe(0.5);
    expect(merged.identity.embed).toEqual(embedSettings);
    expect(merged.audio).toEqual(current.audio);
    const bad = mergeAnalyticsSettings(current, { identity: { walkSpeed: 5 } });
    expect(analyticsSettingsSchema.safeParse(bad).success).toBe(false);
    expect(ok(analyticsSettingsPatchSchema, { identity: {} })).toBe(false);
  });

  it("per-camera overrides may replace embed settings", () => {
    expect(ok(detectionOverridesSchema, { embed: { minCropPx: 96 } })).toBe(true);
    expect(ok(detectionOverridesSchema, { embed: { minCropPx: 1 } })).toBe(false);
  });
});

describe("dogs", () => {
  it("validates names and colours", () => {
    expect(ok(dogCreateSchema, { name: "" })).toBe(false);
    expect(ok(dogCreateSchema, { name: "   " })).toBe(false);
    expect(ok(dogCreateSchema, { name: "x".repeat(41) })).toBe(false);
    expect(ok(dogCreateSchema, { name: "a\u0007b" })).toBe(false);
    expect(ok(dogCreateSchema, { name: "Dog", color: "#E4572E" })).toBe(false);
    expect(ok(dogCreateSchema, { name: "Dog", color: "red" })).toBe(false);
    expect(ok(dogCreateSchema, { name: "Dog", id: 3 })).toBe(false);
    expect(ok(dogPatchSchema, {})).toBe(false);
  });
});

describe("crop labels", () => {
  it("ties dogId to identity dog", () => {
    expect(ok(cropLabelRequestSchema, { identity: "dog" })).toBe(false);
    expect(ok(cropLabelRequestSchema, { identity: "dog", dogId: null })).toBe(false);
    expect(ok(cropLabelRequestSchema, { identity: "not_ours", dogId: 1 })).toBe(false);
    expect(ok(cropLabelRequestSchema, { identity: null, dogId: 1 })).toBe(false);
    expect(ok(cropLabelRequestSchema, { identity: "dog", dogId: 1, posture: "sitting" })).toBe(
      true,
    );
    expect(ok(cropLabelRequestSchema, { identity: "unsure", posture: "jumping" })).toBe(false);
    expect(ok(cropLabelRequestSchema, { posture: "lying" })).toBe(false);
  });

  it("bounds the batch and applies the same rule per item", () => {
    const item = { embeddingId: 1, identity: "not_ours" };
    expect(ok(cropLabelBatchSchema, { items: [] })).toBe(false);
    expect(ok(cropLabelBatchSchema, { items: Array(201).fill(item) })).toBe(false);
    expect(ok(cropLabelBatchSchema, { items: Array(200).fill(item) })).toBe(true);
    expect(ok(cropLabelBatchSchema, { items: [{ embeddingId: 1, identity: "dog" }] })).toBe(false);
  });

  it("bounds the crop query", () => {
    expect(ok(cropsQuerySchema, { limit: "201" })).toBe(false);
    expect(ok(cropsQuerySchema, { status: "pending" })).toBe(false);
    expect(ok(cropsQuerySchema, { order: "random" })).toBe(false);
    expect(ok(cropsQuerySchema, { from: String(T0), to: String(T0) })).toBe(false);
    expect(ok(cropsQuerySchema, { cursor: "a b" })).toBe(false);
  });

  it("accepts only daemon-shaped crop paths", () => {
    const uuid = "0192d3c4-5e6f-7a8b-9c0d-1e2f3a4b5c6d";
    expect(CROP_PATH_PATTERN.test(`garden-1/2026-12-04/${uuid}.jpg`)).toBe(true);
    for (const bad of [
      `../2026-12-04/${uuid}.jpg`,
      `garden-1/2026-12-04/../${uuid}.jpg`,
      `/abs/2026-12-04/${uuid}.jpg`,
      `garden-1/2026-12-04/${uuid}.png`,
      `garden-1/2026-12-04/${uuid}.jpg/x`,
      `garden-1/20261204/${uuid}.jpg`,
    ]) {
      expect(CROP_PATH_PATTERN.test(bad), bad).toBe(false);
    }
  });
});

describe("corrections", () => {
  it("ties dogId to kind dog", () => {
    expect(ok(trackCorrectionRequestSchema, { kind: "dog" })).toBe(false);
    expect(ok(trackCorrectionRequestSchema, { kind: "mixed", dogId: 1 })).toBe(false);
    expect(ok(trackCorrectionRequestSchema, { kind: "unknown" })).toBe(false);
    expect(ok(trackCorrectionRequestSchema, { kind: "not_ours" })).toBe(true);
  });
});

describe("spans, review, evaluation, export", () => {
  it("bounds span times to 8 days", () => {
    expect(ok(identitySpanCreateSchema, { startMs: T0, endMs: T0 })).toBe(false);
    expect(ok(identitySpanCreateSchema, { startMs: T0, endMs: T0 + 8 * DAY })).toBe(true);
    expect(ok(identitySpanCreateSchema, { startMs: T0, endMs: T0 + 8 * DAY + 1 })).toBe(false);
    expect(
      ok(identitySpanCreateSchema, { startMs: T0, endMs: T0 + 1, note: "x".repeat(501) }),
    ).toBe(false);
    expect(ok(identitySpanPatchSchema, {})).toBe(false);
    expect(ok(identitySpanPatchSchema, { startMs: T0 + 1, endMs: T0 })).toBe(false);
    expect(identitySpanDeleteQuerySchema.safeParse({ force: "yes" }).success).toBe(false);
  });

  it("a held-out review item carries no prediction", () => {
    const item = reviewItemSchema.parse({
      trackId: 1,
      cameraId: "garden-1",
      startMs: T0,
      endMs: null,
      crops: [1, 2, 3, 4, 5, 6],
      thumbnailUrl: null,
      truth: null,
    });
    expect("prediction" in item).toBe(false);
    expect(ok(reviewItemSchema, { ...item, crops: [1, 2, 3, 4, 5, 6, 7] })).toBe(false);
  });

  it("evaluation takes spanIds or heldOut=true, not both", () => {
    expect(ok(identityEvaluationQuerySchema, {})).toBe(false);
    expect(ok(identityEvaluationQuerySchema, { heldOut: "false" })).toBe(false);
    expect(ok(identityEvaluationQuerySchema, { spanIds: "1", heldOut: "true" })).toBe(false);
    expect(ok(identityEvaluationQuerySchema, { spanIds: "1,1" })).toBe(false);
    expect(ok(identityEvaluationQuerySchema, { spanIds: "1,x" })).toBe(false);
    expect(ok(identityEvaluationQuerySchema, { spanIds: "0" })).toBe(false);
  });

  it("tuning grids are numbers in [0, 1]", () => {
    expect(ok(identityTuningQuerySchema, { minScore: "0.5,1.5" })).toBe(false);
    expect(ok(identityTuningQuerySchema, { minScore: "0.5,,0.6" })).toBe(false);
    expect(ok(identityTuningQuerySchema, { minMargin: "abc" })).toBe(false);
  });

  it("export takes spanIds or a full range", () => {
    expect(ok(identityExportRequestSchema, {})).toBe(false);
    expect(ok(identityExportRequestSchema, { spanIds: [1], from: T0, to: T0 + 1 })).toBe(false);
    expect(ok(identityExportRequestSchema, { from: T0 })).toBe(false);
    expect(ok(identityExportRequestSchema, { from: T0 + 1, to: T0 })).toBe(false);
    expect(ok(identityExportRequestSchema, { spanIds: [] })).toBe(false);
  });
});

describe("activity queries", () => {
  it("need a dog, camera or zone and at most a week", () => {
    expect(ok(activitySegmentsQuerySchema, { from: T0, to: T0 + 1 })).toBe(false);
    expect(ok(activitySegmentsQuerySchema, { dogId: 1, from: T0, to: T0 + 7 * DAY + 1 })).toBe(
      false,
    );
    expect(ok(zoneVisitsQuerySchema, { cameraId: "garden-1", from: T0, to: T0 + 1 })).toBe(false);
    expect(ok(interactionsQuerySchema, { from: T0 + 1, to: T0 })).toBe(false);
    expect(ok(activityLanesQuerySchema, { from: T0, to: T0 + 7 * DAY })).toBe(false);
  });
});

describe("routes and events", () => {
  it("fills the identity paths", () => {
    expect(apiPath(identityRoutes.putCropLabel.path, { embeddingId: 7 })).toBe(
      "/api/identity/crops/7/label",
    );
    expect(apiPath(identityRoutes.deleteSpan.path, { spanId: 2 }, { force: true })).toBe(
      "/api/identity/spans/2?force=true",
    );
  });

  it("labels mutate with PUT and nothing identity-related is public", () => {
    expect(identityRoutes.putCropLabel.method).toBe("PUT");
    expect(identityRoutes.putCorrection.method).toBe("PUT");
    for (const route of Object.values(identityRoutes)) expect("public" in route).toBe(false);
  });

  it("parses the identity events", () => {
    expect(parseServerEvent(JSON.stringify({ type: "identity.gallery", rev: 2 }))).toEqual({
      type: "identity.gallery",
      rev: 2,
    });
    expect(
      parseServerEvent(
        JSON.stringify({ type: "track.identity", trackId: 1, cameraId: "garden-1", status: "x" }),
      ),
    ).toBeNull();
  });
});

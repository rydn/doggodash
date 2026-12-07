// Phase 6 contracts: retention tiers and profiles, behaviour, captions and VLM rules beyond the
// round-trip fixtures. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  apiRoutes,
  BEHAVIOUR_CLASSES,
  BEHAVIOUR_LABEL_MAX_MS,
  behaviourLabelCreateSchema,
  behaviourLabelPatchSchema,
  behaviourSegmentsQuerySchema,
  behaviourSettingsSchema,
  captionSubjectSchema,
  checkRetentionSettings,
  defaultAnalyticsSettings,
  defaultBehaviourSettings,
  defaultRetentionSettings,
  defaultVlmSettings,
  formatCaptionSubject,
  mergeAnalyticsSettings,
  mergeBehaviourSettings,
  mergeRetentionSettings,
  mergeVlmSettings,
  POSE_KEYPOINT_NAMES,
  POSE_KEYPOINTS,
  parseCaptionSubject,
  poseSchema,
  RETENTION_TIERS,
  type RetentionProfile,
  resolveRetentionSettings,
  retentionDaysForTier,
  retentionModeRank,
  retentionProfileFor,
  retentionProfileSchema,
  retentionSettingsPatchSchema,
  retentionSettingsSchema,
  retentionTierRank,
  settingsPatchSchema,
  settingsSchema,
  VLM_BACKFILL_MAX,
  vlmBackfillBodySchema,
  vlmSettingsPatchSchema,
  vlmSettingsSchema,
} from "../src/api/index.js";
import { T0 } from "./api-phase6-fixtures.js";

const ok = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

describe("retention tiers", () => {
  it("rank the tiers and modes as the design says", () => {
    expect(RETENTION_TIERS).toEqual(["quiet", "motion", "active", "dog", "pinned"]);
    expect(RETENTION_TIERS.map(retentionTierRank)).toEqual([0, 1, 2, 3, 4]);
    expect([
      retentionModeRank("all"),
      retentionModeRank("motion"),
      retentionModeRank("active_objects"),
    ]).toEqual([0, 1, 2]);
  });

  it("defaults reproduce the pre-phase-6 retention exactly", () => {
    for (const [retentionDays, eventDays] of [
      [14, 90],
      [30, 7],
      [1, 1],
    ] as const) {
      const settings = resolveRetentionSettings({ retentionDays, retention: null });
      expect(settings).toEqual(defaultRetentionSettings(retentionDays));
      const profile = retentionProfileFor(settings, "garden-1");
      expect(profile).toEqual({
        continuousDays: retentionDays,
        mode: "all",
        modeDays: retentionDays,
      });
      // Everything retentionDays; dog footage the longer of the two; pinned forever.
      for (const tier of ["quiet", "motion", "active"] as const) {
        expect(retentionDaysForTier(tier, profile, eventDays)).toBe(retentionDays);
      }
      expect(retentionDaysForTier("dog", profile, eventDays)).toBe(
        Math.max(retentionDays, eventDays),
      );
      expect(retentionDaysForTier("pinned", profile, eventDays)).toBe(Number.POSITIVE_INFINITY);
    }
  });

  it("keeps mode tiers modeDays and the rest continuousDays", () => {
    const motion: RetentionProfile = { continuousDays: 3, mode: "motion", modeDays: 30 };
    const active: RetentionProfile = { continuousDays: 3, mode: "active_objects", modeDays: 30 };
    const days = (p: RetentionProfile) =>
      RETENTION_TIERS.map((t) => retentionDaysForTier(t, p, 90));
    expect(days(motion)).toEqual([3, 30, 30, 90, Number.POSITIVE_INFINITY]);
    expect(days(active)).toEqual([3, 3, 30, 90, Number.POSITIVE_INFINITY]);
    // Never decreasing with the rank, whatever the profile.
    for (const p of [motion, active, { continuousDays: 10, mode: "all", modeDays: 40 } as const]) {
      const d = days(p);
      for (let i = 1; i < d.length; i += 1) expect(d[i]).toBeGreaterThanOrEqual(d[i - 1] as number);
    }
  });

  it("returns stored settings and per-camera profiles", () => {
    const stored = {
      default: { continuousDays: 7, mode: "motion" as const, modeDays: 14 },
      cameras: { "garden-2": { continuousDays: 2, mode: "active_objects" as const, modeDays: 60 } },
      activeClasses: ["dog" as const],
    };
    const settings = resolveRetentionSettings({ retentionDays: 14, retention: stored });
    expect(settings).toBe(stored);
    expect(retentionProfileFor(settings, "garden-1")).toBe(stored.default);
    expect(retentionProfileFor(settings, "garden-2")).toBe(stored.cameras["garden-2"]);
  });
});

describe("retention settings", () => {
  const profile = { continuousDays: 7, mode: "motion", modeDays: 30 };

  it("reject modeDays below continuousDays and out-of-range days", () => {
    expect(ok(retentionProfileSchema, profile)).toBe(true);
    expect(ok(retentionProfileSchema, { ...profile, modeDays: 6 })).toBe(false);
    expect(ok(retentionProfileSchema, { ...profile, continuousDays: 0 })).toBe(false);
    expect(ok(retentionProfileSchema, { ...profile, modeDays: 3651 })).toBe(false);
    expect(ok(retentionProfileSchema, { ...profile, mode: "everything" })).toBe(false);
  });

  it("reject repeated classes, bad camera ids and empty patches", () => {
    const base = { default: profile, cameras: {}, activeClasses: ["dog"] };
    expect(ok(retentionSettingsSchema, base)).toBe(true);
    expect(ok(retentionSettingsSchema, { ...base, activeClasses: ["dog", "dog"] })).toBe(false);
    expect(ok(retentionSettingsSchema, { ...base, cameras: { "Bad Id": profile } })).toBe(false);
    expect(ok(retentionSettingsPatchSchema, {})).toBe(false);
    expect(ok(retentionSettingsPatchSchema, { default: profile, extra: 1 })).toBe(false);
  });

  it("merge per camera, removing an override with null", () => {
    const current = defaultRetentionSettings(14);
    const withCamera = mergeRetentionSettings(current, {
      cameras: { "garden-1": { continuousDays: 3, mode: "motion", modeDays: 20 } },
    });
    expect(withCamera.cameras).toEqual({
      "garden-1": { continuousDays: 3, mode: "motion", modeDays: 20 },
    });
    expect(withCamera.default).toEqual(current.default);
    expect(current.cameras).toEqual({});
    const removed = mergeRetentionSettings(withCamera, {
      cameras: { "garden-1": null },
      activeClasses: ["person"],
    });
    expect(removed).toEqual({ ...current, activeClasses: ["person"] });
  });

  it("check modeDays against eventRetentionDays", () => {
    const settings = {
      default: { continuousDays: 7, mode: "motion" as const, modeDays: 30 },
      cameras: { "garden-2": { continuousDays: 7, mode: "all" as const, modeDays: 120 } },
      activeClasses: [],
    };
    expect(checkRetentionSettings(settings, 120)).toEqual([]);
    expect(checkRetentionSettings(settings, 90)).toEqual([
      { path: ["cameras", "garden-2", "modeDays"], message: expect.any(String) },
    ]);
  });

  it("settings default retention to null and the VLM to off, outside the generic patch", () => {
    const parsed = settingsSchema.parse({
      retentionDays: 14,
      minFreeGib: 100,
      minFreePercent: 10,
      notify: { cameraOffline: true, diskLow: true, recorderDegraded: true },
      analytics: defaultAnalyticsSettings(),
    });
    expect(parsed.retention).toBeNull();
    expect(parsed.vlm).toEqual(defaultVlmSettings());
    expect(parsed.vlm.enabled).toBe(false);
    expect(ok(settingsPatchSchema, { retention: null })).toBe(false);
    expect(ok(settingsPatchSchema, { vlm: { enabled: true } })).toBe(false);
  });
});

describe("behaviour", () => {
  it("has the design's classes and 17 AP-10K keypoints", () => {
    expect(BEHAVIOUR_CLASSES).toEqual(["eating", "digging", "toileting", "other"]);
    expect(POSE_KEYPOINTS).toBe(17);
    expect(POSE_KEYPOINT_NAMES.slice(0, 5)).toEqual([
      "left_eye",
      "right_eye",
      "nose",
      "neck",
      "tail_root",
    ]);
  });

  it("rejects poses with the wrong keypoint count or out-of-range values", () => {
    const kp = Array.from({ length: 17 }, () => [0.5, 0.5, 1]);
    expect(ok(poseSchema, { model: "fake", keypoints: kp })).toBe(true);
    expect(ok(poseSchema, { model: "fake", keypoints: kp.slice(1) })).toBe(false);
    expect(ok(poseSchema, { model: "fake", keypoints: [...kp.slice(1), [1.2, 0, 0]] })).toBe(false);
  });

  it("bounds settings and merges them", () => {
    const d = defaultBehaviourSettings();
    expect(behaviourSettingsSchema.parse(d)).toEqual(d);
    expect(ok(behaviourSettingsSchema, { ...d, leaveScore: 0.8 })).toBe(false);
    expect(ok(behaviourSettingsSchema, { ...d, sampleHz: 5 })).toBe(false);
    expect(mergeBehaviourSettings(d, { sampleHz: 0 })).toEqual({ ...d, sampleHz: 0 });
    const analytics = defaultAnalyticsSettings();
    expect(analytics.behaviour).toEqual(d);
    expect(mergeAnalyticsSettings(analytics, { behaviour: { maxPerSecond: 1 } }).behaviour).toEqual(
      {
        ...d,
        maxPerSecond: 1,
      },
    );
  });

  it("validates label times", () => {
    const label = { cameraId: "garden-1", startMs: T0, endMs: T0 + 1_000, label: "eating" };
    expect(ok(behaviourLabelCreateSchema, label)).toBe(true);
    expect(ok(behaviourLabelCreateSchema, { ...label, endMs: T0 })).toBe(false);
    expect(
      ok(behaviourLabelCreateSchema, { ...label, endMs: T0 + BEHAVIOUR_LABEL_MAX_MS + 1 }),
    ).toBe(false);
    expect(ok(behaviourLabelCreateSchema, { ...label, label: "sleeping" })).toBe(false);
    expect(ok(behaviourLabelCreateSchema, { ...label, source: "vlm" })).toBe(false);
    expect(ok(behaviourLabelPatchSchema, {})).toBe(false);
    expect(ok(behaviourLabelPatchSchema, { startMs: T0 + 5, endMs: T0 })).toBe(false);
    expect(ok(behaviourLabelPatchSchema, { endMs: T0 })).toBe(true);
  });

  it("bounds segment queries", () => {
    expect(ok(behaviourSegmentsQuerySchema, { from: T0, to: T0 })).toBe(false);
    expect(ok(behaviourSegmentsQuerySchema, { from: T0, to: T0 + 32 * 86_400_000 })).toBe(false);
  });
});

describe("captions and VLM", () => {
  it("parses and formats caption subjects", () => {
    expect(parseCaptionSubject("track:11")).toEqual({ kind: "track", id: 11 });
    expect(parseCaptionSubject("bark:7")).toEqual({ kind: "bark", id: 7 });
    for (const bad of ["track:0", "dog:1", "track:", "track:1x", "bark:01"]) {
      expect(parseCaptionSubject(bad), bad).toBeNull();
      expect(ok(captionSubjectSchema, bad), bad).toBe(false);
    }
    expect(formatCaptionSubject("bark", 7)).toBe("bark:7");
  });

  it("defaults the VLM to off and bounds its settings", () => {
    const d = defaultVlmSettings();
    expect(d.enabled).toBe(false);
    expect(vlmSettingsSchema.parse(d)).toEqual(d);
    expect(ok(vlmSettingsSchema, { ...d, maxJobsPerHour: 0 })).toBe(false);
    expect(ok(vlmSettingsPatchSchema, {})).toBe(false);
    expect(mergeVlmSettings(d, { enabled: true })).toEqual({ ...d, enabled: true });
  });

  it("bounds a caption backfill", () => {
    const range = { from: T0 - 1000, to: T0 };
    expect(ok(vlmBackfillBodySchema, range)).toBe(true);
    expect(ok(vlmBackfillBodySchema, { from: T0, to: T0 })).toBe(false);
    expect(ok(vlmBackfillBodySchema, { from: T0, to: T0 - 1 })).toBe(false);
    expect(ok(vlmBackfillBodySchema, { ...range, limit: 0 })).toBe(false);
    expect(ok(vlmBackfillBodySchema, { ...range, limit: VLM_BACKFILL_MAX + 1 })).toBe(false);
    expect(ok(vlmBackfillBodySchema, { ...range, limit: 1.5 })).toBe(false);
    expect(ok(vlmBackfillBodySchema, { ...range, cameraId: "x" })).toBe(false);
  });
});

describe("phase 6 routes", () => {
  it("are in the route table", () => {
    const paths = Object.values(apiRoutes).flatMap((table) =>
      Object.values(table).map((r) => `${r.method} ${r.path}`),
    );
    for (const route of [
      "GET /api/storage/retention",
      "PATCH /api/storage/retention",
      "GET /api/storage/tiers",
      "GET /api/behaviour/status",
      "GET /api/behaviour/segments",
      "POST /api/behaviour/labels",
      "GET /api/behaviour/review",
      "GET /api/behaviour/evaluation",
      "POST /api/behaviour/export",
      "GET /api/captions",
      "POST /api/captions/regenerate",
      "DELETE /api/captions/:captionId",
      "GET /api/vlm/status",
      "POST /api/vlm/backfill",
      "GET /api/vlm/settings",
      "PATCH /api/vlm/settings",
    ]) {
      expect(paths).toContain(route);
    }
  });
});

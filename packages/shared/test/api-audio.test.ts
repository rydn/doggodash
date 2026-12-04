// Audio API contracts (src/api/audio.ts): bounds, cross-field rules and helpers. The round trip of
// every schema runs in api.test.ts with the fixtures of api-audio-fixtures.ts.
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import * as api from "../src/api/index.js";
import { audioSettings, episodeSummary, label, scores, span, T0 } from "./api-audio-fixtures.js";

const ok = (schema: z.ZodType, value: unknown) =>
  expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(true);
const rejects = (schema: z.ZodType, value: unknown) =>
  expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(false);

describe("audio settings", () => {
  it("defaults match the design and are fresh objects", () => {
    const a = api.defaultAudioSettings();
    expect(a).toEqual(audioSettings);
    a.kinds.pop();
    a.thresholds.bark = 0.9;
    expect(api.defaultAudioSettings()).toEqual(audioSettings);
    expect(api.defaultAnalyticsSettings().audio).toEqual(audioSettings);
  });

  it("bound thresholds, kinds, gate and attribution window", () => {
    const s = api.audioSettingsSchema;
    rejects(s, { ...audioSettings, thresholds: { ...audioSettings.thresholds, bark: 0.01 } });
    rejects(s, { ...audioSettings, thresholds: { ...audioSettings.thresholds, howl: 1 } });
    rejects(s, { ...audioSettings, thresholds: { ...audioSettings.thresholds, extra: 0.5 } });
    rejects(s, { ...audioSettings, kinds: [] });
    rejects(s, { ...audioSettings, kinds: ["bark", "bark"] });
    rejects(s, { ...audioSettings, kinds: ["meow"] });
    rejects(s, { ...audioSettings, gateDbfs: -91 });
    rejects(s, { ...audioSettings, gateDbfs: -9 });
    rejects(s, { ...audioSettings, attributionWindowS: 0 });
    rejects(s, { ...audioSettings, attributionWindowS: 31 });
    rejects(s, { ...audioSettings, attributionWindowS: 2.5 });
    ok(s, { ...audioSettings, gateDbfs: -10, attributionWindowS: 1 });
  });

  it("patches are partial, strict and not empty", () => {
    rejects(api.audioSettingsPatchSchema, {});
    rejects(api.audioSettingsPatchSchema, { volume: 1 });
    rejects(api.audioSettingsPatchSchema, { thresholds: { bark: 0.01 } });
    rejects(api.settingsPatchSchema, { analytics: { audio: {} } });
    ok(api.settingsPatchSchema, { analytics: { audio: { thresholds: {} } } });
    ok(api.settingsPatchSchema, { analytics: { audio: { protectBarkFootage: true } } });
  });

  it("merge audio and its thresholds key by key", () => {
    const current = api.defaultAnalyticsSettings();
    const next = api.mergeAnalyticsSettings(current, {
      threshold: 0.8,
      audio: { thresholds: { howl: 0.5 }, gateDbfs: -60 },
    });
    expect(next).toEqual({
      ...current,
      threshold: 0.8,
      audio: {
        ...current.audio,
        gateDbfs: -60,
        thresholds: { ...current.audio.thresholds, howl: 0.5 },
      },
    });
    // The input is not mutated.
    expect(current).toEqual(api.defaultAnalyticsSettings());
    expect(api.analyticsSettingsSchema.parse(next)).toEqual(next);
    expect(api.mergeAnalyticsSettings(current, { minScore: 0.4 }).audio).toEqual(current.audio);
  });

  it("per-camera overrides take an audio switch and some thresholds", () => {
    ok(api.detectionOverridesSchema, { audioThresholds: {} });
    rejects(api.detectionOverridesSchema, { audioThresholds: { bark: 2 } });
    rejects(api.detectionOverridesSchema, { audioThresholds: { meow: 0.5 } });
    rejects(api.detectionOverridesSchema, { audioEnabled: "yes" });
  });
});

describe("episodes", () => {
  it("score arrays are bytes of one length", () => {
    rejects(api.windowScoresSchema, { ...scores, bark: [256, 0, 0] });
    rejects(api.windowScoresSchema, { ...scores, bark: [1.5, 0, 0] });
    rejects(api.windowScoresSchema, { ...scores, howl: [0, 0] });
    rejects(api.windowScoresSchema, { ...scores, growl: [0] });
    const long = new Array(api.WINDOW_SCORES_MAX + 1).fill(0);
    rejects(api.windowScoresSchema, {
      ...scores,
      bark: long,
      howl: long,
      whine: long,
      growl: long,
    });
  });

  it("summaries use the enums of the design", () => {
    rejects(api.barkEpisodeSummarySchema, { ...episodeSummary, kind: "meow" });
    rejects(api.barkEpisodeSummarySchema, { ...episodeSummary, attribution: "maybe" });
    rejects(api.barkEpisodeSummarySchema, { ...episodeSummary, review: "ok" });
    rejects(api.barkEpisodeSummarySchema, { ...episodeSummary, confidence: 1.1 });
    rejects(api.barkEpisodeSummarySchema, { ...episodeSummary, endReason: "lost" });
  });

  it("list queries bound limit and range and reject bad cursors", () => {
    rejects(api.episodesQuerySchema, { limit: "101" });
    rejects(api.episodesQuerySchema, { limit: "0" });
    rejects(api.episodesQuerySchema, { from: "10", to: "10" });
    rejects(api.episodesQuerySchema, { cursor: "abc" });
    rejects(api.episodesQuerySchema, { kind: "meow" });
  });

  it("cursors encode the last row and decode back", () => {
    const cursor = api.encodeEpisodeCursor({ startMs: T0, id: 7 });
    expect(api.decodeEpisodeCursor(cursor)).toEqual({ startMs: T0, id: 7 });
    for (const bad of ["", "1-", "1-0", "9999999999999999-1", `${T0}-1-2`]) {
      expect(api.decodeEpisodeCursor(bad), bad).toBeNull();
    }
  });

  it("markers and waveform cap their spans", () => {
    rejects(api.audioMarkersQuerySchema, {
      from: "0",
      to: String(api.AUDIO_MARKERS_MAX_SPAN_MS + 1),
    });
    ok(api.waveformQuerySchema, { from: "0", to: String(api.AUDIO_WAVEFORM_MAX_SPAN_MS) });
    rejects(api.waveformQuerySchema, { from: "0", to: String(api.AUDIO_WAVEFORM_MAX_SPAN_MS + 1) });
    rejects(api.waveformSchema, { bucketMs: 100, firstMs: T0, peaks: [-2] });
    rejects(api.waveformSchema, { bucketMs: 100, firstMs: T0, peaks: [256] });
  });
});

describe("labels", () => {
  const create = { cameraId: "garden-1", startMs: T0, endMs: T0 + 1_000, label: "bark" };

  it("bound times, label, count and note", () => {
    ok(api.audioLabelCreateSchema, { ...create, endMs: T0 });
    rejects(api.audioLabelCreateSchema, { ...create, endMs: T0 - 1 });
    ok(api.audioLabelCreateSchema, { ...create, endMs: T0 + api.AUDIO_LABEL_MAX_MS });
    rejects(api.audioLabelCreateSchema, { ...create, endMs: T0 + api.AUDIO_LABEL_MAX_MS + 1 });
    rejects(api.audioLabelCreateSchema, { ...create, label: "meow" });
    rejects(api.audioLabelCreateSchema, { ...create, barkCount: -1 });
    rejects(api.audioLabelCreateSchema, { ...create, note: "x".repeat(501) });
    rejects(api.audioLabelCreateSchema, { ...create, source: "manual" });
    rejects(api.audioLabelCreateSchema, { ...create, cameraId: "Garden" });
  });

  it("patches are strict, not empty, and check times given together", () => {
    rejects(api.audioLabelPatchSchema, {});
    rejects(api.audioLabelPatchSchema, { episodeId: 3 });
    rejects(api.audioLabelPatchSchema, { startMs: T0 + 1, endMs: T0 });
    ok(api.audioLabelPatchSchema, { startMs: T0 + 1 });
  });

  it("list queries need a range of at most a week", () => {
    rejects(api.audioLabelsQuerySchema, { cameraId: "garden-1" });
    rejects(api.audioLabelsQuerySchema, {
      from: "0",
      to: String(api.AUDIO_LABELS_MAX_SPAN_MS + 1),
    });
    ok(api.audioLabelsQuerySchema, { from: "0", to: String(api.AUDIO_LABELS_MAX_SPAN_MS) });
  });

  it("map a label to the episode's review", () => {
    expect(api.reviewForLabel("bark", "bark")).toBe("confirmed");
    expect(api.reviewForLabel("howl", "howl")).toBe("confirmed");
    expect(api.reviewForLabel("bark", "howl")).toBe("corrected");
    expect(api.reviewForLabel("whine", "other_dog")).toBe("corrected");
    expect(api.reviewForLabel("bark", "not_dog")).toBe("rejected");
    expect(api.reviewForLabel("growl", "unsure")).toBe("unreviewed");
  });

  it("parse the label fixture", () => {
    ok(api.audioLabelSchema, label);
  });
});

describe("label spans", () => {
  const create = { cameraId: "garden-1", startMs: T0, endMs: T0 + 3_600_000 };

  it("are non-empty and at most a day", () => {
    rejects(api.audioLabelSpanCreateSchema, { ...create, endMs: T0 });
    rejects(api.audioLabelSpanCreateSchema, {
      ...create,
      endMs: T0 + api.AUDIO_LABEL_SPAN_MAX_MS + 1,
    });
    rejects(api.audioLabelSpanCreateSchema, { ...create, complete: true });
    rejects(api.audioLabelSpanPatchSchema, {});
    rejects(api.audioLabelSpanPatchSchema, { startMs: T0, endMs: T0 });
    rejects(api.audioLabelSpanPatchSchema, { cameraId: "garden-2" });
    rejects(api.audioLabelSpanSchema, { ...span, counts: { episodes: 1 } });
  });
});

describe("evaluation and export", () => {
  it("need spans or the held-out set", () => {
    rejects(api.audioEvaluationQuerySchema, {});
    rejects(api.audioEvaluationQuerySchema, { heldOut: "false" });
    rejects(api.audioEvaluationQuerySchema, { spanIds: "" });
    rejects(api.audioEvaluationQuerySchema, { spanIds: "1,,2" });
    rejects(api.audioEvaluationQuerySchema, { spanIds: "0" });
    rejects(api.audioEvaluationQuerySchema, { heldOut: "yes" });
    rejects(api.audioEvaluationQuerySchema, { spanIds: "1", tolerancePct: "101" });
    expect(api.audioEvaluationQuerySchema.parse({ spanIds: "4" }).spanIds).toEqual([4]);
  });

  it("export requests are strict and name spans", () => {
    rejects(api.audioExportRequestSchema, { spanIds: [] });
    rejects(api.audioExportRequestSchema, { spanIds: [1], dir: "/tmp" });
    rejects(api.audioExportParamsSchema, { jobId: "../etc" });
    rejects(api.audioExportJobSchema, { state: "lost" });
  });
});

describe("audio routes", () => {
  it("are authenticated and under /api/audio/", () => {
    for (const [name, route] of Object.entries(api.audioRoutes)) {
      expect(route.path, name).toMatch(/^\/api\/audio\//);
      expect("public" in route, name).toBe(false);
    }
    expect(api.apiRoutes.audio).toBe(api.audioRoutes);
  });

  it("mutations take strict bodies", () => {
    for (const route of Object.values(api.audioRoutes)) {
      if (route.method !== "POST" && route.method !== "PATCH") continue;
      expect("body" in route ? route.body : undefined, route.path).toBeDefined();
    }
    const body = { cameraId: "garden-1", startMs: T0, endMs: T0, label: "bark" };
    ok(api.audioRoutes.createLabel.body, body);
    rejects(api.audioRoutes.createLabel.body, { ...body, extra: 1 });
  });
});

describe("bark server events", () => {
  it("parse back and reject unknown kinds", () => {
    const event: api.ServerEvent = {
      type: "bark.started",
      cameraId: "garden-1",
      episodeId: 7,
      kind: "bark",
      startMs: T0,
    };
    expect(api.parseServerEvent(JSON.stringify(event))).toEqual(event);
    expect(api.parseServerEvent(JSON.stringify({ ...event, kind: "meow" }))).toBeNull();
  });
});

// Tests for Statistics admin functionality: settings patch detection and validation
import { defaultStatsSettings } from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import { statsPatch, statsProblem } from "../src/pages/settings/StatsFields.js";

describe("statsPatch", () => {
  it("detects night window changes", () => {
    const current = defaultStatsSettings();
    const next = { ...current, night: { startHour: 20, endHour: 8 } };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.night).toEqual({ startHour: 20, endHour: 8 });
  });

  it("detects anomaly k changes", () => {
    const current = defaultStatsSettings();
    const next = { ...current, anomaly: { ...current.anomaly, k: 2.5 } };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.anomaly?.k).toBe(2.5);
  });

  it("detects anomaly minRatio changes", () => {
    const current = defaultStatsSettings();
    const next = { ...current, anomaly: { ...current.anomaly, minRatio: 1.5 } };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.anomaly?.minRatio).toBe(1.5);
  });

  it("detects anomaly minCoverage changes", () => {
    const current = defaultStatsSettings();
    const next = { ...current, anomaly: { ...current.anomaly, minCoverage: 0.5 } };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.anomaly?.minCoverage).toBe(0.5);
  });

  it("detects anomaly minDays changes", () => {
    const current = defaultStatsSettings();
    const next = {
      ...current,
      anomaly: { ...current.anomaly, minDays7: 4, minDays28: 20 },
    };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.anomaly?.minDays7).toBe(4);
    expect(patch?.anomaly?.minDays28).toBe(20);
  });

  it("detects long bark alert changes", () => {
    const current = defaultStatsSettings();
    const next = { ...current, alerts: { ...current.alerts, longBarkMinS: 60 } };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.alerts?.longBarkMinS).toBe(60);
  });

  it("detects unknown animal kind changes", () => {
    const current = defaultStatsSettings();
    const next = {
      ...current,
      alerts: {
        ...current.alerts,
        unknownAnimalKinds: ["not_ours" as const, "cat" as const, "bird" as const],
      },
    };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.alerts?.unknownAnimalKinds).toEqual(["not_ours", "cat", "bird"]);
  });

  it("detects unknown animal min seconds changes", () => {
    const current = defaultStatsSettings();
    const next = { ...current, alerts: { ...current.alerts, unknownAnimalMinS: 30 } };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.alerts?.unknownAnimalMinS).toBe(30);
  });

  it("detects max per hour changes", () => {
    const current = defaultStatsSettings();
    const next = { ...current, alerts: { ...current.alerts, maxPerHour: 10 } };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.alerts?.maxPerHour).toBe(10);
  });

  it("detects quiet hours enable", () => {
    const current = defaultStatsSettings();
    const next = {
      ...current,
      alerts: { ...current.alerts, quietHours: { startHour: 22, endHour: 8 } },
    };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.alerts?.quietHours).toEqual({ startHour: 22, endHour: 8 });
  });

  it("detects quiet hours disable", () => {
    const current = {
      ...defaultStatsSettings(),
      alerts: { ...defaultStatsSettings().alerts, quietHours: { startHour: 22, endHour: 8 } },
    };
    const next = { ...current, alerts: { ...current.alerts, quietHours: null } };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.alerts?.quietHours).toBeNull();
  });

  it("detects quiet hours changes", () => {
    const current = {
      ...defaultStatsSettings(),
      alerts: { ...defaultStatsSettings().alerts, quietHours: { startHour: 22, endHour: 8 } },
    };
    const next = {
      ...current,
      alerts: { ...current.alerts, quietHours: { startHour: 20, endHour: 7 } },
    };
    const patch = statsPatch(current, next);
    expect(patch).not.toBeNull();
    expect(patch?.alerts?.quietHours).toEqual({ startHour: 20, endHour: 7 });
  });

  it("returns null when nothing changed", () => {
    const current = defaultStatsSettings();
    const next = defaultStatsSettings();
    const patch = statsPatch(current, next);
    expect(patch).toBeNull();
  });
});

describe("statsProblem", () => {
  it("detects identical night hours", () => {
    const settings = defaultStatsSettings();
    settings.night.startHour = 10;
    settings.night.endHour = 10;
    const problem = statsProblem(settings);
    expect(problem).toContain("must differ");
  });

  it("detects minDays7 >= minDays28", () => {
    const settings = defaultStatsSettings();
    settings.anomaly.minDays7 = 20;
    settings.anomaly.minDays28 = 15;
    const problem = statsProblem(settings);
    expect(problem).toContain("7-day minimum");
  });

  it("validates against schema", () => {
    const settings = defaultStatsSettings();
    (settings.anomaly.k as number) = 20; // Out of range
    const problem = statsProblem(settings);
    expect(problem).toBeTruthy();
  });

  it("returns null for valid settings", () => {
    const settings = defaultStatsSettings();
    const problem = statsProblem(settings);
    expect(problem).toBeNull();
  });
});

// Identity settings form logic (patch, validation, ms <-> seconds fields).
import { defaultIdentitySettings } from "@doggodash/shared/api";
import { describe, expect, it } from "vitest";
import {
  identityPatch,
  identityProblem,
  rawValue,
  shownValue,
} from "../src/pages/settings/IdentityFields.js";

describe("identityPatch", () => {
  it("is null when nothing changed", () => {
    expect(identityPatch(defaultIdentitySettings(), defaultIdentitySettings())).toBeNull();
  });

  it("sends only the changed fields, embed key by key", () => {
    const current = defaultIdentitySettings();
    const next = { ...current, minScore: 0.6, embed: { ...current.embed, maxPerTrack: 10 } };
    expect(identityPatch(current, next)).toEqual({ minScore: 0.6, embed: { maxPerTrack: 10 } });
    const toggled = { ...current, enabled: false, embed: { ...current.embed, enabled: false } };
    expect(identityPatch(current, toggled)).toEqual({ enabled: false, embed: { enabled: false } });
  });
});

describe("identityProblem", () => {
  it("accepts the defaults", () => {
    expect(identityProblem(defaultIdentitySettings())).toBeNull();
  });

  it("rejects running at or below walking, and empty or out of range values", () => {
    const d = defaultIdentitySettings();
    expect(identityProblem({ ...d, walkSpeed: 2, runSpeed: 1 })).toMatch(/above the walking/);
    expect(identityProblem({ ...d, minScore: Number.NaN })).toMatch(/empty or out of range/);
    expect(identityProblem({ ...d, minVotes: 0 })).toMatch(/empty or out of range/);
    expect(identityProblem({ ...d, embed: { ...d.embed, maxPerTrack: 0 } })).toMatch(
      /empty or out of range/,
    );
  });
});

describe("scaled number fields", () => {
  it("shows milliseconds as seconds and parses them back to whole ms", () => {
    expect(shownValue(3000, 1000)).toBe(3);
    expect(shownValue(250, 1000)).toBe(0.25);
    expect(shownValue(Number.NaN)).toBe("");
    expect(rawValue("0.25", 1000)).toBe(250);
    expect(rawValue("1.0005", 1000)).toBe(1001);
    expect(rawValue("", 1000)).toBeNaN();
    expect(rawValue("0.5")).toBe(0.5);
  });
});

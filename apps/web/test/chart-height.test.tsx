import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useChartHeight } from "../src/components/charts/chart-height.js";

function stubMedia(matchesPhone: boolean | undefined) {
  if (matchesPhone === undefined) {
    vi.stubGlobal("matchMedia", undefined);
    return;
  }
  vi.stubGlobal("matchMedia", () => ({
    matches: matchesPhone,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe("useChartHeight", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is 220 on phones", () => {
    stubMedia(true);
    expect(renderHook(() => useChartHeight(280)).result.current).toBe(220);
  });
  it("keeps the wide height elsewhere", () => {
    stubMedia(false);
    expect(renderHook(() => useChartHeight(280)).result.current).toBe(280);
  });
  it("falls back to the wide height without matchMedia", () => {
    stubMedia(undefined);
    expect(renderHook(() => useChartHeight(300)).result.current).toBe(300);
  });
});

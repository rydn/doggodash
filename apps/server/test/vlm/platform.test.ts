import { defaultVlmSettings } from "@doggodash/shared";
import { describe, expect, it } from "vitest";
import { localVlmSupport, vlmPlatform } from "../../src/vlm/platform.js";

describe("local VLM platform support", () => {
  it("is supported on macOS arm64 and Linux x64 (Rosetta x64, Intel Macs, Linux arm64 are not)", () => {
    for (const [platform, arch] of [
      ["darwin", "arm64"],
      ["linux", "x64"],
    ] as const) {
      expect(localVlmSupport(platform, arch)).toEqual({ supported: true, reason: null });
    }
    for (const [platform, arch] of [
      ["darwin", "x64"],
      ["linux", "arm64"],
      ["win32", "x64"],
    ] as const) {
      const support = localVlmSupport(platform, arch);
      expect(support.supported).toBe(false);
      expect(support.reason).toMatch(/Apple Silicon or Linux on x64/);
    }
  });

  it("picks the default provider: local where supported, off elsewhere, never gemini", () => {
    const mac = vlmPlatform(localVlmSupport("darwin", "arm64"));
    const linux = vlmPlatform(localVlmSupport("linux", "x64"));
    const other = vlmPlatform(localVlmSupport("linux", "arm64"));
    expect(defaultVlmSettings(mac)).toMatchObject({ provider: "local", enabled: false });
    expect(defaultVlmSettings(linux)).toMatchObject({ provider: "local", enabled: false });
    expect(defaultVlmSettings(other)).toMatchObject({ provider: "off", enabled: false });
    expect(vlmPlatform()).toEqual({
      localSupported:
        (process.platform === "darwin" && process.arch === "arm64") ||
        (process.platform === "linux" && process.arch === "x64"),
    });
  });
});

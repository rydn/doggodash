import { defaultVlmSettings } from "@doggodash/shared";
import { describe, expect, it } from "vitest";
import { localVlmSupport, vlmPlatform } from "../../src/vlm/platform.js";

describe("local VLM platform support", () => {
  it("is supported on macOS arm64 only (Rosetta x64, Intel Macs and Linux are not)", () => {
    expect(localVlmSupport("darwin", "arm64")).toEqual({ supported: true, reason: null });
    for (const [platform, arch] of [
      ["darwin", "x64"],
      ["linux", "x64"],
      ["linux", "arm64"],
      ["win32", "x64"],
    ] as const) {
      const support = localVlmSupport(platform, arch);
      expect(support.supported).toBe(false);
      expect(support.reason).toMatch(/Apple Silicon/);
    }
  });

  it("picks the default provider: local where supported, off elsewhere, never gemini", () => {
    const mac = vlmPlatform(localVlmSupport("darwin", "arm64"));
    const linux = vlmPlatform(localVlmSupport("linux", "x64"));
    expect(defaultVlmSettings(mac)).toMatchObject({ provider: "local", enabled: false });
    expect(defaultVlmSettings(linux)).toMatchObject({ provider: "off", enabled: false });
    expect(vlmPlatform()).toEqual({
      localSupported: process.platform === "darwin" && process.arch === "arm64",
    });
  });
});

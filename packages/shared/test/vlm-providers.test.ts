// Caption providers (docs/summaries-design.md section 8.8): settings defaults per platform,
// captionsOn, the patch (acknowledge, nested gemini merge), stored settings without a provider,
// the write-only key body and the vlm.gemini server config block. No real key anywhere.
import { describe, expect, it } from "vitest";
import {
  CAPTION_PROVIDERS,
  captionSchema,
  captionsOn,
  defaultVlmSettings,
  GEMINI_DEFAULT_MODEL,
  geminiKeyBodySchema,
  geminiModelSchema,
  mergeVlmSettings,
  settingsSchema,
  vlmJobSchema,
  vlmRoutes,
  vlmSettingsPatchSchema,
  vlmSettingsSchema,
  vlmTestBodySchema,
  withVlmProvider,
} from "../src/api/index.js";
import {
  GEMINI_KEY_FILE,
  parseServerConfig,
  serverDataPaths,
  settingsFromServerConfig,
} from "../src/server-config.js";

const T0 = 1_796_000_000_000;
const SHA = "c".repeat(64);
const parse = (text: string) =>
  parseServerConfig(text, { baseDir: "/srv/config", homeDir: "/home/u" });
const MINIMAL = "version: 1\ndata_dir: /d\nrecordings: { dir: /r }\n";

describe("VLM settings defaults", () => {
  it("defaults the provider to local where the local VLM runs, off elsewhere; never gemini", () => {
    expect(defaultVlmSettings({ localSupported: true }).provider).toBe("local");
    expect(defaultVlmSettings({ localSupported: false }).provider).toBe("off");
    expect(defaultVlmSettings().provider).toBe("off");
    for (const localSupported of [true, false]) {
      const d = defaultVlmSettings({ localSupported });
      expect(d.enabled).toBe(false);
      expect(d.digestProse).toBe(false);
      expect(d.gemini).toEqual({
        model: GEMINI_DEFAULT_MODEL,
        maxCallsPerDay: 200,
        mediaResolution: "medium",
        sendWholeFrames: false,
        acknowledgedMs: null,
      });
      expect(vlmSettingsSchema.parse(d)).toEqual(d);
    }
  });

  it("returns a fresh object each call", () => {
    const a = defaultVlmSettings();
    a.gemini.model = "gemini-4-hydrogen";
    expect(defaultVlmSettings().gemini.model).toBe(GEMINI_DEFAULT_MODEL);
  });

  it("captionsOn needs enabled and a provider", () => {
    const d = defaultVlmSettings({ localSupported: true });
    expect(captionsOn(d)).toBe(false);
    expect(captionsOn({ ...d, enabled: true })).toBe(true);
    expect(captionsOn({ ...d, enabled: true, provider: "gemini" })).toBe(true);
    expect(captionsOn({ ...d, enabled: true, provider: "off" })).toBe(false);
  });

  it("fills a missing provider of stored settings with the platform default only", () => {
    const { provider: _, ...stored } = { ...defaultVlmSettings(), enabled: true };
    expect(vlmSettingsSchema.safeParse(stored).success).toBe(false);
    const mac = vlmSettingsSchema.parse(withVlmProvider(stored, { localSupported: true }));
    expect(mac).toMatchObject({ enabled: true, provider: "local" });
    const linux = vlmSettingsSchema.parse(withVlmProvider(stored, { localSupported: false }));
    expect(linux.provider).toBe("off");
    // A stored provider is kept, whatever the platform.
    const gemini = { ...stored, provider: "gemini" };
    expect(withVlmProvider(gemini, { localSupported: true })).toBe(gemini);
    expect(withVlmProvider(null, { localSupported: true })).toBeNull();
    expect(withVlmProvider([1], { localSupported: true })).toEqual([1]);
  });

  it("settingsSchema and the yaml layer use the platform default", () => {
    expect(settingsSchema.shape.vlm.parse(undefined).provider).toBe("off");
    const config = parse(MINIMAL);
    expect(settingsFromServerConfig(config).vlm.provider).toBe("off");
    expect(settingsFromServerConfig(config, { localSupported: true }).vlm.provider).toBe("local");
  });
});

describe("VLM settings patch", () => {
  const current = defaultVlmSettings({ localSupported: true });

  it("accepts the acknowledgement only as true and refuses acknowledgedMs", () => {
    expect(
      vlmSettingsPatchSchema.safeParse({ provider: "gemini", geminiAcknowledge: true }).success,
    ).toBe(true);
    expect(vlmSettingsPatchSchema.safeParse({ geminiAcknowledge: false }).success).toBe(false);
    expect(vlmSettingsPatchSchema.safeParse({ gemini: { acknowledgedMs: T0 } }).success).toBe(
      false,
    );
    expect(vlmSettingsPatchSchema.safeParse({ gemini: { apiKey: "x" } }).success).toBe(false);
    expect(vlmSettingsPatchSchema.safeParse({ provider: "openai" }).success).toBe(false);
    expect(vlmSettingsPatchSchema.safeParse({ gemini: { maxCallsPerDay: 2001 } }).success).toBe(
      false,
    );
    expect(vlmSettingsPatchSchema.safeParse({ gemini: { maxCallsPerDay: 0 } }).success).toBe(false);
  });

  it("merges gemini one level deep and never stores the acknowledgement flag", () => {
    const acknowledged = { ...current, gemini: { ...current.gemini, acknowledgedMs: T0 } };
    const patch = vlmSettingsPatchSchema.parse({
      provider: "gemini",
      geminiAcknowledge: true,
      gemini: { maxCallsPerDay: 50 },
    });
    const next = mergeVlmSettings(acknowledged, patch);
    expect(next.provider).toBe("gemini");
    expect(next.gemini).toEqual({ ...acknowledged.gemini, maxCallsPerDay: 50 });
    expect(next).not.toHaveProperty("geminiAcknowledge");
    expect(vlmSettingsSchema.parse(next)).toEqual(next);
    // The current value is not mutated.
    expect(acknowledged.gemini.maxCallsPerDay).toBe(200);
    // Merging never stamps an acknowledgement: the server does.
    expect(mergeVlmSettings(current, patch).gemini.acknowledgedMs).toBeNull();
  });
});

describe("Gemini contracts", () => {
  it("accepts Gemini model ids only", () => {
    for (const ok of ["gemini-3.5-flash-lite", "gemini-4-hydrogen", "gemini-2.5-flash-001"]) {
      expect(geminiModelSchema.safeParse(ok).success).toBe(true);
    }
    for (const bad of [
      "gpt-4o",
      "gemini-",
      "Gemini-3.5",
      "gemini-3.5/../../x",
      "gemini-3.5?key=x",
      "gemini-3.5:generateContent",
      `gemini-${"a".repeat(64)}`,
    ]) {
      expect(geminiModelSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("captions carry a provider and only local ones a hash", () => {
    expect(CAPTION_PROVIDERS).toEqual(["local", "gemini"]);
    expect(captionSchema.shape.modelSha256.safeParse(null).success).toBe(true);
    expect(captionSchema.shape.modelSha256.safeParse(SHA).success).toBe(true);
    expect(captionSchema.shape.provider.safeParse("off").success).toBe(false);
    expect(vlmJobSchema.shape.provider.safeParse(null).success).toBe(true);
  });

  it("the key body is write-only printable ASCII and the routes never return it", () => {
    expect(geminiKeyBodySchema.safeParse({ key: "test-key-not-real" }).success).toBe(true);
    for (const key of ["", "has space", "line\nbreak", "x".repeat(201), "café"]) {
      expect(geminiKeyBodySchema.safeParse({ key }).success).toBe(false);
    }
    expect(geminiKeyBodySchema.safeParse({ key: "k", extra: 1 }).success).toBe(false);
    expect(vlmRoutes.putGeminiKey).toMatchObject({ method: "PUT", path: "/api/vlm/gemini-key" });
    expect(vlmRoutes.deleteGeminiKey).toMatchObject({
      method: "DELETE",
      path: "/api/vlm/gemini-key",
    });
    expect("response" in vlmRoutes.putGeminiKey).toBe(false);
    expect("response" in vlmRoutes.deleteGeminiKey).toBe(false);
  });

  it("the test body names a caption provider or none", () => {
    expect(vlmTestBodySchema.safeParse({}).success).toBe(true);
    expect(vlmTestBodySchema.safeParse({ provider: "off" }).success).toBe(false);
    expect(vlmRoutes.test).toMatchObject({ method: "POST", path: "/api/vlm/test" });
  });
});

describe("vlm.gemini server config", () => {
  it("defaults: allowed, key file under the data dir, 30 s timeout", () => {
    const config = parse(MINIMAL);
    expect(config.vlm.gemini).toEqual({
      allow: true,
      api_key_file: `/d/${GEMINI_KEY_FILE}`,
      timeout_s: 30,
    });
    expect(serverDataPaths(config).secretsDir).toBe("/d/secrets");
  });

  it("resolves a given key file and bounds the timeout", () => {
    const config = parse(
      `${MINIMAL}vlm: { gemini: { allow: false, api_key_file: keys/g, timeout_s: 5 } }\n`,
    );
    expect(config.vlm.gemini).toEqual({
      allow: false,
      api_key_file: "/srv/config/keys/g",
      timeout_s: 5,
    });
    expect(() => parse(`${MINIMAL}vlm: { gemini: { timeout_s: 4 } }\n`)).toThrow(/timeout_s/);
    expect(() => parse(`${MINIMAL}vlm: { gemini: { timeout_s: 121 } }\n`)).toThrow(/timeout_s/);
  });

  it("has no key, base URL or proxy setting", () => {
    for (const key of ["api_key", "key", "base_url", "proxy"]) {
      expect(() => parse(`${MINIMAL}vlm: { gemini: { ${key}: x } }\n`)).toThrow(/vlm\.gemini/);
    }
  });
});

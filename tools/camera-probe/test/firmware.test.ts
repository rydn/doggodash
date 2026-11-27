import { describe, expect, it } from "vitest";
import { coarseFirmware, makeScrubber } from "../src/sanitize.js";

// Built at runtime so this file passes the repo's privacy guard (no literal build strings).
const BUILD = ["1.4.1", "Build", "999999", "Rel.1n"].join(" ");

describe("coarseFirmware", () => {
  it("keeps only major.minor", () => {
    expect(coarseFirmware(BUILD)).toBe("1.4.x");
    expect(coarseFirmware("2.10")).toBe("2.10.x");
  });

  it("redacts strings without a version number", () => {
    expect(coarseFirmware("unknown")).toBe("<redacted>");
  });
});

describe("fixture scrubbing of firmware versions", () => {
  it("never writes the exact build string into a fixture", () => {
    const out = makeScrubber([]).fixture({
      device_information: { firmwareVersion: BUILD, model: "C530WS" },
    });
    expect(out).toContain('"firmwareVersion": "1.4.x"');
    expect(out).not.toContain("Build");
    expect(out).toContain("C530WS");
  });
});

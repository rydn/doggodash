// Argument checks of `pnpm fake-camera`: every case here fails (or prints help) before anything
// starts, so no ports, go2rtc or ffmpeg are needed.
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { main } from "../src/cli.js";

describe("fake-camera CLI arguments", () => {
  let errors: MockInstance<typeof console.error>;
  let logs: MockInstance<typeof console.log>;
  beforeEach(() => {
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
    logs = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());
  const printed = (spy: MockInstance) => spy.mock.calls.map((c) => String(c[0])).join("\n");

  it("lists both dog-walk scenes and --dog-height in the help", async () => {
    expect(await main(["--help"])).toBe(0);
    expect(printed(logs)).toMatch(/dog-walk-small/);
    expect(printed(logs)).toMatch(/--dog-height F/);
  });

  it("refuses an unknown scene, naming the known ones", async () => {
    expect(await main(["--scene", "cat-walk"])).toBe(2);
    expect(printed(errors)).toMatch(
      /unknown --scene cat-walk \(known: dog-walk, dog-walk-small, two-dogs\)/,
    );
  });

  it("lists --audio in the help and refuses an unknown one, naming the known ones", async () => {
    expect(await main(["--help"])).toBe(0);
    expect(printed(logs)).toMatch(/--audio NAME/);
    expect(await main(["--audio", "howl"])).toBe(2);
    expect(printed(errors)).toMatch(/unknown --audio howl \(known: tone, barks\)/);
  });

  it("refuses --dog-height without a scene", async () => {
    expect(await main(["--dog-height", "0.12"])).toBe(2);
    expect(printed(errors)).toMatch(/--dog-height needs --scene/);
  });

  it.each(["0", "1.5", "-0.1", "abc", "", "0x1", "1e-1"])(
    "refuses --dog-height %j",
    async (value) => {
      // `=` form: a separate "-0.1" would be taken for an option by parseArgs.
      expect(await main(["--scene", "dog-walk-small", `--dog-height=${value}`])).toBe(2);
      expect(printed(errors)).toMatch(/--dog-height must be a fraction of the frame height/);
    },
  );
});

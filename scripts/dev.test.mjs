// Tests for the pure helpers of scripts/dev.mjs (the process orchestration is checked by hand).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ensurePrivate, parseDevArgs, prefixLine } from "./dev.mjs";

describe("dev.mjs", () => {
  it("parses its options", () => {
    assert.deepEqual(parseDevArgs([]), { light: false, fake: true, help: false });
    assert.deepEqual(parseDevArgs(["--", "--light", "--no-fake"]), {
      light: true,
      fake: false,
      help: false,
    });
    assert.throws(() => parseDevArgs(["--real-cameras"]), /unknown option/);
  });

  it("prefixes lines, with colour only when asked", () => {
    assert.equal(prefixLine("web", "ready"), "[web]     ready");
    assert.equal(prefixLine("fake", "x", true), "\x1b[35m[fake]   \x1b[0m x");
  });

  it("makes the dev camera file private", () => {
    const dir = mkdtempSync(join(tmpdir(), "dev-mjs-"));
    try {
      const file = join(dir, "cameras.yaml");
      writeFileSync(file, "version: 1\n", { mode: 0o644 });
      assert.equal(ensurePrivate(file), true);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(ensurePrivate(file), false);
      assert.equal(ensurePrivate(join(dir, "missing.yaml")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

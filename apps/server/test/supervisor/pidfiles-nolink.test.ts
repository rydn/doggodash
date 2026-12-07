import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireInstanceLock, INSTANCE_LOCK_FILE } from "../../src/supervisor/pidfiles.js";
import { tempDir } from "../helpers.js";

// A filesystem without hard links (exFAT on macOS answers link() with ENOTSUP).
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync: () => {
      throw Object.assign(new Error("ENOTSUP: operation not supported on socket, link"), {
        code: "ENOTSUP",
      });
    },
  };
});

describe("acquireInstanceLock without hard links", () => {
  let dir: string;
  let cleanup: () => void;
  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
  });
  afterEach(() => cleanup());

  it("takes, refuses and releases the lock through an exclusive create", () => {
    const release = acquireInstanceLock(dir);
    expect(readFileSync(join(dir, INSTANCE_LOCK_FILE), "utf8")).toMatch(
      new RegExp(`^${process.pid}\\n`),
    );
    expect(() => acquireInstanceLock(dir)).toThrow(/already running/);
    release();
    expect(existsSync(join(dir, INSTANCE_LOCK_FILE))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("takes over a stale lock", () => {
    writeFileSync(join(dir, INSTANCE_LOCK_FILE), "424242\n");
    acquireInstanceLock(dir, { isAlive: () => false })();
  });

  it("treats a fresh empty lock as a server still starting, and an old one as stale", () => {
    const file = join(dir, INSTANCE_LOCK_FILE);
    writeFileSync(file, "");
    expect(() => acquireInstanceLock(dir)).toThrow(/starting/);
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    acquireInstanceLock(dir)();
  });
});

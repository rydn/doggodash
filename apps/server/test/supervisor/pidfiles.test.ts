import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireInstanceLock,
  INSTANCE_LOCK_FILE,
  killStaleChildren,
  pidFilePath,
  readPidFile,
  writePidFile,
} from "../../src/supervisor/pidfiles.js";
import { silentLogger, tempDir } from "../helpers.js";

describe("killStaleChildren", () => {
  let dir: string;
  let cleanup: () => void;
  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
  });
  afterEach(() => cleanup());

  it("round-trips a pidfile", () => {
    const file = pidFilePath(dir, "go2rtc");
    writePidFile(file, { pid: 4242, command: "/opt/go2rtc" });
    expect(readPidFile(file)).toEqual({ pid: 4242, command: "/opt/go2rtc" });
  });

  it("kills only pids whose command still matches, then removes every pidfile", async () => {
    writePidFile(pidFilePath(dir, "go2rtc"), { pid: 101, command: "/opt/go2rtc" });
    writePidFile(pidFilePath(dir, "recorder-fake-1"), { pid: 102, command: "/opt/ffmpeg" });
    writePidFile(pidFilePath(dir, "gone"), { pid: 103, command: "/opt/ffmpeg" });
    writeFileSync(join(dir, "garbage.pid"), "not a pid");
    const alive = new Map<number, string>([
      [101, "/opt/go2rtc -config /x/go2rtc.yaml"],
      [102, "/usr/bin/vim notes.txt"], // pid reused by something else
    ]);
    const signals: string[] = [];
    const killed = await killStaleChildren(dir, {
      log: silentLogger(),
      commandOf: (pid) => alive.get(pid) ?? null,
      kill: (pid, signal) => {
        signals.push(`${pid}:${signal}`);
        if (signal === "SIGTERM") alive.delete(pid);
      },
      sleep: async () => {},
    });
    expect(killed).toEqual(["go2rtc.pid"]);
    expect(signals).toEqual(["101:SIGTERM"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    writePidFile(pidFilePath(dir, "go2rtc"), { pid: 101, command: "/opt/go2rtc" });
    const signals: string[] = [];
    await killStaleChildren(dir, {
      log: silentLogger(),
      commandOf: () => "/opt/go2rtc",
      kill: (_pid, signal) => signals.push(signal),
      sleep: async () => {},
      graceMs: 300,
    });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(existsSync(pidFilePath(dir, "go2rtc"))).toBe(false);
  });

  it("ignores a missing run dir", async () => {
    expect(await killStaleChildren(join(dir, "nope"), { log: silentLogger() })).toEqual([]);
  });
});

describe("acquireInstanceLock", () => {
  let dir: string;
  let cleanup: () => void;
  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
  });
  afterEach(() => cleanup());

  it("refuses while the owner is alive and frees on release", () => {
    const release = acquireInstanceLock(dir);
    expect(() => acquireInstanceLock(dir)).toThrow(/already running/);
    release();
    release();
    expect(existsSync(join(dir, INSTANCE_LOCK_FILE))).toBe(false);
    acquireInstanceLock(dir)();
  });

  it("takes over a stale lock and ignores garbage", () => {
    writeFileSync(join(dir, INSTANCE_LOCK_FILE), "424242\n");
    acquireInstanceLock(dir, { isAlive: () => false })();
    writeFileSync(join(dir, INSTANCE_LOCK_FILE), "junk");
    acquireInstanceLock(dir, { isAlive: () => true })();
  });

  it("does not touch pidfiles of the live owner", () => {
    writePidFile(pidFilePath(dir, "go2rtc"), { pid: 5, command: "/x" });
    acquireInstanceLock(dir);
    expect(() => acquireInstanceLock(dir)).toThrow();
    expect(readPidFile(pidFilePath(dir, "go2rtc"))).not.toBeNull();
  });

  it("takes over a lock whose pid was reused by another process (start time differs)", () => {
    writeFileSync(join(dir, INSTANCE_LOCK_FILE), `${process.pid}\nMon Jan  1 00:00:00 2024\n`);
    // the pid is alive (it is us) but started at another time than the lock recorded
    acquireInstanceLock(dir)();
    expect(existsSync(join(dir, INSTANCE_LOCK_FILE))).toBe(false);
  });

  it("still refuses a live owner with the recorded start time", () => {
    const release = acquireInstanceLock(dir);
    expect(() => acquireInstanceLock(dir)).toThrow(/already running/);
    release();
  });

  it("lets exactly one of two takers win a stale lock and never deletes the live one", () => {
    const lock = join(dir, INSTANCE_LOCK_FILE);
    writeFileSync(lock, "424242\n");
    let releaseA: (() => void) | undefined;
    let nested = false;
    const isAlive = (pid: number): boolean => {
      if (pid !== 424242) return true;
      if (!nested) {
        nested = true;
        // A takes the lock completely while B has read the stale owner and is about to take over.
        releaseA = acquireInstanceLock(dir, { isAlive: (p) => p !== 424242 });
      }
      return false;
    };
    // B starts in the same process, so its start time equals A's: B must see A as the live owner.
    expect(() => acquireInstanceLock(dir, { isAlive })).toThrow(/already running/);
    expect(releaseA).toBeDefined();
    expect(readFileSync(lock, "utf8").startsWith(`${process.pid}\n`)).toBe(true);
    releaseA?.();
    expect(readdirSync(dir)).toEqual([]);
  });
});

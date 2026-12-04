import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Secrets } from "../../src/secrets.js";
import { LineSplitter, MAX_LINE_LENGTH, RingBuffer } from "../../src/supervisor/lines.js";
import {
  backoffDelay,
  DEFAULT_BACKOFF,
  ProcessSupervisor,
  type SpawnFn,
  type SupervisorOptions,
} from "../../src/supervisor/supervisor.js";
import { silentLogger, tempDir } from "../helpers.js";

class FakeChild extends EventEmitter {
  static nextPid = 1000;
  readonly pid = FakeChild.nextPid++;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: string[] = [];
  kill(signal: string = "SIGTERM"): boolean {
    this.signals.push(signal);
    return true;
  }
  started(): this {
    this.emit("spawn");
    return this;
  }
  exit(code: number | null, signal: string | null = null): void {
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
  }
}

function fakeSpawn() {
  const children: FakeChild[] = [];
  const calls: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] =
    [];
  const spawn: SpawnFn = (command, args, options) => {
    const child = new FakeChild();
    children.push(child);
    calls.push({ command, args, env: options.env });
    return child as unknown as ChildProcess;
  };
  return { spawn, children, calls, last: () => children[children.length - 1] as FakeChild };
}

function makeSupervisor(overrides: Partial<SupervisorOptions> = {}) {
  const fake = fakeSpawn();
  const sup = new ProcessSupervisor({
    spec: { name: "test", command: "/bin/thing", args: ["-x"], env: { DD_X: "1" } },
    log: silentLogger(),
    redact: (s) => s,
    spawn: fake.spawn,
    random: () => 0.5, // no jitter
    ...overrides,
  });
  const states: string[] = [];
  sup.on("state", (s) => states.push(s));
  return { sup, fake, states };
}

const flush = () => new Promise<void>((r) => setImmediate(r));

describe("backoffDelay", () => {
  it("doubles from 1 s up to 60 s", () => {
    const mid = () => 0.5;
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((a) => backoffDelay(a, DEFAULT_BACKOFF, mid))).toEqual([
      1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000,
    ]);
  });

  it("applies +/-20% jitter", () => {
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => 0)).toBe(800);
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => 1)).toBe(1200);
    expect(backoffDelay(10, DEFAULT_BACKOFF, () => 1)).toBe(72000);
  });
});

describe("LineSplitter / RingBuffer", () => {
  it("splits on \\n, \\r\\n and \\r and keeps partial lines", () => {
    const s = new LineSplitter();
    expect(s.push("a\nb\r\nc")).toEqual(["a", "b"]);
    expect(s.push("d\re\n")).toEqual(["cd", "e"]);
    expect(s.push("tail")).toEqual([]);
    expect(s.flush()).toEqual(["tail"]);
  });

  it("chops overlong lines", () => {
    const s = new LineSplitter();
    const lines = s.push(`${"x".repeat(MAX_LINE_LENGTH + 10)}\n`);
    expect(lines.map((l) => l.length)).toEqual([MAX_LINE_LENGTH, 10]);
  });

  it("keeps the last N items", () => {
    const r = new RingBuffer<number>(3);
    for (let i = 0; i < 5; i++) r.push(i);
    expect(r.toArray()).toEqual([2, 3, 4]);
  });
});

describe("ProcessSupervisor", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts, runs and passes only a minimal env plus the spec env", () => {
    const { sup, fake, states } = makeSupervisor();
    sup.start();
    expect(sup.state).toBe("starting");
    fake.last().started();
    expect(sup.state).toBe("running");
    expect(states).toEqual(["starting", "running"]);
    const env = fake.calls[0]?.env ?? {};
    expect(env["DD_X"]).toBe("1");
    expect(
      Object.keys(env).every((k) => ["PATH", "HOME", "LANG", "TMPDIR", "DD_X"].includes(k)),
    ).toBe(true);
    expect(sup.status()).toMatchObject({ name: "test", state: "running", pid: fake.last().pid });
  });

  it("restarts with exponential backoff and counts restarts", async () => {
    const { sup, fake } = makeSupervisor();
    sup.start();
    fake.last().started().exit(1);
    expect(sup.state).toBe("backoff");
    vi.advanceTimersByTime(999);
    expect(fake.children).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(fake.children).toHaveLength(2);
    fake.last().started().exit(1);
    vi.advanceTimersByTime(1999);
    expect(fake.children).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(fake.children).toHaveLength(3);
    fake.last().started().exit(1);
    vi.advanceTimersByTime(4000);
    expect(fake.children).toHaveLength(4);
    expect(sup.status()).toMatchObject({ restarts24h: 3, lastExitCode: 1 });
    expect(sup.lastError).toBe("exited with code 1");
    await flush();
  });

  it("resets the backoff after a run of 5 minutes", () => {
    const { sup, fake } = makeSupervisor();
    sup.start();
    fake.last().started().exit(1);
    vi.advanceTimersByTime(1000);
    fake.last().started().exit(1);
    vi.advanceTimersByTime(2000);
    fake.last().started();
    vi.advanceTimersByTime(DEFAULT_BACKOFF.resetAfterMs);
    fake.last().exit(1);
    const before = fake.children.length;
    vi.advanceTimersByTime(1000);
    expect(fake.children.length).toBe(before + 1);
  });

  it("applies jitter from the random source", () => {
    const { sup, fake } = makeSupervisor({ random: () => 1 });
    sup.start();
    fake.last().started().exit(1);
    vi.advanceTimersByTime(1199);
    expect(fake.children).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(fake.children).toHaveLength(2);
  });

  it("stop sends SIGTERM, then SIGKILL after the timeout, and stays stopped", async () => {
    const { sup, fake, states } = makeSupervisor({ stopTimeoutMs: 5000 });
    sup.start();
    const child = fake.last().started();
    const stopped = sup.stop();
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(sup.state).toBe("stopping");
    vi.advanceTimersByTime(4999);
    expect(child.signals).toEqual(["SIGTERM"]);
    vi.advanceTimersByTime(1);
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    child.exit(null, "SIGKILL");
    await stopped;
    expect(sup.state).toBe("stopped");
    expect(states.at(-1)).toBe("stopped");
    vi.advanceTimersByTime(120_000);
    expect(fake.children).toHaveLength(1);
    expect(sup.status().lastSignal).toBe("SIGKILL");
  });

  it("stop during backoff cancels the restart", async () => {
    const { sup, fake } = makeSupervisor();
    sup.start();
    fake.last().started().exit(1);
    await sup.stop();
    expect(sup.state).toBe("stopped");
    vi.advanceTimersByTime(120_000);
    expect(fake.children).toHaveLength(1);
  });

  it("restart() replaces the child immediately with the updated spec", async () => {
    const { sup, fake } = makeSupervisor();
    sup.start();
    const first = fake.last().started();
    sup.updateSpec({ command: "/bin/thing", args: ["-y"] });
    const restarted = sup.restart("config changed");
    expect(first.signals).toEqual(["SIGTERM"]);
    first.exit(0);
    await restarted;
    expect(fake.children).toHaveLength(2);
    expect(fake.calls[1]?.args).toEqual(["-y"]);
    expect(sup.status().restarts24h).toBe(1);
  });

  it("goes to failed when the command cannot be executed", () => {
    const { sup, fake } = makeSupervisor();
    sup.start();
    const err = Object.assign(new Error("spawn /bin/thing ENOENT"), { code: "ENOENT" });
    fake.last().emit("error", err);
    expect(sup.state).toBe("failed");
    expect(sup.lastError).toContain("ENOENT");
    vi.advanceTimersByTime(120_000);
    expect(fake.children).toHaveLength(1);
  });

  it("redacts every line before the logger, the line event and the ring buffer", async () => {
    const secrets = new Secrets(["hunter2-pass"]);
    const logged: string[] = [];
    const log = silentLogger();
    log.info = ((_obj: unknown, msg: string) => {
      logged.push(msg);
    }) as unknown as typeof log.info;
    const { sup, fake } = makeSupervisor({ redact: (s) => secrets.redact(s), log });
    const lines: string[] = [];
    sup.on("line", ({ line }) => lines.push(line));
    sup.start();
    const child = fake.last().started();
    child.stderr.write("open rtsp://admin:hunter2-pass@cam:554/stream1 failed\npartial ");
    child.stdout.write("token hunter2-pass\n");
    child.stderr.end("hunter2-pass end");
    await flush();
    const all = [...lines, ...logged, ...sup.recentLog()].join("\n");
    expect(all).not.toContain("hunter2-pass");
    expect(lines).toHaveLength(3);
    expect(sup.recentLog().some((l) => l.startsWith("[out] "))).toBe(true);
  });

  it("silences stdout in the log when asked (recorder csv)", async () => {
    const logged: string[] = [];
    const log = silentLogger();
    log.info = ((_obj: unknown, msg: string) => {
      logged.push(msg);
    }) as unknown as typeof log.info;
    const { sup, fake } = makeSupervisor({ log, lineLevels: { stdout: "silent" } });
    const lines: string[] = [];
    sup.on("line", ({ line }) => lines.push(line));
    sup.start();
    const child = fake.last().started();
    child.stdout.write("a.mp4,0.0,60.0\n");
    await flush();
    expect(lines).toEqual(["a.mp4,0.0,60.0"]);
    expect(logged.filter((l) => l.includes("a.mp4"))).toEqual([]);
  });

  it("restarts the child when the watchdog probe fails N times", async () => {
    let healthy = true;
    const { sup, fake } = makeSupervisor({
      watchdog: { intervalMs: 1000, failures: 2, probe: () => healthy },
    });
    sup.start();
    const first = fake.last().started();
    await vi.advanceTimersByTimeAsync(3000);
    expect(first.signals).toEqual([]);
    healthy = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(sup.isHealthy()).toBe(false);
    expect(first.signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.signals).toEqual(["SIGTERM"]);
    first.exit(null, "SIGTERM");
    expect(fake.children).toHaveLength(2);
  });

  it("writes a pidfile while running and removes it on exit", () => {
    const { dir, cleanup } = tempDir();
    try {
      const pidFile = join(dir, "test.pid");
      const { sup, fake } = makeSupervisor({ pidFile });
      sup.start();
      const child = fake.last().started();
      expect(readFileSync(pidFile, "utf8")).toBe(`${child.pid}\n/bin/thing\n`);
      child.exit(0);
      expect(existsSync(pidFile)).toBe(false);
      void sup.stop();
    } finally {
      cleanup();
    }
  });
});

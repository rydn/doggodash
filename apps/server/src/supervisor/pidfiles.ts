import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  linkSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log.js";

/** A child's pidfile: `<pid>\n<command path>\n`, in <data>/run/<name>.pid. */
export interface PidRecord {
  pid: number;
  command: string;
}

export function pidFilePath(runDir: string, name: string): string {
  return join(runDir, `${name}.pid`);
}

export function writePidFile(file: string, record: PidRecord): void {
  writeFileSync(file, `${record.pid}\n${record.command}\n`, { mode: 0o600 });
}

export function readPidFile(file: string): PidRecord | null {
  try {
    const [pidText, command] = readFileSync(file, "utf8").split("\n");
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || pid <= 1 || !command) return null;
    return { pid, command };
  } catch {
    return null;
  }
}

export function removePidFile(file: string): void {
  rmSync(file, { force: true });
}

export interface StaleKillOptions {
  log: Logger;
  /** The running command line of `pid`, or null when it is not running. Default: ps. */
  commandOf?: (pid: number) => string | null;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** How long to wait after SIGTERM before SIGKILL (default 3 s). */
  graceMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function psCommand(pid: number): string | null {
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Kill children a previous server run left behind (a leftover go2rtc would hold :1984/:8554 and
 * a leftover ffmpeg would keep a camera session). Only pids whose command line still starts with
 * the recorded command path are touched: a pid may have been reused by an unrelated process.
 * Returns the names of the pidfiles whose process was killed.
 */
export async function killStaleChildren(
  runDir: string,
  options: StaleKillOptions,
): Promise<string[]> {
  const commandOf = options.commandOf ?? psCommand;
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  const sleep = options.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const graceMs = options.graceMs ?? 3000;
  let entries: string[];
  try {
    entries = readdirSync(runDir).filter((f) => f.endsWith(".pid"));
  } catch {
    return [];
  }
  const killed: string[] = [];
  for (const entry of entries) {
    const file = join(runDir, entry);
    const record = readPidFile(file);
    const running = record ? commandOf(record.pid) : null;
    if (
      record &&
      running &&
      (running === record.command || running.startsWith(`${record.command} `))
    ) {
      options.log.warn({ pid: record.pid, child: entry }, "killing a child left by a previous run");
      try {
        kill(record.pid, "SIGTERM");
        for (let waited = 0; waited < graceMs && commandOf(record.pid) !== null; waited += 100) {
          await sleep(100);
        }
        if (commandOf(record.pid) !== null) kill(record.pid, "SIGKILL");
        killed.push(entry);
      } catch (err) {
        options.log.warn({ err, child: entry }, "could not kill a stale child");
      }
    }
    removePidFile(file);
  }
  return killed;
}

export const INSTANCE_LOCK_FILE = "server.lock";

export interface InstanceLockOptions {
  /** Whether `pid` is a running process. Default: kill(pid, 0). */
  isAlive?: (pid: number) => boolean;
  /** The start time of `pid` (any stable string), or null when unknown. Default: ps lstart. */
  startTimeOf?: (pid: number) => string | null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function psStartTime(pid: number): string | null {
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

interface LockRecord {
  pid: number;
  start: string | null;
}

function parseLock(text: string): LockRecord | null {
  const [pidText, start] = text.split("\n");
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  return { pid, start: start ? start : null };
}

/** Errors of a filesystem without hard links (exFAT, FAT, some network shares). */
const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"]);

/** How long an empty lock counts as a server still writing it (exclusive-create fallback). */
const EMPTY_LOCK_GRACE_MS = 5_000;

/**
 * Publish `content` at `file` only if nothing is there (throws EEXIST otherwise). A hard link of
 * the complete `source` file is atomic; on a filesystem without hard links it falls back to an
 * exclusive create, whose content lands a moment after the file appears.
 */
function publishExclusive(source: string, file: string, content: string): void {
  try {
    linkSync(source, file);
  } catch (err) {
    if (!NO_HARD_LINKS.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
    writeFileSync(file, content, { mode: 0o600, flag: "wx" });
  }
}

/**
 * Take the single-instance lock of a data dir: <run>/server.lock holding this process's pid and
 * start time. Must run before anything touches the children of the data dir (a second server
 * would otherwise kill the first one's go2rtc and ffmpeg as "stale"). The lock lives on disk
 * across reboots, so a recorded pid alone proves nothing: the owner counts as running only while
 * that pid still has the recorded start time (a pid reused after a power cut has another one).
 * The lock is always published whole and atomically (link of a complete temp file, which fails if
 * it exists), and a stale one is taken over by renaming it aside and re-checking what was moved,
 * so a live lock that raced in is put back rather than deleted. Where the filesystem has no hard
 * links the lock is created exclusively instead, so a fresh empty lock is one still being written
 * and counts as live. Returns the release function
 * (idempotent).
 */
export function acquireInstanceLock(runDir: string, options: InstanceLockOptions = {}): () => void {
  const isAlive = options.isAlive ?? pidAlive;
  const startTimeOf = options.startTimeOf ?? psStartTime;
  const file = join(runDir, INSTANCE_LOCK_FILE);
  const mine = `${process.pid}\n${startTimeOf(process.pid) ?? ""}\n`;
  const token = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const temp = `${file}.${token}.tmp`;
  const aside = `${file}.${token}.stale`;

  const ownerLive = (record: LockRecord): boolean => {
    if (!isAlive(record.pid)) return false;
    if (!record.start) return true;
    const now = startTimeOf(record.pid);
    return now === null || now === record.start;
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    writeFileSync(temp, mine, { mode: 0o600 });
    try {
      publishExclusive(temp, file, mine); // atomic, and fails when a lock exists
      rmSync(temp, { force: true });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        // Only remove our own lock.
        try {
          if (readFileSync(file, "utf8") === mine) rmSync(file, { force: true });
        } catch {
          // already gone
        }
      };
    } catch (err) {
      rmSync(temp, { force: true });
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let seen: string;
    try {
      seen = readFileSync(file, "utf8");
    } catch {
      continue; // vanished between the create and the read: retry
    }
    if (seen === "" && freshFile(file)) {
      throw new Error(
        `another doggodash server is starting on this data directory (${file}); stop it first`,
      );
    }
    const record = parseLock(seen);
    if (record && ownerLive(record)) {
      throw new Error(
        `another doggodash server (pid ${record.pid}) is already running on this data directory (${file}); stop it first`,
      );
    }
    // Stale. Move it aside (atomic), then check that what we moved is what we judged stale.
    try {
      renameSync(file, aside);
    } catch {
      continue; // someone else took it over first
    }
    let moved: string | null = null;
    try {
      moved = readFileSync(aside, "utf8");
    } catch {
      // unreadable: treat as not what we judged
    }
    if (moved === seen) {
      rmSync(aside, { force: true });
    } else {
      // A live lock raced in between our read and the rename: give it back, never delete it.
      try {
        publishExclusive(aside, file, moved ?? "");
      } catch {
        // a newer lock exists already; the moved one is gone for good (its owner is rare to be live)
      }
      rmSync(aside, { force: true });
    }
  }
  throw new Error(`could not take the instance lock ${file}`);
}

function freshFile(file: string): boolean {
  try {
    return Date.now() - statSync(file).mtimeMs < EMPTY_LOCK_GRACE_MS;
  } catch {
    return false;
  }
}

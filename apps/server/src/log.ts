import { fstatSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import pino, { type DestinationStream, type Logger } from "pino";
import type { Secrets } from "./secrets.js";

export type { Logger };

/**
 * launchd sets this to <log dir>/server.log. Unset, the server logs to stdout: in dev, and under
 * systemd, whose journal stores it (deploy/linux). Both paths pass the same redaction.
 */
export const LOG_FILE_ENV = "DOGGODASH_LOG_FILE";

/** How often the log file path is compared with the open file (newsyslog rotates without a signal). */
export const LOG_REOPEN_CHECK_MS = 30_000;

/** Structured fields that never reach the log, whatever their value. */
export const REDACT_PATHS = [
  "req.headers.cookie",
  "req.headers.authorization",
  'res.headers["set-cookie"]',
  "headers.cookie",
  "headers.authorization",
  'headers["set-cookie"]',
  "body.password",
  "body.currentPassword",
  "body.newPassword",
  "body.setupToken",
];

export interface LoggerOptions {
  level?: string;
  /** Every serialised line passes through secrets.redact() before it is written. */
  secrets: Secrets;
  /** Append to this file (0640) instead of stdout, reopening it after rotation. */
  file?: string | null;
  /** Write here instead (tests). */
  stream?: DestinationStream;
  /** The descriptor of the stdout path (default 1; tests pass a file's). */
  stdoutFd?: number;
  /** Interval of the rotation check (default 30 s). */
  reopenCheckMs?: number;
}

export interface LoggerHandle {
  logger: Logger;
  /** Reopen the log file (after rotation). No-op when logging to stdout. */
  reopen(): void;
  /** Flush, stop the rotation check and release the file. */
  close(): void;
}

/** True when `path` no longer names the file open on `fd` (rotated away or deleted). */
export function logFileMoved(path: string, fd: number): boolean {
  if (fd < 0) return false;
  try {
    const onDisk = statSync(path);
    const open = fstatSync(fd);
    return onDisk.ino !== open.ino || onDisk.dev !== open.dev;
  } catch {
    return true;
  }
}

export function createLogger(options: LoggerOptions): LoggerHandle {
  const { secrets } = options;
  const base = {
    level: options.level ?? "info",
    base: { pid: process.pid },
    redact: { paths: REDACT_PATHS, censor: "***" },
    hooks: { streamWrite: (s: string) => secrets.redact(s) },
  };

  if (options.stream) {
    const logger = pino(base, options.stream);
    return { logger, reopen() {}, close() {} };
  }
  if (!options.file) {
    // stdout (journald under systemd): the same redact hook as the file below.
    const logger = pino(base, pino.destination({ dest: options.stdoutFd ?? 1, sync: true }));
    return { logger, reopen() {}, close() {} };
  }

  const file = options.file;
  mkdirSync(dirname(file), { recursive: true, mode: 0o750 });
  const dest = pino.destination({
    dest: file,
    append: true,
    mkdir: true,
    mode: 0o640,
    sync: false,
  });
  const logger = pino(base, dest);
  const reopen = () => {
    try {
      dest.reopen();
    } catch (err) {
      logger.error({ err }, "could not reopen the log file");
    }
  };
  const timer = setInterval(() => {
    if (logFileMoved(file, (dest as unknown as { fd: number }).fd)) reopen();
  }, options.reopenCheckMs ?? LOG_REOPEN_CHECK_MS);
  timer.unref();
  const onHup = () => reopen();
  process.on("SIGHUP", onHup);

  return {
    logger,
    reopen,
    close() {
      clearInterval(timer);
      process.off("SIGHUP", onHup);
      try {
        dest.flushSync();
      } catch {
        // Not open yet or already closed: nothing to flush.
      }
      dest.end();
    },
  };
}

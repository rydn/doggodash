// Child-process helpers. Always argument arrays, never a shell; stderr is redacted by the caller.

import { type ChildProcess, spawn } from "node:child_process";

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Keep roughly the last max chars of text, starting at a line boundary so that a URL or secret is
 * never cut in half. The cut text is scrubbed first (when a scrubber is given) so a single line
 * longer than max cannot leak a suffix either.
 */
export function tailLines(text: string, max: number, scrub?: (s: string) => string): string {
  const clean = scrub ? scrub(text) : text;
  if (clean.length <= max) return clean;
  const tail = clean.slice(-max);
  const nl = tail.indexOf("\n");
  return nl === -1 ? tail : tail.slice(nl + 1);
}

/** Run a command to completion (or kill it after timeoutMs) and collect its output. */
export function run(
  cmd: string,
  args: readonly string[],
  opts: {
    timeoutMs?: number;
    onStdoutLine?: (line: string) => void;
    /** Applied to stderr before it is truncated. */
    scrub?: (s: string) => string;
  } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let pending = "";
    let timedOut = false;
    const timer =
      opts.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            terminate(child);
          }, opts.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (!opts.onStdoutLine) {
        stdout += chunk;
        return;
      }
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) opts.onStdoutLine(line);
    });
    child.stderr.on("data", (chunk: string) => {
      // Keep the tail only; a long run can be chatty.
      stderr = tailLines(stderr + chunk, 16_384, opts.scrub);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (pending && opts.onStdoutLine) opts.onStdoutLine(pending);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

/** SIGTERM, then SIGKILL if the process is still around after graceMs. */
export function terminate(child: ChildProcess, graceMs = 3000): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, graceMs);
  timer.unref();
}

/** First line of `<tool> -version`, or null if the tool is not installed. */
export async function toolVersion(tool: string): Promise<string | null> {
  try {
    const r = await run(tool, ["-hide_banner", "-version"], { timeoutMs: 5000 });
    return r.stdout.split("\n")[0]?.trim() || null;
  } catch {
    return null;
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

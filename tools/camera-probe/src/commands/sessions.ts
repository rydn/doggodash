// sessions: open 1..N concurrent RTSP readers (main and sub mixed) against one camera and report
// the count at which the camera refuses a session or frames stall.

import { type ChildProcess, spawn } from "node:child_process";
import type { StreamKind } from "@doggodash/shared";
import { type Context, commandLine, hostInfo, SCHEMA_VERSION, timestamp } from "../context.js";
import { inputArgs } from "../ffprobe.js";
import { sleep, tailLines, terminate, toolVersion } from "../proc.js";
import { classifySession, ProgressParser, type SessionState } from "../progress.js";

export interface SessionsOptions {
  max: number;
  holdS: number;
  stallS: number;
  connectS: number;
  /** Stream kinds cycled through for session 1, 2, 3, ... */
  mix: StreamKind[];
  label: string;
}

/** Kind of the i-th session (0-based), cycling through the mix. */
export function sessionKind(mix: readonly StreamKind[], i: number): StreamKind {
  return mix[i % mix.length] ?? "main";
}

export function readerArgs(input: string): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-v",
    "error",
    ...inputArgs(input),
    "-map",
    "0:v:0",
    "-c",
    "copy",
    "-f",
    "null",
    "-",
    "-progress",
    "pipe:1",
    "-stats_period",
    "1",
  ];
}

interface Reader {
  kind: StreamKind;
  child: ChildProcess;
  startedAt: number;
  frames: number | null;
  lastAdvance: number;
  stderr: string;
  exitCode: number | null;
}

function startReader(ctx: Context, kind: StreamKind, input: string): Reader {
  const child = spawn("ffmpeg", readerArgs(input), { stdio: ["ignore", "pipe", "pipe"] });
  const now = Date.now();
  const reader: Reader = {
    kind,
    child,
    startedAt: now,
    frames: null,
    lastAdvance: now,
    stderr: "",
    exitCode: null,
  };
  const parser = new ProgressParser();
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    for (const block of parser.push(chunk)) {
      if (block.frame !== null && block.frame > (reader.frames ?? 0)) {
        reader.lastAdvance = Date.now();
      }
      if (block.frame !== null) reader.frames = block.frame;
    }
  });
  child.stderr?.on("data", (chunk: string) => {
    reader.stderr = tailLines(reader.stderr + chunk, 4096, ctx.scrub.text);
  });
  child.on("close", (code, signal) => {
    reader.exitCode = code ?? (signal ? 128 : -1);
  });
  child.on("error", (err) => {
    reader.stderr += ctx.scrub.text(err.message);
    reader.exitCode = -1;
  });
  return reader;
}

function stateOf(r: Reader, o: SessionsOptions): SessionState {
  const now = Date.now();
  return classifySession(
    {
      exitCode: r.exitCode,
      frames: r.frames,
      msSinceAdvance: now - r.lastAdvance,
      msSinceStart: now - r.startedAt,
      stderr: r.stderr,
    },
    o.stallS * 1000,
    o.connectS * 1000,
  );
}

async function stopAll(readers: Reader[]) {
  for (const r of readers) terminate(r.child);
  const deadline = Date.now() + 5000;
  while (readers.some((r) => r.exitCode === null) && Date.now() < deadline) await sleep(100);
}

export async function sessionsCommand(ctx: Context, o: SessionsOptions) {
  if (ctx.targets.length !== 1) {
    throw new Error("sessions tests one camera at a time: pass --camera <id>");
  }
  const target = ctx.targets[0];
  if (!target) return 2;
  ctx.warn(
    "the Tapo app counts as RTSP/cloud sessions. Run this once with the Tapo app CLOSED on every " +
      "phone (--label app-closed) and again with live view OPEN in the app (--label app-open).",
  );
  if (ctx.dryRun) {
    for (let i = 0; i < o.max; i++) {
      ctx.log(commandLine("ffmpeg", readerArgs(target.url(sessionKind(o.mix, i)))));
    }
    return 0;
  }

  const steps: Array<{ count: number; states: Array<{ kind: StreamKind; state: SessionState }> }> =
    [];
  let limit: number | null = null;
  let failure: string | null = null;

  for (let n = 1; n <= o.max; n++) {
    ctx.log(`${target.id}: opening ${n} concurrent session(s) for ${o.holdS} s`);
    const readers: Reader[] = [];
    for (let i = 0; i < n; i++) {
      const kind = sessionKind(o.mix, i);
      readers.push(startReader(ctx, kind, target.url(kind)));
      await sleep(300);
    }
    // Wait for all to connect (or give up), then hold and watch for stalls.
    const holdUntil = Date.now() + (o.connectS + o.holdS) * 1000;
    let bad: Reader | undefined;
    while (Date.now() < holdUntil) {
      await sleep(500);
      bad = readers.find((r) => {
        const s = stateOf(r, o);
        return s !== "ok" && s !== "connecting";
      });
      if (bad) break;
    }
    const states = readers.map((r) => ({ kind: r.kind, state: stateOf(r, o) }));
    steps.push({ count: n, states });
    ctx.log(`  ${states.map((s, i) => `#${i + 1} ${s.kind}: ${s.state}`).join(", ")}`);
    await stopAll(readers);
    if (bad) {
      limit = n - 1;
      failure = `session ${readers.indexOf(bad) + 1} (${bad.kind}) ${stateOf(bad, o)}: ${bad.stderr.trim().split("\n").slice(-3).join(" | ") || "(no stderr)"}`;
      break;
    }
    // Give the camera time to release the sessions before the next step.
    await sleep(3000);
  }

  if (limit === null) ctx.log(`${target.id}: all ${o.max} sessions held; no limit found`);
  else ctx.log(`${target.id}: max working concurrent sessions = ${limit}. ${failure}`);

  const file = ctx.writeOut(`${timestamp()}-sessions-${target.id}-${o.label}.json`, {
    schema_version: SCHEMA_VERSION,
    kind: "sessions",
    camera: target.id,
    label: o.label,
    measured_at: new Date().toISOString(),
    host: hostInfo({ ffmpeg: await toolVersion("ffmpeg") }),
    params: o,
    results: { max_ok: limit ?? o.max, limit_found: limit !== null, failure, steps },
  });
  ctx.log(`wrote ${file}`);
  return 0;
}

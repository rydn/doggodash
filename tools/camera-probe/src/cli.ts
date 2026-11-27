#!/usr/bin/env -S pnpm exec tsx
// camera-probe: phase 0 camera measurements driven by config/cameras.local.yaml.

import { parseArgs } from "node:util";
import { CameraConfigError, redact, type StreamKind } from "@doggodash/shared";
import { offlineCheckCommand } from "./commands/offline-check.js";
import { onvifCommand } from "./commands/onvif.js";
import { probeCommand } from "./commands/probe.js";
import { sessionsCommand } from "./commands/sessions.js";
import { buildContext, UsageError } from "./context.js";

const HELP = `camera-probe <command> [options]

Commands
  probe          ffprobe main+sub streams of each camera (codec, profile, resolution, fps,
                 audio) and measure their bitrate; writes spikes/camera-probe/fixtures/<id>.json
  bitrate        only the bitrate measurement; writes tools/camera-probe/out/
  sessions       open 1..N concurrent RTSP readers against ONE camera and report the limit
                 (run with the Tapo app closed, then again with it open)
  onvif          device info, profiles, stream URIs, presets, PTZ status, PullPoint events;
                 writes spikes/camera-probe/fixtures/<id>.onvif.json
  offline-check  RTSP + ONVIF reachability and camera clock drift (0.6 WAN-block test)

Common options
  --camera <id>      camera id from the config (repeatable; default: all cameras)
  --input <url|file> probe/bitrate/sessions an RTSP URL or local file instead of the config
  --config <path>    camera config (default config/cameras.local.yaml or $DOGGODASH_CAMERAS)
  --dry-run          print what would run (credentials redacted) without touching the network
  -h, --help

probe / bitrate
  --duration <s>     bitrate measurement seconds (default 600; 0 skips it in probe)
  --window <s>       window for peak/min bitrate (default 10)
  --fixtures <dir>   where probe/onvif fixtures go (default spikes/camera-probe/fixtures)

sessions
  --max <n>          highest concurrent session count to try (default 6)
  --hold <s>         seconds to hold each step (default 20)
  --stall <s>        frames must advance at least this often (default 5)
  --mix <kinds>      comma list of main|sub cycled per session (default main,sub)
  --label <text>     run label, e.g. app-closed or app-open (default app-closed)

onvif
  --events <s>       PullPoint event capture seconds (default 60; 0 skips)
  --move             ALSO do a short ContinuousMove + Stop and go back to a preset (moves the camera)

offline-check
  --repeat <n>       rounds (default 1)     --interval <s>  seconds between rounds (default 30)
  --max-drift <s>    allowed |camera - host| clock difference (default 5)
`;

const intOpt = (v: string | undefined, name: string, def: number, min = 0): number => {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min)
    throw new UsageError(`--${name} must be an integer >= ${min}`);
  return n;
};

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      camera: { type: "string", multiple: true },
      input: { type: "string" },
      config: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      duration: { type: "string" },
      window: { type: "string" },
      fixtures: { type: "string" },
      max: { type: "string" },
      hold: { type: "string" },
      stall: { type: "string" },
      mix: { type: "string" },
      label: { type: "string" },
      events: { type: "string" },
      move: { type: "boolean", default: false },
      "allow-move": { type: "boolean", default: false },
      repeat: { type: "string" },
      interval: { type: "string" },
      "max-drift": { type: "string" },
    },
  });
  const command = positionals[0];
  if (values.help || command === undefined) {
    console.log(HELP);
    return command === undefined && !values.help ? 2 : 0;
  }
  const known = ["probe", "bitrate", "sessions", "onvif", "offline-check", "time"];
  if (!known.includes(command)) throw new UsageError(`unknown command "${command}"`);

  const needsCamera = ["onvif", "offline-check", "time"].includes(command);
  if (needsCamera && values.input !== undefined) {
    throw new UsageError(`${command} works on configured cameras only; use --camera, not --input`);
  }
  const ctx = buildContext({
    config: values.config,
    cameras: values.camera ?? [],
    input: values.input,
    dryRun: values["dry-run"],
    needsCamera,
  });

  switch (command) {
    case "probe":
    case "bitrate":
      return probeCommand(
        ctx,
        {
          durationS: intOpt(values.duration, "duration", 600, command === "bitrate" ? 1 : 0),
          windowS: intOpt(values.window, "window", 10, 1),
          fixturesDir: values.fixtures,
        },
        command,
      );
    case "sessions": {
      const mix = (values.mix ?? "main,sub").split(",").map((k) => k.trim());
      if (mix.length === 0 || mix.some((k) => k !== "main" && k !== "sub")) {
        throw new UsageError("--mix must be a comma list of main and sub");
      }
      return sessionsCommand(ctx, {
        max: intOpt(values.max, "max", 6, 1),
        holdS: intOpt(values.hold, "hold", 20, 1),
        stallS: intOpt(values.stall, "stall", 5, 1),
        connectS: 15,
        mix: mix as StreamKind[],
        label: (values.label ?? "app-closed").replace(/[^\w-]/g, "_"),
      });
    }
    case "onvif":
      return onvifCommand(ctx, {
        eventsS: intOpt(values.events, "events", 60),
        move: values.move || values["allow-move"],
        timeoutMs: 10_000,
        fixturesDir: values.fixtures,
      });
    default:
      return offlineCheckCommand(ctx, {
        repeat: intOpt(values.repeat, "repeat", 1, 1),
        intervalS: intOpt(values.interval, "interval", 30, 1),
        timeoutMs: 5000,
        maxDriftS: intOpt(values["max-drift"], "max-drift", 5),
      });
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    const code = (err as { code?: unknown } | null)?.code;
    const argError = typeof code === "string" && code.startsWith("ERR_PARSE_ARGS");
    if (err instanceof CameraConfigError || err instanceof UsageError || argError) {
      console.error(`camera-probe: ${redact((err as Error).message)}`);
      process.exitCode = 2;
      return;
    }
    // Last-resort redaction: no config secrets are known here, but URL userinfo is still masked.
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`camera-probe: ${redact(msg)}`);
    process.exitCode = 1;
  },
);

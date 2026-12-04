#!/usr/bin/env node
// `pnpm dev`: the synthetic cameras, the server (tsx watch, config/server.dev.yaml with
// config/cameras.dev.yaml) and the Vite dev server, with prefixed output. Ctrl-C stops all three.
// Never uses config/cameras.local.yaml, so it never talks to a real camera.
//
// Usage: pnpm dev [--light] [--no-fake]
//   --light    1280x720 fake main streams (less CPU)
//   --no-fake  do not start the fake cameras (use one already running, e.g. `pnpm fake-camera`)

import { spawn } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CONTROL = "http://127.0.0.1:11985/health";
const COLORS = { fake: 35, server: 36, web: 32, dev: 33 };

export function parseDevArgs(argv) {
  const opts = { light: false, fake: true, help: false };
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg === "--light") opts.light = true;
    else if (arg === "--no-fake") opts.fake = false;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return opts;
}

/** "[name] line", coloured when the output is a terminal. */
export function prefixLine(name, line, color = false) {
  const tag = `[${name}]`.padEnd(9);
  const code = COLORS[name] ?? 0;
  return color ? `\x1b[${code}m${tag}\x1b[0m ${line}` : `${tag} ${line}`;
}

/** The camera loader refuses a camera file others can read; git checks it out 0644. */
export function ensurePrivate(path) {
  if (!existsSync(path)) return false;
  if ((statSync(path).mode & 0o077) !== 0) {
    chmodSync(path, 0o600);
    return true;
  }
  return false;
}

async function fakeIsUp() {
  try {
    const res = await fetch(FAKE_CONTROL, { signal: AbortSignal.timeout(500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function main(argv) {
  let opts;
  try {
    opts = parseDevArgs(argv);
  } catch (err) {
    console.error(`dev: ${err.message} (see scripts/dev.mjs)`);
    return 2;
  }
  if (opts.help) {
    console.log("Usage: pnpm dev [--light] [--no-fake]");
    return 0;
  }
  const color = process.stdout.isTTY === true;
  const say = (line) => console.log(prefixLine("dev", line, color));
  const serverConfig = join(ROOT, "config", "server.dev.yaml");
  const camerasConfig = join(ROOT, "config", "cameras.dev.yaml");
  if (ensurePrivate(camerasConfig)) say("chmod 600 config/cameras.dev.yaml");

  const children = new Map();
  let stopping = false;

  const start = (name, args, env = {}) => {
    const child = spawn("pnpm", args, {
      cwd: ROOT,
      env: { ...process.env, ...env, FORCE_COLOR: color ? "1" : "0" },
      // Own process group, so stopping also ends what pnpm/tsx/go2rtc started underneath.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (l) => console.log(prefixLine(name, l, color)));
    }
    child.on("exit", (code, signal) => {
      children.delete(name);
      if (stopping) return;
      say(`${name} exited (${signal ?? `code ${code}`}); stopping the rest`);
      void stop(code === 0 ? 1 : (code ?? 1));
    });
    children.set(name, child);
    return child;
  };

  const killGroup = (child, signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // already gone
    }
  };

  const stop = async (code) => {
    if (stopping) return;
    stopping = true;
    const running = [...children.values()];
    for (const child of running) killGroup(child, "SIGTERM");
    const deadline = Date.now() + 8000;
    while (children.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    for (const child of children.values()) killGroup(child, "SIGKILL");
    process.exit(code);
  };
  process.on("SIGINT", () => void stop(0));
  process.on("SIGTERM", () => void stop(0));

  if (opts.fake) {
    if (await fakeIsUp()) {
      say("fake cameras already running on 127.0.0.1:11985; using them");
    } else {
      const args = ["--filter", "@doggodash/fake-camera", "start"];
      if (opts.light) args.push("--light");
      start("fake", args);
      const deadline = Date.now() + 20_000;
      while (!(await fakeIsUp())) {
        if (stopping) return 1;
        if (Date.now() > deadline) {
          say("fake cameras did not come up within 20 s");
          await stop(1);
          return 1;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
  start("server", ["--filter", "@doggodash/server", "dev"], {
    DOGGODASH_SERVER_CONFIG: serverConfig,
    DOGGODASH_CAMERAS: camerasConfig,
  });
  start("web", ["--filter", "@doggodash/web", "dev"]);
  say("web: http://127.0.0.1:5173  server: http://127.0.0.1:8080  Ctrl-C stops everything");
  return new Promise(() => {}); // runs until a signal or a child exits
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}

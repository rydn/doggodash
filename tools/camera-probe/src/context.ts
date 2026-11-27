// What every subcommand needs: the selected inputs, a redacting logger and fixture/out writers.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Camera,
  type CameraConfig,
  configSecrets,
  loadCameraConfig,
  rtspUrl,
  type StreamKind,
} from "@doggodash/shared";
import { makeScrubber, type Scrubber } from "./sanitize.js";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const DEFAULT_FIXTURES_DIR = join(REPO_ROOT, "spikes/camera-probe/fixtures");
export const OUT_DIR = join(REPO_ROOT, "tools/camera-probe/out");
export const SCHEMA_VERSION = 1;

/** One thing to probe: a configured camera, or an ad-hoc --input URL/file. */
export interface Target {
  id: string;
  camera: Camera | null;
  /** Credential-bearing input for a stream kind. Never print raw. */
  url(kind: StreamKind): string;
}

export class UsageError extends Error {
  override name = "UsageError";
}

export interface Context {
  targets: Target[];
  dryRun: boolean;
  scrub: Scrubber;
  log(msg: string): void;
  warn(msg: string): void;
  writeFixture(name: string, value: unknown, dir?: string): string;
  writeOut(name: string, value: unknown): string;
}

export interface ContextOptions {
  config?: string | undefined;
  cameras: string[];
  input?: string | undefined;
  dryRun: boolean;
  /** Whether this command needs a camera from the config (onvif) or can run on --input too. */
  needsCamera: boolean;
}

export function buildContext(opts: ContextOptions): Context {
  let config: CameraConfig | null = null;
  // --input alone needs no config file at all (handy for testing against local files).
  if (opts.input === undefined || opts.needsCamera || opts.cameras.length > 0) {
    config = loadCameraConfig(opts.config);
  }
  const secrets = config ? configSecrets(config) : [];
  const hosts = config ? config.cameras.map((c) => c.host) : [];
  const scrub = makeScrubber(secrets, hosts);

  let targets: Target[];
  if (opts.input !== undefined && !opts.needsCamera) {
    const input = opts.input;
    targets = [{ id: "input", camera: null, url: () => input }];
  } else {
    if (!config) throw new UsageError("no camera config");
    const all = config.cameras;
    const chosen =
      opts.cameras.length === 0
        ? all
        : opts.cameras.map((id) => {
            const cam = all.find((c) => c.id === id);
            if (!cam) {
              throw new UsageError(
                `unknown camera "${id}"; configured: ${all.map((c) => c.id).join(", ")}`,
              );
            }
            return cam;
          });
    targets = chosen.map((cam) => ({ id: cam.id, camera: cam, url: (k) => rtspUrl(cam, k) }));
  }

  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, scrub.fixture(value), { mode: 0o644 });
    return relative(REPO_ROOT, file);
  };

  return {
    targets,
    dryRun: opts.dryRun,
    scrub,
    log: (msg) => console.log(scrub.text(msg)),
    warn: (msg) => console.error(scrub.text(`warning: ${msg}`)),
    writeFixture: (name, value, dir = DEFAULT_FIXTURES_DIR) => write(join(dir, name), value),
    writeOut: (name, value) => write(join(OUT_DIR, name), value),
  };
}

/** Shell-quoted command line for --dry-run and logs; the caller still redacts it. */
export function commandLine(cmd: string, args: readonly string[]): string {
  return [cmd, ...args].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a}'`)).join(" ");
}

export function hostInfo(tools: Record<string, string | null>) {
  let gitSha: string | null = null;
  try {
    gitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    gitSha = null;
  }
  return {
    git_sha: gitSha,
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? null,
    node: process.version,
    ...tools,
  };
}

export const timestamp = () => new Date().toISOString().replace(/[:.]/g, "-");

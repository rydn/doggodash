import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DbHandle, migrateWithBackup, openDb } from "@doggodash/db";
import {
  type CameraConfig,
  parseCameraConfig,
  parseServerConfig,
  type ServerConfig,
  serverDataPaths,
} from "@doggodash/shared";
import pino from "pino";
import { SettingsStore } from "../src/config.js";
import { EventBus } from "../src/http/events.js";
import type { Logger } from "../src/log.js";
import { Scheduler } from "../src/scheduler.js";
import { Secrets } from "../src/secrets.js";
import { type Areas, type Core, createAreas, type Services } from "../src/services.js";

export const silentLogger = (): Logger => pino({ level: "silent" });

/** A temp directory removed by the returned cleanup function. */
export function tempDir(prefix = "dd-server-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const TEST_CAMERAS_YAML = `version: 1
cameras:
  - id: fake-1
    name: Fake 1
    host: 127.0.0.1
    rtsp: { port: 18554, username: devuser, password: devpass-secret, main_path: fake-1-main, sub_path: fake-1-sub }
    onvif: { port: 12020 }
  - id: fake-2
    name: Fake 2
    host: 127.0.0.1
    rtsp: { port: 18554, username: devuser, password: devpass-secret, main_path: fake-2-main, sub_path: fake-2-sub }
    onvif: { port: 12021 }
`;

export function testServerYaml(dataDir: string, extra = ""): string {
  return `version: 1
data_dir: ${dataDir}
recordings:
  dir: ${dataDir}/recordings
http:
  host: 127.0.0.1
  port: 18080
  allowed_clients: [loopback]
  public_origins: ["http://127.0.0.1:5173"]
go2rtc:
  api_port: 21984
  rtsp_port: 28554
  webrtc_listen: "127.0.0.1:28555"
ffmpeg: { ffmpeg: ffmpeg, ffprobe: ffprobe }
log_level: silent
${extra}`;
}

export function testConfigs(
  dataDir: string,
  extraServerYaml = "",
): {
  config: ServerConfig;
  cameras: CameraConfig;
} {
  return {
    config: parseServerConfig(testServerYaml(dataDir, extraServerYaml), { baseDir: dataDir }),
    cameras: parseCameraConfig(TEST_CAMERAS_YAML),
  };
}

export function memoryDb(): DbHandle {
  const db = openDb(":memory:");
  migrateWithBackup(db, tmpdir());
  return db;
}

/** Core + stub areas over an in-memory database (no files written except under dataDir). */
export function testServices(
  dataDir: string,
  options: { extraServerYaml?: string; areas?: (core: Core) => Partial<Areas> } = {},
): Services {
  const { config, cameras } = testConfigs(dataDir, options.extraServerYaml);
  const db = memoryDb();
  const log = silentLogger();
  const clock = { now: () => Date.now() };
  const core: Core = {
    config,
    cameras,
    paths: serverDataPaths(config),
    db,
    log,
    secrets: new Secrets(),
    events: new EventBus(),
    scheduler: new Scheduler({ log, clock }),
    // Deterministic on every host: the default caption provider is "off" (vlm/platform.ts).
    settings: new SettingsStore(db, config, clock, { localSupported: false }),
    clock,
  };
  return { ...core, ...createAreas(core), ...options.areas?.(core) };
}

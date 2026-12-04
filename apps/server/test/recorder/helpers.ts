import { mkdirSync } from "node:fs";
import { serverDataPaths } from "@doggodash/shared";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { SettingsStore } from "../../src/config.js";
import { createGo2rtc } from "../../src/go2rtc/index.js";
import { EventBus } from "../../src/http/events.js";
import type { NotifyInput, NotifyService } from "../../src/notify/index.js";
import { Scheduler } from "../../src/scheduler.js";
import { Secrets } from "../../src/secrets.js";
import type { Core } from "../../src/services.js";
import { memoryDb, silentLogger, testConfigs } from "../helpers.js";

export interface RecordingsOverrides {
  segment_seconds?: number;
  require_mount?: string | null;
  dir?: string;
}

/** Core over an in-memory DB with fake-1/fake-2 reconciled, plus a notify that records calls. */
export function recorderCore(dataDir: string, recordings: RecordingsOverrides = {}) {
  const base = testConfigs(dataDir);
  const config = {
    ...base.config,
    recordings: { ...base.config.recordings, ...recordings },
  };
  const db = memoryDb();
  const log = silentLogger();
  const clock = { now: () => Date.now() };
  const paths = serverDataPaths(config);
  mkdirSync(paths.runDir, { recursive: true });
  reconcileCameras(db.db, base.cameras, clock.now());
  const core: Core = {
    config,
    cameras: base.cameras,
    paths,
    db,
    log,
    secrets: new Secrets(),
    events: new EventBus(),
    scheduler: new Scheduler({ log, clock }),
    settings: new SettingsStore(db, config, clock),
    clock,
  };
  const notified: NotifyInput[] = [];
  const notify: NotifyService = {
    name: "notify",
    start: async () => {},
    stop: async () => {},
    status: () => ({ name: "notify", state: "running", detail: null }),
    notify: async (input) => {
      notified.push(input);
    },
    sendTest: async () => {},
  };
  const deps = { ...core, go2rtc: createGo2rtc(core), notify };
  return { core, deps, notified };
}

export async function waitFor<T>(
  fn: () => T | undefined | null | false,
  timeoutMs: number,
  what: string,
  stepMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

// Core wiring for the stats service and alert tests: a seeded stats database, a fake clock, a
// real notify outbox (ntfy "configured" with a fake fetch and never started, so rows stay pending)
// and the stats time zone of the fixture.
import type { DbHandle } from "@doggodash/db";
import { serverDataPaths } from "@doggodash/shared";
import { SettingsStore } from "../../src/config.js";
import { EventBus } from "../../src/http/events.js";
import { createNotify, type NotifyOutbox } from "../../src/notify/index.js";
import { Scheduler } from "../../src/scheduler.js";
import { Secrets } from "../../src/secrets.js";
import type { Core } from "../../src/services.js";
import { silentLogger, testConfigs } from "../helpers.js";
import { TZ } from "./fixture.js";

export interface StatsCore extends Core {
  clock: { now(): number; set(ms: number): void; advance(ms: number): void };
  notify: NotifyOutbox;
  /** Fetch calls the notify outbox made (it is never started, so normally none). */
  fetched: string[];
}

export function statsCore(handle: DbHandle, nowMs: number, dataDir = "/tmp/dd-stats-unused") {
  let t = nowMs;
  const clock = {
    now: () => t,
    set(ms: number) {
      t = ms;
    },
    advance(ms: number) {
      t += ms;
    },
  };
  const { config, cameras } = testConfigs(
    dataDir,
    `notify:\n  ntfy_url: http://ntfy.test\n  ntfy_topic: dd-test\nstats:\n  timezone: ${TZ}\n`,
  );
  const log = silentLogger();
  const core: Core = {
    config,
    cameras,
    paths: serverDataPaths(config),
    db: handle,
    log,
    secrets: new Secrets(),
    events: new EventBus(),
    scheduler: new Scheduler({ log, clock }),
    settings: new SettingsStore(handle, config, clock),
    clock,
  };
  const fetched: string[] = [];
  const notify = createNotify(core, {
    fetch: async (url) => {
      fetched.push(url);
      return new Response("{}", { status: 200 });
    },
    env: {},
  });
  return { ...core, clock, notify, fetched } satisfies StatsCore;
}

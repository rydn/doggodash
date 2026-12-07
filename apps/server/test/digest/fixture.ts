// Shared rows and a DigestService over the summaries fixture: "fake-1"/"fake-2" cameras, "Dog A"
// and "Dog B", rollup_day rows written directly, a fake caption provider and a notify spy.
import {
  CAMERA_KEY_ALL,
  type DbHandle,
  DOG_KEY_HOUSEHOLD,
  notifications,
  rollupDay,
} from "@doggodash/db";
import type { Settings, VlmSettings } from "@doggodash/shared";
import { vi } from "vitest";
import { createDigest, type DigestService } from "../../src/digest/index.js";
import type { NotifyInput } from "../../src/notify/index.js";
import { Scheduler } from "../../src/scheduler.js";
import { dayBounds } from "../../src/stats/time.js";
import { silentLogger } from "../helpers.js";
import { insertDogs } from "../stats/fixture.js";
import { type Fixture, openFixture } from "../summaries/fixture.js";

export { DAY, HOUR, MIN, NOW } from "../summaries/fixture.js";
export const TZ = "UTC";
/** NOW is 2026-12-07 12:00 UTC. */
export const TODAY = "2026-12-07";
export const YESTERDAY = "2026-12-06";

export interface DigestFixture extends Fixture {
  dogA: number;
  dogB: number;
  settings: Settings;
  now: number;
  prose: ReturnType<typeof vi.fn<(input: string, signal: AbortSignal) => Promise<ProseResult>>>;
  notified: NotifyInput[];
  service: DigestService;
  /** A new service over the same database (a restart). */
  restart(): DigestService;
  setVlm(patch: Partial<VlmSettings>): void;
}

export interface ProseResult {
  text: string;
  model: string;
  usage: null;
  bytesSent: number;
  provider: "local" | "gemini";
}

export function openDigestFixture(now: number): DigestFixture {
  const base = openFixture();
  const { dogA, dogB } = insertDogs(base.handle.db);
  const f = {
    ...base,
    dogA,
    dogB,
    settings: base.base,
    now,
    notified: [] as NotifyInput[],
    prose: vi.fn<(input: string, signal: AbortSignal) => Promise<ProseResult>>(async () => ({
      text: "A calm day.",
      model: "test-vlm",
      usage: null,
      bytesSent: 0,
      provider: "local" as const,
    })),
  } as DigestFixture;
  const make = () =>
    createDigest({
      db: f.handle,
      clock: { now: () => f.now },
      log: silentLogger(),
      scheduler: new Scheduler({ log: silentLogger() }),
      settings: { get: () => f.settings },
      stats: { timezone: () => TZ },
      notify: {
        async notify(input) {
          f.notified.push(input);
          // Stored like the real outbox does (the restart check reads the table).
          f.handle.db
            .insert(notifications)
            .values({
              tsMs: f.now,
              kind: input.kind,
              cameraId: input.cameraId ?? null,
              title: input.title,
              body: input.body,
              priority: input.priority ?? 3,
              dedupeKey: input.dedupeKey ?? null,
              attempts: 0,
            })
            .run();
        },
      },
      vlm: {
        prose: (input, signal) => f.prose(input, signal),
        vlmSettings: () => f.settings.vlm,
      },
    });
  f.service = make();
  f.restart = make;
  f.setVlm = (patch) => {
    f.settings = { ...f.settings, vlm: { ...f.settings.vlm, ...patch } };
  };
  return f;
}

/** A rollup_day row of every camera ("*"). */
export function putDay(
  handle: DbHandle,
  day: string,
  dogKey: number,
  values: Partial<typeof rollupDay.$inferInsert> = {},
): void {
  handle.db
    .insert(rollupDay)
    .values({
      day,
      cameraKey: CAMERA_KEY_ALL,
      dogKey,
      builtMs: dayBounds(day, TZ).startMs + 60_000,
      ...values,
    })
    .run();
}

/** A fully analysed household day (good quality). */
export function putHousehold(
  handle: DbHandle,
  day: string,
  values: Partial<typeof rollupDay.$inferInsert> = {},
): void {
  const len = dayBounds(day, TZ).lengthMs;
  putDay(handle, day, DOG_KEY_HOUSEHOLD, {
    expectedMs: len,
    onlineMs: len,
    analysedMs: len,
    listeningMs: len,
    ...values,
  });
}

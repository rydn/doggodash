// Daily digest area (docs/summaries-design.md 3.3 and 8.6): builds the digest of a local day for
// GET /api/summaries/digest, and runs the evening task. The task runs every minute; once the
// stats-timezone hour reaches stats.digestHour it sends the day's digest as one notification
// (notify.dailyDigest, off by default; deduped per day and rate-limited through the notify
// module), makes today's prose when vlm.digestProse is on, and prunes old prose.
//
// The notification body is the deterministic text (headline + lines), never the prose.
import { type DbHandle, notifications } from "@doggodash/db";
import { captionsOn, type Digest } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import type { SettingsStore } from "../config.js";
import type { Logger } from "../log.js";
import type { NotifyService } from "../notify/index.js";
import type { Clock, ScheduledTask, Scheduler } from "../scheduler.js";
import type { Component, ComponentState } from "../services.js";
import { type DayKey, localDayOf, localHourIndex } from "../stats/time.js";
import type { StatsService } from "../stats/types.js";
import type { VlmService } from "../vlm/index.js";
import { allDogNames, type BuiltDigest, buildDigest } from "./build.js";
import { DigestProseMaker } from "./prose.js";

export { type BuiltDigest, buildDigest, type DigestContext } from "./build.js";
export { DigestProseMaker } from "./prose.js";
export { type DigestFacts, type DigestNames, type DigestText, digestText } from "./text.js";

/** The evening task's period. */
export const EVENING_TICK_MS = 60_000;
/** Dedupe and rate-limit window of the evening notification. */
export const DIGEST_NOTIFY_WINDOW_MS = 20 * 60 * 60_000;
/** ntfy bodies of the digest are cut to this length. */
export const DIGEST_BODY_MAX = 2000;

export interface DigestDeps {
  db: DbHandle;
  clock: Clock;
  log: Logger;
  scheduler: Scheduler;
  settings: Pick<SettingsStore, "get">;
  stats: Pick<StatsService, "timezone">;
  notify: Pick<NotifyService, "notify">;
  vlm: Pick<VlmService, "prose" | "vlmSettings">;
}

export interface DigestService extends Component {
  /** GET /api/summaries/digest: the digest of `day` (default today, stats timezone). */
  digest(day?: DayKey): Promise<Digest>;
  /** One pass of the evening task (the timer calls it every minute; tests call it directly). */
  evening(): Promise<void>;
}

/** The notification body: headline and lines, at most DIGEST_BODY_MAX characters. */
export function digestBody(digest: Pick<Digest, "headline" | "lines">): string {
  const body = [digest.headline, ...digest.lines].join("\n");
  return body.length <= DIGEST_BODY_MAX ? body : `${body.slice(0, DIGEST_BODY_MAX - 1)}…`;
}

export const digestDedupeKey = (day: DayKey) => `digest:${day}`;

export function createDigest(deps: DigestDeps): DigestService {
  const log = deps.log.child({ area: "digest" });
  const prose = new DigestProseMaker({
    handle: deps.db,
    log,
    vlm: deps.vlm,
    allDogNames: () => allDogNames(deps.db),
  });
  let state: ComponentState = "stopped";
  let task: ScheduledTask | null = null;
  /** The last day the evening notification was handled (stored or found already stored). */
  let notifiedDay: DayKey | null = null;
  let prunedDay: DayKey | null = null;
  /** The last day the evening task asked for today's prose. */
  let proseDay: DayKey | null = null;

  const build = (day: DayKey): Promise<BuiltDigest> => {
    const timezone = deps.stats.timezone();
    return buildDigest(
      deps.db,
      { settings: deps.settings.get(), nowMs: deps.clock.now(), timezone },
      day,
    );
  };

  const alreadyNotified = (day: DayKey) =>
    deps.db.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.dedupeKey, digestDedupeKey(day)))
      .limit(1)
      .get() !== undefined;

  async function evening(): Promise<void> {
    const tz = deps.stats.timezone();
    const now = deps.clock.now();
    const today = localDayOf(now, tz);
    if (prunedDay !== today) {
      prunedDay = today;
      const pruned = prose.prune(today);
      if (pruned > 0) log.info({ pruned }, "pruned digest prose");
    }
    const settings = deps.settings.get();
    if (localHourIndex(now, tz) < settings.stats.digestHour) return;
    const vlm = deps.vlm.vlmSettings();
    const wantNotify =
      settings.notify.dailyDigest && notifiedDay !== today && !alreadyNotified(today);
    const wantProse = vlm.digestProse && captionsOn(vlm) && proseDay !== today;
    if (!wantNotify && !wantProse) return;
    const built = await build(today);
    if (wantNotify) {
      notifiedDay = today;
      await deps.notify.notify({
        kind: "daily_digest",
        cameraId: null,
        title: "Today in brief",
        body: digestBody(built.digest),
        priority: 2,
        dedupeKey: digestDedupeKey(today),
        dedupeWindowMs: DIGEST_NOTIFY_WINDOW_MS,
        rateLimit: { max: 1, windowMs: DIGEST_NOTIFY_WINDOW_MS },
      });
    }
    if (wantProse) {
      proseDay = today;
      await prose.ensure(built, today);
    }
  }

  return {
    name: "digest",
    async start() {
      task = deps.scheduler.every("digest.evening", EVENING_TICK_MS, evening);
      state = "running";
    },
    async stop() {
      task?.cancel();
      task = null;
      await prose.stop();
      state = "stopped";
    },
    status: () => ({ name: "digest", state, detail: null }),
    async digest(day) {
      const today = localDayOf(deps.clock.now(), deps.stats.timezone());
      const built = await build(day ?? today);
      // Closed day: start the prose on first request but never wait for it (the Home card must not
      // stall): the facts go out now with prose null, and the stored prose shows on a later read
      // (the web asks again on caption.updated, stats.updated or once after about 10 s).
      // ensure() never throws and dedupes calls in flight; stop() waits for it.
      if (built.digest.day < today) void prose.ensure(built, today);
      return { ...built.digest, prose: prose.current(built) };
    },
    evening,
  };
}

// ntfy rules of the statistics area (phase 5 design-6) on the existing notify outbox:
// R1 long bark bout (one alert per continuation chain), R2 unknown animal (fresh tracks only,
// never inside a held-out span), R3 anomalies (barking tonight / today so far, and a day summary
// after the nightly rebuild). R4 camera offline lives in health. Bodies carry camera names, local
// times, durations and dog names (user data read at runtime, never logged): no hosts or URLs.
import {
  barkEpisodes,
  cameras,
  type DbHandle,
  DOG_KEY_HOUSEHOLD,
  dogs,
  notifications,
  rollupDay,
  trackIdentities,
  tracks,
} from "@doggodash/db";
import type { NotificationKind, StatsSettings } from "@doggodash/shared";
import { and, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { heldOutAt } from "../identity/queries.js";
import type { Logger } from "../log.js";
import type { NotifyInput } from "../notify/index.js";
import { formatDuration } from "../notify/policy.js";
import type { Clock } from "../scheduler.js";
import {
  type BaselineFlag,
  type BaselineMetric,
  evaluateBaselines,
  FLOOR_ABS,
  type HistoryDay,
} from "./baselines.js";
import { trackDogKey } from "./sources.js";
import {
  addDays,
  type DayKey,
  HOUR_MS,
  isNightHour,
  localDayOf,
  localParts,
  MINUTE_MS,
  periodOf,
} from "./time.js";
import { HORIZON_FLAG } from "./types.js";

/** The notification kinds this module sends (alertsSent24h counts them). */
export const STATS_ALERT_KINDS: readonly NotificationKind[] = [
  "long_bark",
  "unknown_animal",
  "stats_anomaly",
];

/** R1: only bouts whose chain started this recently are considered. */
export const LONG_BARK_LOOKBACK_MS = 6 * HOUR_MS;
/** R2: tracks older than this never alert (re-identification after a gallery rebuild). */
export const UNKNOWN_ANIMAL_MAX_AGE_MS = 30 * MINUTE_MS;
/** R2: embeddings an 'unknown' dog needs before it can alert. */
export const UNKNOWN_MIN_EMBEDDINGS = 3;
/** R3a: a rollup_day row older than this is rebuilt before the bark watch reads it. */
export const BARK_WATCH_FRESH_MS = 10 * MINUTE_MS;
/** R3b: at most this many flagged metrics in one day summary. */
export const DAY_SUMMARY_MAX_LINES = 5;
/** Priority inside the quiet hours: ntfy delivers without sound. */
export const QUIET_PRIORITY = 2;

const DAY_WINDOW_MS = 24 * HOUR_MS;
const RATE_WINDOW_MS = HOUR_MS;
/** A continuation chain is never followed further than this (guards a corrupt cycle). */
const MAX_CHAIN = 64;

export interface AlertsDeps {
  db: DbHandle;
  notify: { notify(input: NotifyInput): Promise<void> };
  settings: { get(): { stats: StatsSettings } };
  clock: Clock;
  log: Logger;
  timezone: string;
  /** Rebuilds the rollup_day rows of these days (the bark watch reads fresh hourly arrays). */
  refreshDays?: (days: DayKey[]) => void;
}

export interface Alerts {
  /** R1: one pass over the open and recent bark bouts. Returns the alerts stored. */
  longBarkTick(): Promise<number>;
  /** R2: a track's identity changed or it ended. Returns whether an alert was stored. */
  onTrack(trackId: number): Promise<boolean>;
  /** R3a: barking tonight / today so far against the baselines. Returns the alerts stored. */
  barkWatch(): Promise<number>;
  /** R3b: the summary of a finished day (after the nightly rebuild). */
  evaluateDay(day: DayKey): Promise<boolean>;
  /** Alerts of this module sent in the last 24 h. */
  sent24h(): number;
}

type Rule = Pick<NotifyInput, "kind" | "title" | "body" | "dedupeKey" | "cameraId"> & {
  dedupeKey: string;
  dedupeWindowMs: number;
  priority: number;
};

interface DayRow {
  day: DayKey;
  cameraKey: string;
  dogKey: number;
  visibleMs: number;
  activeMs: number;
  restingMs: number;
  togetherMs: number;
  expectedMs: number;
  analysedMs: number;
  listeningMs: number;
  horizonFlags: number;
  builtMs: number;
  hourlyBarkMs: number[] | null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** One stretch of local wall hours [fromHour, toHour) on day D + dayOffset. */
interface HourSpan {
  dayOffset: number;
  fromHour: number;
  toHour: number;
}

/** The R3a window at `nowMs`: tonight so far or today so far, in completed wall hours. */
export function barkWatchWindow(
  nowMs: number,
  tz: string,
  night: { startHour: number; endHour: number },
): { day: DayKey; label: "tonight" | "today"; startHour: number; spans: HourSpan[] } | null {
  const { hour } = localParts(nowMs, tz);
  const period = periodOf(nowMs, tz, night);
  if (period.period === "night") {
    const today = localDayOf(nowMs, tz);
    const spans: HourSpan[] =
      period.day === today
        ? [{ dayOffset: 0, fromHour: night.startHour, toHour: hour }]
        : [
            { dayOffset: 0, fromHour: night.startHour, toHour: 24 },
            { dayOffset: 1, fromHour: 0, toHour: hour },
          ];
    const hours = spans.reduce((n, s) => n + Math.max(0, s.toHour - s.fromHour), 0);
    if (hours < 1) return null;
    return { day: period.day, label: "tonight", startHour: night.startHour, spans };
  }
  if (hour < 3) return null;
  return {
    day: localDayOf(nowMs, tz),
    label: "today",
    startHour: 0,
    spans: [{ dayOffset: 0, fromHour: 0, toHour: hour }],
  };
}

/**
 * The bark hourly array of a stored rollup_day row. A row with NULL hourly is a day (so far)
 * without activity or barking: 24 zeros, not "no data" (a missing row is the caller's null).
 * Only an unreadable array gives null.
 */
export function parseHourlyBark(json: string | null): number[] | null {
  if (json === null) return new Array<number>(24).fill(0);
  try {
    const v = (JSON.parse(json) as { barkMs?: unknown }).barkMs;
    return Array.isArray(v) && v.length === 24 ? v.map((x) => Number(x) || 0) : null;
  } catch {
    return null;
  }
}

export function createAlerts(deps: AlertsDeps): Alerts {
  const { db } = deps.db;
  const tz = deps.timezone;
  const log = deps.log.child({ area: "stats.alerts" });
  /** Dedupe keys already stored (a rule is not re-stored as a skipped duplicate every tick). */
  const stored = new Map<string, number>();

  const cfg = () => deps.settings.get().stats;

  const clock = (ms: number) => {
    const p = localParts(ms, tz);
    return `${pad2(p.hour)}:${pad2(p.minute)}`;
  };

  const priorityAt = (ms: number, normal: number): number => {
    const quiet = cfg().alerts.quietHours;
    if (quiet === null) return normal;
    return isNightHour(localParts(ms, tz).hour, quiet) ? Math.min(normal, QUIET_PRIORITY) : normal;
  };

  const cameraName = (id: string): string =>
    db.select({ name: cameras.name }).from(cameras).where(eq(cameras.id, id)).get()?.name ?? id;

  const dogName = (id: number): string | null =>
    db.select({ name: dogs.name }).from(dogs).where(eq(dogs.id, id)).get()?.name ?? null;

  /** Whether the key was stored within its window (in memory first, then the outbox). */
  function alreadyStored(key: string, windowMs: number, now: number): boolean {
    const at = stored.get(key);
    if (at !== undefined && at >= now - windowMs) return true;
    const row = db
      .select({ tsMs: notifications.tsMs })
      .from(notifications)
      .where(and(eq(notifications.dedupeKey, key), gte(notifications.tsMs, now - windowMs)))
      .limit(1)
      .get();
    if (row) stored.set(key, row.tsMs);
    return row !== undefined;
  }

  async function fire(rule: Rule): Promise<boolean> {
    const now = deps.clock.now();
    if (alreadyStored(rule.dedupeKey, rule.dedupeWindowMs, now)) return false;
    // Keep the map small: forget keys whose window has passed.
    for (const [key, at] of stored) if (at < now - DAY_WINDOW_MS) stored.delete(key);
    stored.set(rule.dedupeKey, now);
    await deps.notify.notify({
      ...rule,
      rateLimit: { max: cfg().alerts.maxPerHour, windowMs: RATE_WINDOW_MS },
    });
    log.info({ kind: rule.kind, cameraId: rule.cameraId ?? null }, "statistics alert stored");
    return true;
  }

  // ------------------------------------------------------------------ R1 long bark bout

  async function longBarkTick(): Promise<number> {
    const now = deps.clock.now();
    const minMs = cfg().alerts.longBarkMinS * 1000;
    const rows = db
      .select({
        id: barkEpisodes.id,
        cameraId: barkEpisodes.cameraId,
        startMs: barkEpisodes.startMs,
        endMs: barkEpisodes.endMs,
        continuationOfId: barkEpisodes.continuationOfId,
        attribution: barkEpisodes.attribution,
        trackId: barkEpisodes.trackId,
      })
      .from(barkEpisodes)
      .where(
        and(
          // A chain member may start up to the lookback after its root; the root is checked below.
          gte(barkEpisodes.startMs, now - 2 * LONG_BARK_LOOKBACK_MS),
          isNull(barkEpisodes.duplicateOfId),
          ne(barkEpisodes.review, "rejected"),
        ),
      )
      .all();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const rootOf = (id: number): number | null => {
      let cur = byId.get(id);
      for (let i = 0; cur !== undefined && i < MAX_CHAIN; i++) {
        if (cur.continuationOfId === null) return cur.id;
        cur = byId.get(cur.continuationOfId);
      }
      return null; // the root is older than the window, a duplicate, rejected, or a cycle
    };
    const chains = new Map<number, typeof rows>();
    for (const r of rows) {
      const root = rootOf(r.id);
      if (root === null) continue;
      const list = chains.get(root) ?? [];
      list.push(r);
      chains.set(root, list);
    }
    let sent = 0;
    for (const [rootId, members] of chains) {
      const root = byId.get(rootId);
      if (root === undefined || root.startMs < now - LONG_BARK_LOOKBACK_MS) continue;
      const end = Math.max(...members.map((m) => m.endMs ?? now));
      const elapsed = Math.min(end, now) - root.startMs;
      if (elapsed < minMs) continue;
      const key = `long_bark:${rootId}`;
      if (alreadyStored(key, DAY_WINDOW_MS, now)) continue;
      let who = "";
      for (const m of members) {
        if (m.trackId === null || (m.attribution !== "visible" && m.attribution !== "other_camera"))
          continue;
        // Blind rule: a held-out track gives -2 and therefore no name.
        const dogKey = trackDogKey(db, m.trackId);
        const name = dogKey !== null && dogKey > 0 ? dogName(dogKey) : null;
        if (name !== null) {
          who = ` (${name})`;
          break;
        }
      }
      const open = members.some((m) => m.endMs === null);
      const body =
        `${open ? "Barking for" : "Barked for"} ${formatDuration(elapsed)} on ` +
        `${cameraName(root.cameraId)} (since ${clock(root.startMs)})${who}.`;
      if (
        await fire({
          kind: "long_bark",
          cameraId: root.cameraId,
          title: "Long barking",
          body,
          dedupeKey: key,
          dedupeWindowMs: DAY_WINDOW_MS,
          priority: priorityAt(now, 4),
        })
      ) {
        sent++;
      }
    }
    return sent;
  }

  // ------------------------------------------------------------------ R2 unknown animal

  async function onTrack(trackId: number): Promise<boolean> {
    const now = deps.clock.now();
    const alerts = cfg().alerts;
    const row = db
      .select({
        cameraId: tracks.cameraId,
        class: tracks.class,
        startMs: tracks.startMs,
        endMs: tracks.endMs,
        lastSeenMs: tracks.lastSeenMs,
        status: trackIdentities.effectiveStatus,
        embeddings: trackIdentities.embeddings,
        heldOut: sql<number>`${heldOutAt(tracks.cameraId, tracks.startMs)}`,
      })
      .from(tracks)
      .leftJoin(trackIdentities, eq(trackIdentities.trackId, tracks.id))
      .where(eq(tracks.id, trackId))
      .get();
    if (row === undefined) return false;
    // Never on re-identification of old tracks, never inside a held-out span (rule P4).
    if (row.startMs < now - UNKNOWN_ANIMAL_MAX_AGE_MS || Number(row.heldOut) === 1) return false;
    let kind: (typeof alerts.unknownAnimalKinds)[number] | null = null;
    if (row.status === "dog") kind = null;
    else if (row.status === "not_ours") kind = "not_ours";
    else if (row.class === "cat") kind = "cat";
    else if (row.class === "bird") kind = "bird";
    else if (
      row.class === "dog" &&
      row.status === "unknown" &&
      (row.embeddings ?? 0) >= UNKNOWN_MIN_EMBEDDINGS
    ) {
      kind = "unknown";
    }
    if (kind === null || !alerts.unknownAnimalKinds.includes(kind)) return false;
    const durationMs = (row.endMs ?? row.lastSeenMs) - row.startMs;
    if (durationMs < alerts.unknownAnimalMinS * 1000) return false;
    const what = {
      not_ours: "A dog that is not yours",
      cat: "A cat",
      unknown: "An unrecognised dog",
      bird: "A bird",
    }[kind];
    return fire({
      kind: "unknown_animal",
      cameraId: row.cameraId,
      title: kind === "not_ours" || kind === "unknown" ? "Unknown dog" : "Animal seen",
      body: `${what} on ${cameraName(row.cameraId)} at ${clock(row.startMs)} (${formatDuration(durationMs)}).`,
      dedupeKey: `unknown_animal:${row.cameraId}:${kind}`,
      dedupeWindowMs: 30 * MINUTE_MS,
      priority: priorityAt(now, 3),
    });
  }

  // ------------------------------------------------------------------ R3 anomalies

  function dayRows(fromDay: DayKey, toDay: DayKey, where: ReturnType<typeof and>): DayRow[] {
    return db
      .select({
        day: rollupDay.day,
        cameraKey: rollupDay.cameraKey,
        dogKey: rollupDay.dogKey,
        visibleMs: rollupDay.visibleMs,
        activeMs: rollupDay.activeMs,
        restingMs: rollupDay.restingMs,
        togetherMs: rollupDay.togetherMs,
        expectedMs: rollupDay.expectedMs,
        analysedMs: rollupDay.analysedMs,
        listeningMs: rollupDay.listeningMs,
        horizonFlags: rollupDay.horizonFlags,
        builtMs: rollupDay.builtMs,
        hourly: rollupDay.hourly,
      })
      .from(rollupDay)
      .where(and(gte(rollupDay.day, fromDay), lt(rollupDay.day, addDays(toDay, 1)), where))
      .all()
      .map(({ hourly, ...r }) => ({ ...r, hourlyBarkMs: parseHourlyBark(hourly) }));
  }

  const share = (part: number, whole: number): number | null =>
    whole > 0 ? Math.min(1, part / whole) : null;

  async function barkWatch(): Promise<number> {
    const now = deps.clock.now();
    const { night, anomaly } = cfg();
    const w = barkWatchWindow(now, tz, night);
    if (w === null) return 0;
    const lastDay = addDays(w.day, Math.max(...w.spans.map((s) => s.dayOffset)));
    // The current day's rows are rebuilt every 10 min; make sure the alert reads a fresh one.
    if (deps.refreshDays) {
      const stale = w.spans
        .map((s) => addDays(w.day, s.dayOffset))
        .filter((day) => {
          const built = db
            .select({ builtMs: rollupDay.builtMs })
            .from(rollupDay)
            .where(
              and(
                eq(rollupDay.day, day),
                eq(rollupDay.cameraKey, "*"),
                eq(rollupDay.dogKey, DOG_KEY_HOUSEHOLD),
              ),
            )
            .get();
          return built === undefined || built.builtMs < now - BARK_WATCH_FRESH_MS;
        });
      if (stale.length > 0) deps.refreshDays(stale);
    }
    const rows = dayRows(addDays(w.day, -28), lastDay, eq(rollupDay.dogKey, DOG_KEY_HOUSEHOLD));
    const index = new Map(rows.map((r) => [`${r.cameraKey}\0${r.day}`, r]));
    const valueFor = (cameraKey: string, d: DayKey): { value: number; partial: boolean } | null => {
      let value = 0;
      let partial = false;
      for (const s of w.spans) {
        const r = index.get(`${cameraKey}\0${addDays(d, s.dayOffset)}`);
        if (r === undefined || r.hourlyBarkMs === null) return null;
        for (let h = s.fromHour; h < s.toHour; h++) value += r.hourlyBarkMs[h] ?? 0;
        partial ||= (r.horizonFlags & HORIZON_FLAG.barks) !== 0;
      }
      return { value, partial };
    };
    const subjects = [
      "*",
      ...new Set(
        rows.filter((r) => r.day === w.day && r.cameraKey !== "*").map((r) => r.cameraKey),
      ),
    ];
    let sent = 0;
    for (const cameraKey of subjects) {
      const today = valueFor(cameraKey, w.day);
      if (today === null) continue;
      const history: HistoryDay[] = [];
      for (let k = 1; k <= 28; k++) {
        const d = addDays(w.day, -k);
        const v = valueFor(cameraKey, d);
        const own = index.get(`${cameraKey}\0${d}`);
        if (v === null || own === undefined) continue;
        history.push({
          day: d,
          value: v.value,
          coverage: share(own.listeningMs, own.expectedMs),
          partial: v.partial,
        });
      }
      const flags = evaluateBaselines({
        day: w.day,
        value: today.value,
        coverage: null,
        history,
        floorAbs: FLOOR_ABS.barkMs,
        settings: anomaly,
      });
      const h = flags.headline;
      if (h.state !== "high") continue;
      const where = cameraKey === "*" ? "All cameras" : cameraName(cameraKey);
      const title =
        h.median > 0
          ? `Barking ${(today.value / h.median).toFixed(1)}x usual ${w.label}`
          : `Unusual barking ${w.label}`;
      const body =
        `${where}: ${formatDuration(today.value)} of barking since ${pad2(w.startHour)}:00 ` +
        `(usual ${formatDuration(h.median)}, ${h.window}-day median).`;
      if (
        await fire({
          kind: "stats_anomaly",
          cameraId: cameraKey === "*" ? null : cameraKey,
          title,
          body,
          dedupeKey: `anomaly:bark:${cameraKey}:${w.day}:${w.label}`,
          dedupeWindowMs: DAY_WINDOW_MS,
          priority: priorityAt(now, 3),
        })
      ) {
        sent++;
      }
    }
    return sent;
  }

  async function evaluateDay(day: DayKey): Promise<boolean> {
    const now = deps.clock.now();
    const { anomaly } = cfg();
    const rows = dayRows(addDays(day, -28), day, eq(rollupDay.cameraKey, "*"));
    const household = new Map<DayKey, DayRow>();
    const perDog = new Map<number, Map<DayKey, DayRow>>();
    for (const r of rows) {
      if (r.dogKey === DOG_KEY_HOUSEHOLD) household.set(r.day, r);
      else if (r.dogKey > 0) {
        const m = perDog.get(r.dogKey) ?? new Map<DayKey, DayRow>();
        m.set(r.day, r);
        perDog.set(r.dogKey, m);
      }
    }
    const own = household.get(day);
    if (own === undefined) return false;
    const coverageOf = (d: DayKey) => {
      const h = household.get(d);
      return h === undefined ? null : share(h.analysedMs, h.expectedMs);
    };
    const partialOf = (d: DayKey) =>
      ((household.get(d)?.horizonFlags ?? 0) & HORIZON_FLAG.activity) !== 0;

    const evaluate = (
      series: Map<DayKey, DayRow>,
      metric: BaselineMetric & keyof DayRow,
    ): { value: number; flag: BaselineFlag } => {
      const value = Number(series.get(day)?.[metric] ?? 0);
      const history: HistoryDay[] = [];
      for (let k = 1; k <= 28; k++) {
        const d = addDays(day, -k);
        // No build of that day at all. A built day without this dog's row means 0 (dog rows
        // are only stored while they hold something).
        if (!household.has(d)) continue;
        const r = series.get(d);
        history.push({
          day: d,
          value: Number(r?.[metric] ?? 0),
          coverage: coverageOf(d),
          partial: partialOf(d),
        });
      }
      const flags = evaluateBaselines({
        day,
        value,
        coverage: coverageOf(day),
        history,
        floorAbs: FLOOR_ABS[metric],
        settings: anomaly,
      });
      return { value, flag: flags.headline };
    };

    const lines: string[] = [];
    /** "Dog A active 2.4x usual (1 h 50 min)" / "Dog B rested 40% of usual (2 h)". */
    const describe = (what: string, { value, flag }: { value: number; flag: BaselineFlag }) => {
      if (flag.state === "high") {
        const ratio =
          flag.median > 0 ? `${(value / flag.median).toFixed(1)}x usual` : "far more than usual";
        lines.push(`${what} ${ratio} (${formatDuration(value)})`);
      } else if (flag.state === "low" && flag.median > 0) {
        const pct = Math.round((100 * value) / flag.median);
        lines.push(`${what} ${pct}% of usual (${formatDuration(value)})`);
      }
    };
    const flagged = (r: { value: number; flag: BaselineFlag }, states: readonly string[]) =>
      states.includes(r.flag.state) ? r : null;
    const HIGH_LOW = ["high", "low"] as const;

    for (const [dogKey, series] of [...perDog].sort((a, b) => a[0] - b[0])) {
      if (!series.has(day)) continue;
      const name = dogName(dogKey);
      if (name === null) continue;
      const active = flagged(evaluate(series, "activeMs"), HIGH_LOW);
      if (active) describe(`${name} active`, active);
      const resting = flagged(evaluate(series, "restingMs"), HIGH_LOW);
      if (resting) describe(`${name} rested`, resting);
      const visible = flagged(evaluate(series, "visibleMs"), ["low"]);
      if (visible) describe(`${name} seen`, visible);
    }
    const together = flagged(evaluate(household, "togetherMs"), HIGH_LOW);
    if (together) describe("Dogs together", together);

    if (lines.length === 0) return false;
    const label = day === addDays(localDayOf(now, tz), -1) ? "Yesterday" : day;
    const body = `${label}: ${lines.slice(0, DAY_SUMMARY_MAX_LINES).join("; ")}.`;
    return fire({
      kind: "stats_anomaly",
      cameraId: null,
      title: "Unusual day",
      body,
      dedupeKey: `anomaly:day:${day}`,
      dedupeWindowMs: DAY_WINDOW_MS,
      priority: priorityAt(now, 3),
    });
  }

  function sent24h(): number {
    const now = deps.clock.now();
    const row = db
      .select({ n: sql<number>`count(*)` })
      .from(notifications)
      .where(
        and(
          inArray(notifications.kind, [...STATS_ALERT_KINDS]),
          gte(notifications.sentMs, now - DAY_WINDOW_MS),
        ),
      )
      .get();
    return Number(row?.n ?? 0);
  }

  return { longBarkTick, onTrack, barkWatch, evaluateDay, sent24h };
}

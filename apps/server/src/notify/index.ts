// Notify (T12, design-2): an outbox in the notifications table, sent to ntfy with retries.
// Every notification is stored first (the UI lists them all) and then sent unless ntfy is not
// configured, its kind is turned off in Settings, or the same dedupe key went out less than
// 30 min ago. Bodies carry camera ids/names only, never hosts, URLs or credentials.
import { type Db, notifications } from "@doggodash/db";
import {
  type Notification,
  type NotificationKind,
  NTFY_TOKEN_ENV,
  type ServerConfig,
  systemRoutes,
} from "@doggodash/shared";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { HttpError, sendError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentState, Core, Services } from "../services.js";
import {
  buildNtfyRequest,
  clampPriority,
  describeSendError,
  type FetchLike,
  type NtfyTarget,
  publishNtfy,
} from "./ntfy.js";
import {
  DEDUPE_WINDOW_MS,
  KEEP_MS,
  kindsForToggle,
  MAX_ATTEMPTS,
  nextAttemptDueMs,
  SEND_MAX_AGE_MS,
  SKIP_DISABLED,
  SKIP_NOT_CONFIGURED,
  SKIP_RATE_LIMITED,
  skipDuplicate,
  tagsFor,
  toggleFor,
} from "./policy.js";

export type NotifyDeps = Core;

export interface NotifyInput {
  kind: NotificationKind;
  cameraId?: string | null;
  title: string;
  /** Camera id/name only: never hosts, URLs or credentials. */
  body: string;
  /** ntfy priority 1..5 (default 3). */
  priority?: number;
  /** The same key within the dedupe window is stored but not sent again. */
  dedupeKey?: string | null;
  /** How long a dedupe key is held (default 30 min). */
  dedupeWindowMs?: number;
  /**
   * At most `max` sent or pending rows of the same Settings toggle group within `windowMs`;
   * past that the row is stored but not sent (SKIP_RATE_LIMITED).
   */
  rateLimit?: { max: number; windowMs: number };
}

export interface NotifyService extends Component {
  /** Insert into the outbox (notifications table), emit notification.created, send via ntfy. */
  notify(input: NotifyInput): Promise<void>;
  /**
   * POST /api/notify/test: store a test notification and send it once, now. Throws HttpError
   * 409 ntfy_not_configured or 502 notify_failed (the row keeps retrying in the background).
   */
  sendTest(): Promise<void>;
}

/** What createNotify returns: the service plus the hooks its timers (and tests) drive. */
export interface NotifyOutbox extends NotifyService {
  /** One outbox pass: send every due row. Concurrent calls share the running pass. */
  deliverDue(): Promise<void>;
  /** Delete rows older than 90 days; returns how many were deleted. */
  prune(): number;
}

export interface NotifyOptions {
  fetch?: FetchLike;
  /** Where DOGGODASH_NTFY_TOKEN is read from (default process.env). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Outbox sweep interval (default 15 s); new rows are sent right away anyway. */
  sweepIntervalMs?: number;
  /** Per-attempt timeout (default 10 s). */
  timeoutMs?: number;
}

type Row = typeof notifications.$inferSelect;

const TITLE_MAX = 200;
const BODY_MAX = 2000;

/** The ntfy target from the server config and env, or null when ntfy is not configured. */
export function ntfyTarget(
  config: ServerConfig,
  env: Readonly<Record<string, string | undefined>>,
): NtfyTarget | null {
  const { ntfy_url: url, ntfy_topic: topic } = config.notify;
  if (url === null || topic === null) return null;
  const token = env[NTFY_TOKEN_ENV]?.trim();
  return { url, topic, token: token ? token : null };
}

/** Rows that still have to go out: fresh ones, and failed ones with attempts left. */
function pending() {
  return or(
    and(eq(notifications.attempts, 0), isNull(notifications.error)),
    and(gt(notifications.attempts, 0), lt(notifications.attempts, MAX_ATTEMPTS)),
  );
}

export function toNotification(row: Row): Notification {
  return {
    id: row.id,
    tsMs: row.tsMs,
    kind: row.kind as NotificationKind,
    cameraId: row.cameraId,
    title: row.title,
    body: row.body,
    priority: clampPriority(row.priority),
    sentMs: row.sentMs,
    attempts: row.attempts,
    error: row.error,
  };
}

/** Newest first; `before` is an exclusive id cursor. */
export function listNotifications(
  db: Db,
  query: { before?: number | undefined; limit: number },
): Notification[] {
  return db
    .select()
    .from(notifications)
    .where(query.before === undefined ? undefined : lt(notifications.id, query.before))
    .orderBy(desc(notifications.id))
    .limit(query.limit)
    .all()
    .map(toNotification);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function createNotify(deps: NotifyDeps, options: NotifyOptions = {}): NotifyOutbox {
  const log = deps.log.child({ area: "notify" });
  const { db } = deps.db;
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const target = ntfyTarget(deps.config, options.env ?? process.env);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const sweepIntervalMs = options.sweepIntervalMs ?? 15_000;

  let state: ComponentState = "stopped";
  let stopping = false;
  let tasks: ScheduledTask[] = [];
  const inFlight = new Set<number>();
  const aborts = new Set<AbortController>();
  let pass: Promise<void> | null = null;
  let again = false;

  /** Insert the row, deciding up front whether it will be sent. */
  function store(input: NotifyInput): Row {
    const now = deps.clock.now();
    const redact = (s: string) => deps.secrets.redact(s);
    const dedupeKey = input.dedupeKey ?? null;
    const dedupeWindowMs = input.dedupeWindowMs ?? DEDUPE_WINDOW_MS;
    return db.transaction((tx) => {
      let error: string | null = null;
      const toggle = toggleFor(input.kind);
      if (target === null) {
        error = SKIP_NOT_CONFIGURED;
      } else if (toggle !== null && !deps.settings.get().notify[toggle]) {
        error = SKIP_DISABLED;
      } else if (dedupeKey !== null) {
        const previous = tx
          .select({ id: notifications.id })
          .from(notifications)
          .where(
            and(
              eq(notifications.dedupeKey, dedupeKey),
              gte(notifications.tsMs, now - dedupeWindowMs),
              or(isNotNull(notifications.sentMs), pending()),
            ),
          )
          .orderBy(desc(notifications.id))
          .limit(1)
          .get();
        if (previous) error = skipDuplicate(previous.id, dedupeWindowMs);
      }
      if (error === null && input.rateLimit !== undefined) {
        const kinds = toggle === null ? [input.kind] : kindsForToggle(toggle);
        const recent = tx
          .select({ n: sql<number>`count(*)` })
          .from(notifications)
          .where(
            and(
              inArray(notifications.kind, kinds),
              gte(notifications.tsMs, now - input.rateLimit.windowMs),
              or(isNotNull(notifications.sentMs), pending()),
            ),
          )
          .get();
        if ((recent?.n ?? 0) >= input.rateLimit.max) error = SKIP_RATE_LIMITED;
      }
      return tx
        .insert(notifications)
        .values({
          tsMs: now,
          kind: input.kind,
          cameraId: input.cameraId ?? null,
          title: clip(redact(input.title), TITLE_MAX),
          body: clip(redact(input.body), BODY_MAX),
          priority: clampPriority(input.priority ?? 3),
          dedupeKey,
          sentMs: null,
          attempts: 0,
          error,
        })
        .returning()
        .get();
    });
  }

  function created(row: Row): void {
    deps.events.emit({ type: "notification.created", notification: toNotification(row) });
    log.info(
      { id: row.id, kind: row.kind, cameraId: row.cameraId, skipped: row.error },
      "notification stored",
    );
  }

  /** One send attempt; records the outcome on the row. */
  async function attempt(row: Row): Promise<boolean> {
    if (target === null) return false;
    inFlight.add(row.id);
    const controller = new AbortController();
    aborts.add(controller);
    try {
      const request = buildNtfyRequest(target, {
        title: row.title,
        body: row.body,
        priority: row.priority,
        tags: tagsFor(row.kind as NotificationKind),
      });
      try {
        await publishNtfy(
          fetchImpl,
          request,
          AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
        );
      } catch (err) {
        const attempts = row.attempts + 1;
        const reason = deps.secrets.redact(describeSendError(err));
        db.update(notifications)
          .set({ attempts, error: reason })
          .where(eq(notifications.id, row.id))
          .run();
        log.warn(
          { id: row.id, kind: row.kind, attempts, error: reason },
          attempts >= MAX_ATTEMPTS ? "notification failed, giving up" : "notification failed",
        );
        return false;
      }
      db.update(notifications)
        .set({ sentMs: deps.clock.now(), attempts: row.attempts + 1, error: null })
        .where(eq(notifications.id, row.id))
        .run();
      log.info({ id: row.id, kind: row.kind }, "notification sent");
      return true;
    } finally {
      aborts.delete(controller);
      inFlight.delete(row.id);
    }
  }

  async function runPass(): Promise<void> {
    if (target === null || stopping) return;
    const now = deps.clock.now();
    const rows = db
      .select()
      .from(notifications)
      .where(
        and(
          isNull(notifications.sentMs),
          gte(notifications.tsMs, now - SEND_MAX_AGE_MS),
          pending(),
        ),
      )
      .orderBy(asc(notifications.id))
      .limit(50)
      .all();
    for (const row of rows) {
      if (stopping) return;
      if (inFlight.has(row.id) || nextAttemptDueMs(row.tsMs, row.attempts) > now) continue;
      // ntfy is down or refusing: leave the rest for the next pass instead of hammering it.
      if (!(await attempt(row))) return;
    }
  }

  function deliverDue(): Promise<void> {
    if (pass) {
      again = true;
      return pass;
    }
    pass = (async () => {
      do {
        again = false;
        try {
          await runPass();
        } catch (err) {
          log.error({ err }, "notification outbox pass failed");
        }
      } while (again && !stopping);
    })().finally(() => {
      pass = null;
    });
    return pass;
  }

  function prune(): number {
    const cutoff = deps.clock.now() - KEEP_MS;
    return db.delete(notifications).where(lt(notifications.tsMs, cutoff)).run().changes;
  }

  return {
    name: "notify",
    async start() {
      stopping = false;
      tasks = [
        deps.scheduler.every("notify.outbox", sweepIntervalMs, deliverDue, {
          initialDelayMs: 1000,
        }),
        deps.scheduler.dailyAt("notify.prune", { hour: 4, minute: 20 }, () => {
          const deleted = prune();
          if (deleted > 0) log.info({ deleted }, "old notifications deleted");
        }),
      ];
      state = "running";
      if (target === null) log.info("ntfy is not configured: notifications are stored for the UI");
    },
    async stop() {
      stopping = true;
      for (const task of tasks) task.cancel();
      tasks = [];
      for (const controller of aborts) controller.abort();
      await pass;
      state = "stopped";
    },
    status: () => ({
      name: "notify",
      state,
      detail: state === "running" && target === null ? "ntfy not configured" : null,
    }),
    async notify(input) {
      try {
        const row = store(input);
        created(row);
        if (row.error === null && state === "running") void deliverDue();
      } catch (err) {
        log.error({ err, kind: input.kind }, "could not store notification");
      }
    },
    async sendTest() {
      const row = store({
        kind: "test",
        title: "DoggoDash test",
        body: "Test notification from DoggoDash.",
        priority: 3,
      });
      created(row);
      if (target === null) {
        throw new HttpError(
          409,
          "ntfy_not_configured",
          "ntfy is not configured (notify.ntfy_url and notify.ntfy_topic); the test was only stored",
        );
      }
      if (!(await attempt(row))) {
        const after = db.select().from(notifications).where(eq(notifications.id, row.id)).get();
        throw new HttpError(502, "notify_failed", after?.error ?? "ntfy delivery failed");
      }
    },
    deliverDue,
    prune,
  };
}

/** systemRoutes.notifications and systemRoutes.testNotification. */
export function registerNotifyRoutes(app: FastifyInstance, services: Services): void {
  registerRoute(app, systemRoutes.notifications, (request) =>
    listNotifications(services.db.db, request.query),
  );
  registerRoute(app, systemRoutes.testNotification, async (_request, reply) => {
    try {
      await services.notify.sendTest();
    } catch (err) {
      // Sent directly: the error handler hides 5xx messages, and this one (a short, redacted
      // ntfy reason) is what the user needs to see.
      if (err instanceof HttpError) return sendError(reply, err.statusCode, err.code, err.message);
      throw err;
    }
  });
}

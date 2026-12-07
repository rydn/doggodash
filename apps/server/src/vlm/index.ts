// VLM captions (docs/phase6-design.md s4): a queue of closed events (dog tracks of at least
// minEventSeconds, bark episodes) in vlm_jobs, worked one at a time by the local llama-server,
// which is started on demand and stopped after idleStopMinutes without a job. At most
// maxJobsPerHour starts per hour; deferred while the host is busy (load average above 70 % of
// the cores, or the vision daemon fell back to CPU) or while the server answers 503. Frames go
// only to 127.0.0.1. Captions are annotations: nothing here filters, hides or changes a track or
// a bark episode, and a failing VLM never touches recording, detection or barks.

import { createHash } from "node:crypto";
import { accessSync, createReadStream, constants as fsConstants, statSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { captions, vlmJobs } from "@doggodash/db";
import {
  type CaptionResult,
  mergeVlmSettings,
  type VlmBackfillBody,
  type VlmBackfillResult,
  type VlmJob,
  type VlmSettings,
  type VlmSettingsPatch,
  type VlmState,
  type VlmStatus,
  type VlmSubjectKind,
} from "@doggodash/shared";
import { and, eq } from "drizzle-orm";
import type { AnalyticsService } from "../analytics/index.js";
import { coveringSegment } from "../analytics/queries.js";
import { HttpError } from "../http/errors.js";
import type { NotifyService } from "../notify/index.js";
import { type ClipRunner, spawnFfmpeg } from "../playback/clips.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentStatus, Core } from "../services.js";
import type { BackoffOptions, SpawnFn } from "../supervisor/supervisor.js";
import type { FetchLike } from "./client.js";
import { VlmBusyError } from "./client.js";
import { extractFrames, frameTimes, trackCrop } from "./frames.js";
import { chatRequest, PROMPT_VERSION, parseAnswer } from "./prompt.js";
import {
  backfillCandidates,
  finishJob,
  insertJob,
  jobOf,
  jobStatsSince,
  latencyP50Since,
  pruneOlderThan,
  queuedCount,
  queuedJobs,
  requeueJob,
  requeueRunning,
  startedSince,
  subjectSpan,
  toCaption,
  toJob,
  trimBacklog,
  visibleCaptionOf,
} from "./queries.js";
import { LlamaServer, type ServerPhase } from "./server.js";

export { registerVlmRoutes } from "./routes.js";

export const QUEUE_CAP = 300;
export const JOB_TIMEOUT_MS = 120_000;
export const MAX_ATTEMPTS = 2;
/** A job whose attempt failed is tried again no sooner than this. */
export const RETRY_DELAY_MS = 5 * 60_000;
/** A job whose footage is not closed yet waits this long after the event's end. */
export const FOOTAGE_WAIT_MS = 15 * 60_000;
export const TICK_MS = 30_000;
export const PRUNE_MS = 6 * 60 * 60_000;
/** Defer while the 1-minute load average is above this fraction of the cores. */
export const BUSY_LOAD_FRACTION = 0.7;
/** A backfill looks at no more than this many matching events per call. */
export const BACKFILL_SCAN_MAX = 2000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export interface VlmDeps extends Core {
  notify: Pick<NotifyService, "notify">;
  analytics?: Pick<AnalyticsService, "analyticsStatus">;
}

export interface VlmOptions {
  spawn?: SpawnFn;
  fetch?: FetchLike;
  /** ffmpeg runner for the frames (tests). */
  run?: ClipRunner;
  freePort?: () => Promise<number>;
  newKey?: () => string;
  rssOf?: (pid: number) => Promise<number | null>;
  /** 1-minute load average and core count (tests). */
  loadAvg?: () => number;
  cores?: number;
  sha256Of?: (file: string) => Promise<string>;
  tickMs?: number;
  jobTimeoutMs?: number;
  startupTimeoutMs?: number;
  healthPollMs?: number;
  backoff?: Partial<BackoffOptions>;
}

export interface VlmService extends Component {
  vlmStatus(): VlmStatus;
  vlmSettings(): VlmSettings;
  /** Store the merged settings; turning it off stops the server. */
  patchSettings(patch: VlmSettingsPatch): VlmSettings;
  captionResult(kind: VlmSubjectKind, id: number): CaptionResult;
  /** Queue the subject again; 404 when it does not exist, 409 while it is still open. */
  regenerate(kind: VlmSubjectKind, id: number): VlmJob;
  /** Delete a caption (its job stays, so it is not captioned again on its own). */
  deleteCaption(id: number): boolean;
  /** Queue a closed subject if the settings say so (track.ended / bark.ended). */
  enqueue(kind: VlmSubjectKind, id: number): VlmJob | null;
  /**
   * Queue closed past events (POST /api/vlm/backfill) under the queue cap; they run under the
   * hourly limit like any job. 409 while captions are off.
   */
  backfill(body: VlmBackfillBody): VlmBackfillResult;
  /** Work the queue now; resolves when it is empty, waiting or deferred. */
  kick(): Promise<void>;
  /** The idle-stop and prune checks (the scheduler runs them; tests call them). */
  tick(): Promise<void>;
  prune(): void;
  /** The llama-server phase (tests). */
  serverPhase(): ServerPhase;
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

export function createVlm(deps: VlmDeps, options: VlmOptions = {}): VlmService {
  const { db } = deps.db;
  const cfg = deps.config.vlm;
  const log = deps.log.child({ area: "vlm" });
  const now = () => deps.clock.now();
  const run = options.run ?? spawnFfmpeg;
  const sha256Of = options.sha256Of ?? sha256File;
  const cores = options.cores ?? Math.max(1, cpus().length);
  const loadAvg = options.loadAvg ?? (() => loadavg()[0] ?? 0);
  const jobTimeoutMs = options.jobTimeoutMs ?? JOB_TIMEOUT_MS;

  const server = new LlamaServer({
    cfg,
    runDir: deps.paths.runDir,
    log,
    redact: (text) => deps.secrets.redact(text),
    now,
    ...(options.spawn ? { spawn: options.spawn } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.freePort ? { freePort: options.freePort } : {}),
    ...(options.newKey ? { newKey: options.newKey } : {}),
    ...(options.rssOf ? { rssOf: options.rssOf } : {}),
    ...(options.startupTimeoutMs !== undefined
      ? { startupTimeoutMs: options.startupTimeoutMs }
      : {}),
    ...(options.healthPollMs !== undefined ? { healthPollMs: options.healthPollMs } : {}),
    ...(options.backoff ? { backoff: options.backoff } : {}),
  });

  let started = false;
  let draining: Promise<void> | null = null;
  let again = false;
  let abort: AbortController | null = null;
  let lastWorkMs = 0;
  /** Why work is held back right now (fixed text), shown as the status reason. */
  let deferral: string | null = null;
  /** null: the files check out; otherwise a fixed reason (no paths). */
  let modelProblem: string | null = "not checked yet";
  let modelCheck: Promise<void> | null = null;
  const hashCache = new Map<string, { key: string; sha: string }>();
  let lastState: VlmState = "off";
  let sinceMs = now();
  const unsubscribe: (() => void)[] = [];
  const tasks: ScheduledTask[] = [];

  const settings = () => deps.settings.get().vlm;

  async function fileMatches(file: string, expected: string): Promise<boolean> {
    const st = statSync(file);
    const key = `${st.size}:${st.mtimeMs}`;
    const cached = hashCache.get(file);
    if (cached?.key === key) return cached.sha === expected;
    const sha = await sha256Of(file);
    hashCache.set(file, { key, sha });
    return sha === expected;
  }

  async function checkModelNow(): Promise<void> {
    let problem: string | null = null;
    try {
      if (!isExecutable(cfg.server_binary)) {
        problem = "llama-server not installed (vlm.server_binary)";
      } else if (!isFile(cfg.model)) {
        problem = "VLM model file missing (vlm.model)";
      } else if (!isFile(cfg.mmproj)) {
        problem = "VLM projector file missing (vlm.mmproj)";
      } else if (cfg.model_sha256 === null || cfg.mmproj_sha256 === null) {
        problem = "vlm.model_sha256 and vlm.mmproj_sha256 are not set";
      } else if (!(await fileMatches(cfg.model, cfg.model_sha256))) {
        problem = "VLM model sha256 mismatch (vlm.model)";
      } else if (!(await fileMatches(cfg.mmproj, cfg.mmproj_sha256))) {
        problem = "VLM projector sha256 mismatch (vlm.mmproj)";
      }
    } catch (err) {
      log.warn({ err }, "could not check the VLM files");
      problem = "VLM files could not be read";
    }
    if (problem !== modelProblem) {
      if (problem) log.warn({ reason: problem }, "VLM unavailable");
      else log.info("VLM files verified");
    }
    modelProblem = problem;
  }

  function checkModel(): Promise<void> {
    modelCheck ??= checkModelNow().finally(() => {
      modelCheck = null;
    });
    return modelCheck;
  }

  function currentState(): { state: VlmState; reason: string | null } {
    if (!settings().enabled) return { state: "off", reason: null };
    if (modelProblem !== null) return { state: "no_model", reason: modelProblem };
    switch (server.phase) {
      case "stopped":
        return { state: "idle", reason: deferral };
      case "starting":
        return { state: "starting", reason: null };
      case "ready":
        return { state: "ready", reason: deferral };
      case "backoff":
        return { state: "backoff", reason: "restarting after an exit" };
      case "failed":
        return { state: "failed", reason: "the VLM server failed to start 3 times in a row" };
    }
  }

  function noteState(): VlmState {
    const { state } = currentState();
    if (state !== lastState) {
      lastState = state;
      sinceMs = now();
    }
    return state;
  }

  // Phase changes can land after stop() (a child exiting late): only while started.
  server.on("phase", () => {
    if (started) noteState();
  });
  server.on("failed", () => {
    if (!started) return;
    noteState();
    deps.notify
      .notify({
        kind: "vlm_failed",
        title: "Auto captions stopped",
        body: "The local caption model failed to start 3 times in a row. Captions are paused; recording and detection are not affected.",
        priority: 3,
        dedupeKey: "vlm_failed",
        dedupeWindowMs: DAY_MS,
      })
      .catch((err: unknown) => log.warn({ err }, "notify failed"));
  });

  /** Host busy: load average or the vision daemon running on its CPU fallback. */
  function busyReason(): string | null {
    if (loadAvg() > BUSY_LOAD_FRACTION * cores) return "deferred: host busy";
    try {
      const ep = deps.analytics?.analyticsStatus().ep;
      if (ep && ep.active === "cpu" && ep.coreml === "failed") {
        return "deferred: detection is on its CPU fallback";
      }
    } catch {
      // analytics not available: ignore
    }
    return null;
  }

  function footageReady(job: { cameraId: string; startMs: number; endMs: number }): boolean {
    const last = frameTimes(job.startMs, job.endMs).at(-1) ?? job.endMs;
    if (coveringSegment(db, job.cameraId, last)) return true;
    return now() - job.endMs >= FOOTAGE_WAIT_MS;
  }

  function enqueue(kind: VlmSubjectKind, id: number): VlmJob | null {
    const s = settings();
    if (!started || !s.enabled) return null;
    if (kind === "track" && !s.captionTracks) return null;
    if (kind === "bark" && !s.captionBarks) return null;
    const span = subjectSpan(db, kind, id);
    if (!span) return null;
    if (kind === "track") {
      if (span.class !== "dog") return null;
      if (span.endMs - span.startMs < s.minEventSeconds * 1000) return null;
    }
    const row = insertJob(db, { kind, id, ...span }, now());
    trimBacklog(db, QUEUE_CAP, now());
    void kick();
    return row ? toJob(row) : null;
  }

  function backfill(body: VlmBackfillBody): VlmBackfillResult {
    const s = settings();
    if (!s.enabled) throw new HttpError(409, "conflict", "auto captions are off");
    const nowMs = now();
    // Never past the cap: a backfill must not push live events out of the queue (trimBacklog).
    const room = Math.max(0, QUEUE_CAP - queuedCount(db));
    const max = Math.min(body.limit, room);
    const candidates = backfillCandidates(db, {
      fromMs: body.from,
      toMs: Math.min(body.to, nowMs),
      nowMs,
      minTrackMs: s.minEventSeconds * 1000,
      tracks: s.captionTracks,
      barks: s.captionBarks,
      max: BACKFILL_SCAN_MAX,
    });
    let queued = 0;
    let noFootage = 0;
    let i = 0;
    for (; i < candidates.length && queued < max; i++) {
      const c = candidates[i] as (typeof candidates)[number];
      // Footage pruned by retention: the job could only end as skipped footage_gone after
      // counting against the hourly limit, so it is not queued.
      const first = frameTimes(c.startMs, c.endMs)[0] ?? c.startMs;
      if (!coveringSegment(db, c.cameraId, first)) {
        noFootage++;
        continue;
      }
      if (insertJob(db, c, nowMs)) queued++;
    }
    if (queued > 0 && started) void kick();
    return { queued, noFootage, remaining: candidates.length - i, queuedTotal: queuedCount(db) };
  }

  async function runJob(job: ReturnType<typeof queuedJobs>[number]): Promise<"done" | "stop"> {
    const span = subjectSpan(db, job.subjectKind, job.subjectId);
    if (!span) {
      finishJob(db, job.id, "skipped", "subject_gone", now());
      return "done";
    }
    let client: Awaited<ReturnType<LlamaServer["ensureReady"]>>;
    try {
      client = await server.ensureReady();
    } catch (err) {
      log.info({ err: (err as Error).message }, "VLM server not ready; jobs stay queued");
      noteState();
      return "stop";
    }
    const startedMs = now();
    db.update(vlmJobs)
      .set({ state: "running", attempts: job.attempts + 1, startedMs })
      .where(eq(vlmJobs.id, job.id))
      .run();
    const controller = new AbortController();
    abort = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(jobTimeoutMs)]);
    const attempts = job.attempts + 1;
    const retryOrFail = (reason: string) => {
      if (attempts >= MAX_ATTEMPTS) {
        finishJob(db, job.id, "failed", reason, now());
      } else {
        db.update(vlmJobs).set({ state: "queued", reason }).where(eq(vlmJobs.id, job.id)).run();
      }
    };
    try {
      const crop = span.trackId !== null ? trackCrop(db, span.trackId) : null;
      const { frames } = await extractFrames(
        {
          db,
          recordingsDir: deps.config.recordings.dir,
          tmpDir: deps.paths.vlmTmpDir,
          ffmpeg: deps.config.ffmpeg.ffmpeg,
          run,
          signal,
        },
        { id: job.id, cameraId: span.cameraId, startMs: span.startMs, endMs: span.endMs },
        crop,
      );
      if (frames.length === 0) {
        finishJob(db, job.id, "skipped", "footage_gone", now());
        return "done";
      }
      const answer = parseAnswer(await client.chat(chatRequest(job.subjectKind, frames), signal));
      if (!answer) {
        retryOrFail("bad_answer");
        return "done";
      }
      const finishedMs = now();
      db.transaction((tx) => {
        tx.delete(captions)
          .where(
            and(eq(captions.subjectKind, job.subjectKind), eq(captions.subjectId, job.subjectId)),
          )
          .run();
        tx.insert(captions)
          .values({
            subjectKind: job.subjectKind,
            subjectId: job.subjectId,
            cameraId: span.cameraId,
            startMs: span.startMs,
            endMs: span.endMs,
            text: answer.text,
            behaviours: JSON.stringify(answer.behaviours),
            dogsVisible: answer.dogsVisible,
            model: cfg.model_name,
            modelSha256: cfg.model_sha256 as string,
            promptVersion: PROMPT_VERSION,
            latencyMs: Math.max(0, finishedMs - startedMs),
            createdMs: finishedMs,
          })
          .run();
        tx.update(vlmJobs)
          .set({ state: "done", reason: null, finishedMs })
          .where(eq(vlmJobs.id, job.id))
          .run();
      });
      return "done";
    } catch (err) {
      if (err instanceof VlmBusyError) {
        // Not the job's fault: back in the queue as it was, try again on a later tick.
        db.update(vlmJobs)
          .set({ state: "queued", attempts: job.attempts })
          .where(eq(vlmJobs.id, job.id))
          .run();
        deferral = "deferred: the VLM server is busy";
        return "stop";
      }
      if (controller.signal.aborted) {
        db.update(vlmJobs)
          .set({ state: "queued", attempts: job.attempts })
          .where(eq(vlmJobs.id, job.id))
          .run();
        return "stop";
      }
      const timedOut = signal.aborted;
      const stderr = (err as { stderr?: unknown }).stderr;
      log.warn(
        {
          jobId: job.id,
          err: deps.secrets.redact(err instanceof Error ? err.message : String(err)),
          ...(typeof stderr === "string" ? { stderr: deps.secrets.redact(stderr) } : {}),
        },
        "VLM job failed",
      );
      retryOrFail(timedOut ? "timeout" : stderr !== undefined ? "frames_failed" : "server_error");
      return "done";
    } finally {
      if (abort === controller) abort = null;
      lastWorkMs = now();
    }
  }

  async function drain(): Promise<void> {
    do {
      again = false;
      if (!started || !settings().enabled) return;
      if (modelProblem !== null) await checkModel();
      if (modelProblem !== null) return;
      for (const job of queuedJobs(db)) {
        if (!started || !settings().enabled) return;
        if (!footageReady(job)) continue;
        if (job.attempts > 0 && job.startedMs !== null && now() - job.startedMs < RETRY_DELAY_MS) {
          continue;
        }
        if (startedSince(db, now() - HOUR_MS) >= settings().maxJobsPerHour) {
          deferral = "deferred: hourly limit reached";
          return;
        }
        const busy = busyReason();
        if (busy) {
          deferral = busy;
          return;
        }
        deferral = null;
        if ((await runJob(job)) === "stop") return;
        noteState();
      }
    } while (again && started);
  }

  function kick(): Promise<void> {
    if (draining) {
      again = true;
      return draining;
    }
    draining = drain()
      .catch((err: unknown) => log.error({ err }, "VLM queue failed"))
      .finally(() => {
        draining = null;
        if (started) noteState();
      });
    return draining;
  }

  async function tick(): Promise<void> {
    if (!started) return;
    const s = settings();
    const phase = server.phase;
    if (
      !draining &&
      phase !== "stopped" &&
      phase !== "failed" &&
      (!s.enabled || now() - lastWorkMs >= s.idleStopMinutes * 60_000)
    ) {
      log.info("stopping the idle VLM server");
      await server.stop();
    }
    if (s.enabled) {
      await checkModel();
      await kick();
    }
    noteState();
  }

  function prune(): void {
    const days = deps.settings.get().analytics.trackRetentionDays;
    const removed = pruneOlderThan(db, now() - days * DAY_MS);
    if (removed.captions + removed.jobs > 0) log.info(removed, "pruned captions and VLM jobs");
  }

  function vlmStatus(): VlmStatus {
    const state = noteState();
    const { reason } = currentState();
    const stats = jobStatsSince(db, now() - DAY_MS);
    return {
      state,
      reason,
      sinceMs,
      model: cfg.model_sha256 !== null ? { name: cfg.model_name, sha256: cfg.model_sha256 } : null,
      queued: queuedCount(db),
      done24h: stats.done,
      failed24h: stats.failed,
      skipped24h: stats.skipped,
      latencyP50Ms: latencyP50Since(db, now() - DAY_MS),
      rssBytes: server.rssBytes(),
      lastJobMs: stats.lastJobMs,
    };
  }

  function status(): ComponentStatus {
    const { state, reason } = currentState();
    if (!started) return { name: "vlm", state: "stopped", detail: null };
    if (state === "failed") return { name: "vlm", state: "error", detail: reason };
    if (state === "no_model") return { name: "vlm", state: "degraded", detail: reason };
    if (state === "backoff") return { name: "vlm", state: "degraded", detail: reason };
    return { name: "vlm", state: "running", detail: state === "off" ? "off" : null };
  }

  return {
    name: "vlm",
    async start() {
      if (started) return;
      started = true;
      lastWorkMs = now();
      const requeued = requeueRunning(db);
      if (requeued > 0) log.info({ requeued }, "VLM jobs back in the queue after a restart");
      unsubscribe.push(
        deps.events.on("track.ended", (e) => {
          enqueue("track", e.trackId);
        }),
        deps.events.on("bark.ended", (e) => {
          enqueue("bark", e.episodeId);
        }),
        deps.events.on("segment.indexed", () => {
          if (settings().enabled) void kick();
        }),
        deps.settings.onChange((next) => {
          if (!next.vlm.enabled && server.phase !== "stopped") void server.stop();
        }),
      );
      tasks.push(
        deps.scheduler.every("vlm.queue", options.tickMs ?? TICK_MS, () => tick()),
        deps.scheduler.every("vlm.prune", PRUNE_MS, () => prune(), { initialDelayMs: 60_000 }),
      );
      if (settings().enabled) void checkModel().then(() => kick());
      noteState();
    },
    async stop() {
      if (!started) return;
      started = false;
      for (const off of unsubscribe.splice(0)) off();
      for (const task of tasks.splice(0)) task.cancel();
      abort?.abort();
      await draining;
      await server.stop();
    },
    status,
    vlmStatus,
    vlmSettings: settings,
    patchSettings(patch) {
      const next = mergeVlmSettings(settings(), patch);
      deps.settings.setRoot("vlm", next);
      // A settings change is a fresh chance after "failed" (and re-checks the files).
      server.resetFailures();
      deferral = null;
      if (next.enabled && started) void checkModel().then(() => kick());
      noteState();
      return next;
    },
    captionResult(kind, id) {
      // Held-out time is blind review: its caption (text and scores) is not served.
      const caption = visibleCaptionOf(db, kind, id);
      const job = jobOf(db, kind, id);
      return { caption: caption ? toCaption(caption) : null, job: job ? toJob(job) : null };
    },
    regenerate(kind, id) {
      const span = subjectSpan(db, kind, id);
      if (!span) {
        if (subjectExists(kind, id))
          throw new HttpError(409, "conflict", "the event is still open");
        throw new HttpError(404, "not_found", `unknown ${kind}`);
      }
      const row = requeueJob(db, { kind, id, ...span }, now());
      trimBacklog(db, QUEUE_CAP, now());
      if (started) void kick();
      if (!row) throw new HttpError(500, "internal", "could not queue the job");
      return toJob(row);
    },
    deleteCaption(id) {
      return db.delete(captions).where(eq(captions.id, id)).run().changes > 0;
    },
    enqueue,
    backfill,
    kick,
    tick,
    prune,
    serverPhase: () => server.phase,
  };

  function subjectExists(kind: VlmSubjectKind, id: number): boolean {
    return (
      deps.db.sqlite
        .prepare(`SELECT 1 FROM ${kind === "track" ? "tracks" : "bark_episodes"} WHERE id = ?`)
        .get(id) !== undefined
    );
  }
}

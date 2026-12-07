// VLM captions (docs/phase6-design.md s4; providers docs/summaries-design.md s8): a queue of
// closed events (dog tracks of at least minEventSeconds, bark episodes) in vlm_jobs, worked one at
// a time by the provider the settings name: the local llama-server (started on demand, stopped
// after idleStopMinutes without a job; frames go only to 127.0.0.1) or Google Gemini (opt-in,
// cropped frames only, held-out time re-checked right before each call, a daily cap on top of
// the hourly limit). At most maxJobsPerHour starts per hour; local work is deferred while the
// host is busy (load average above 70 % of the cores, or the vision daemon fell back to CPU) or
// while the server answers 503. A job never moves from one provider to another: a failing
// provider leaves its jobs queued. Captions are annotations: nothing here filters, hides or
// changes a track or a bark episode, and a failing provider never touches recording, detection
// or barks.

import { cpus, loadavg } from "node:os";
import { captions, vlmJobs } from "@doggodash/db";
import {
  type Box,
  type CaptionResult,
  captionsOn,
  mergeVlmSettings,
  type VlmBackfillBody,
  type VlmBackfillResult,
  type VlmJob,
  type VlmSettings,
  type VlmSettingsPatch,
  type VlmState,
  type VlmStatus,
  type VlmSubjectKind,
  type VlmTestResult,
} from "@doggodash/shared";
import { and, eq } from "drizzle-orm";
import type { AnalyticsService } from "../analytics/index.js";
import { coveringSegment } from "../analytics/queries.js";
import { HttpError } from "../http/errors.js";
import type { NotifyService } from "../notify/index.js";
import { type ClipRunner, spawnFfmpeg } from "../playback/clips.js";
import type { ScheduledTask } from "../scheduler.js";
import { SecretFile } from "../secrets.js";
import type { Component, ComponentStatus, Core } from "../services.js";
import type { BackoffOptions, SpawnFn } from "../supervisor/supervisor.js";
import type { FetchLike } from "./client.js";
import {
  extractFrames,
  frameTimes,
  nearlyWholeFrame,
  trackCrop,
  trackFrameCrops,
} from "./frames.js";
import { localVlmSupport } from "./platform.js";
import { PROMPT_VERSION } from "./prompt.js";
import {
  ProviderAnswerError,
  ProviderAuthError,
  ProviderBlockedError,
  ProviderBusyError,
  ProviderRejectedError,
  ProviderUnavailableError,
} from "./providers/errors.js";
import { GeminiProvider } from "./providers/gemini.js";
import { LocalProvider } from "./providers/local.js";
import type { CaptionProvider, ProseAnswer } from "./providers/types.js";
import {
  backfillCandidates,
  finishJob,
  insertJob,
  isCaptionHeldOut,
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
import type { ServerPhase } from "./server.js";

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
  /** The local server's loopback fetch (tests). */
  fetch?: FetchLike;
  /**
   * Gemini's fetch (tests inject one that routes the fixed origin to a fake server and throws
   * for any other host). Production uses the global fetch.
   */
  geminiFetch?: FetchLike;
  /** Gemini's per-call timeout (tests); defaults to vlm.gemini.timeout_s. */
  geminiTimeoutMs?: number;
  /** Gemini's wait between retries (tests make it instant). */
  geminiSleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Whether this host supports the local VLM (tests); vlm/platform.ts by default. */
  localSupported?: boolean;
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
  /**
   * POST /api/vlm/test: one call with a synthetic image to the given provider (default: the
   * active one; off tests local). Never footage.
   */
  test(provider?: "local" | "gemini"): Promise<VlmTestResult>;
  /** Store the Gemini API key in its secrets file (0600, atomic). Never logged or returned. */
  setGeminiKey(key: string): void;
  /** Remove the Gemini key file; true when one was there. */
  deleteGeminiKey(): boolean;
  /**
   * Digest prose (docs/summaries-design.md 8.6) through the active provider, text only. Throws
   * ProviderUnavailableError while captions are off; otherwise the providers/errors.ts errors.
   */
  prose(
    input: string,
    signal: AbortSignal,
  ): Promise<ProseAnswer & { provider: "local" | "gemini" }>;
}

/** Connection tests time out after this long (the local one may start the server). */
export const TEST_TIMEOUT_MS = 60_000;

export function createVlm(deps: VlmDeps, options: VlmOptions = {}): VlmService {
  const { db } = deps.db;
  const cfg = deps.config.vlm;
  const log = deps.log.child({ area: "vlm" });
  const now = () => deps.clock.now();
  const run = options.run ?? spawnFfmpeg;
  const cores = options.cores ?? Math.max(1, cpus().length);
  const loadAvg = options.loadAvg ?? (() => loadavg()[0] ?? 0);
  const jobTimeoutMs = options.jobTimeoutMs ?? JOB_TIMEOUT_MS;

  const local = new LocalProvider({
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
    ...(options.sha256Of ? { sha256Of: options.sha256Of } : {}),
    ...(options.startupTimeoutMs !== undefined
      ? { startupTimeoutMs: options.startupTimeoutMs }
      : {}),
    ...(options.healthPollMs !== undefined ? { healthPollMs: options.healthPollMs } : {}),
    ...(options.backoff ? { backoff: options.backoff } : {}),
  });
  const server = local.server;
  /** The Gemini key: <data_dir>/secrets/gemini-api-key by default, 0600, re-read on change. */
  const geminiKey = new SecretFile(cfg.gemini.api_key_file, deps.secrets);
  const gemini = new GeminiProvider({
    cfg: cfg.gemini,
    settings: () => settings().gemini,
    key: geminiKey,
    db,
    log: log.child({ provider: "gemini" }),
    now,
    ...(options.geminiFetch ? { fetch: options.geminiFetch } : {}),
    ...(options.geminiTimeoutMs !== undefined ? { timeoutMs: options.geminiTimeoutMs } : {}),
    ...(options.geminiSleep ? { sleep: options.geminiSleep } : {}),
    onAuthFailed: () => {
      if (!started) return;
      noteState();
      deps.notify
        .notify({
          kind: "vlm_failed",
          title: "Auto captions paused",
          body: "Google Gemini refused the API key or billing. Captions are paused until a connection test passes or the provider changes; recording and detection are not affected.",
          priority: 3,
          dedupeKey: "vlm_failed:gemini",
          dedupeWindowMs: DAY_MS,
        })
        .catch((err: unknown) => log.warn({ err }, "notify failed"));
    },
  });
  const providers = { local, gemini } as const;
  const localSupported = options.localSupported ?? localVlmSupport().supported;

  let started = false;
  let draining: Promise<void> | null = null;
  let again = false;
  let abort: AbortController | null = null;
  let lastWorkMs = 0;
  /** The provider of the job in flight (a provider change aborts it). */
  let runningProvider: "local" | "gemini" | null = null;
  /** Why work is held back right now (fixed text), shown as the status reason. */
  let deferral: string | null = null;
  let lastState: VlmState = "off";
  let sinceMs = now();
  const unsubscribe: (() => void)[] = [];
  const tasks: ScheduledTask[] = [];

  const settings = () => deps.settings.get().vlm;
  /** Captions are generated only while on (enabled and a provider chosen); reads never gate. */
  const on = () => captionsOn(settings());
  /** The provider the settings name, or null when it is off. */
  const active = (): CaptionProvider | null => {
    const p = settings().provider;
    return p === "off" ? null : providers[p];
  };

  /** Captions are on and the settings still name this provider. */
  const stillActive = (provider: CaptionProvider) => on() && settings().provider === provider.id;

  /** Tell the web a subject's caption changed (no text: it refetches under the held-out rules). */
  function captionUpdated(subjectKind: VlmSubjectKind, subjectId: number, cameraId: string): void {
    deps.events.emit({ type: "caption.updated", subjectKind, subjectId, cameraId });
  }

  function currentState(): { state: VlmState; reason: string | null } {
    const provider = active();
    if (!on() || provider === null) return { state: "off", reason: null };
    const { state, reason } = provider.state();
    if (state === "idle" || state === "ready") return { state, reason: deferral };
    return { state, reason };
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

  /** Host busy (local only: Gemini does not load the Mac): load average or the vision daemon running on its CPU fallback. */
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
    if (!started || !captionsOn(s)) return null;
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
    if (!captionsOn(s)) throw new HttpError(409, "conflict", "auto captions are off");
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

  /** Back in the queue as it was (not the job's fault). */
  function restore(job: { id: number; attempts: number }): void {
    db.update(vlmJobs)
      .set({ state: "queued", attempts: job.attempts })
      .where(eq(vlmJobs.id, job.id))
      .run();
  }

  async function runJob(
    job: ReturnType<typeof queuedJobs>[number],
    provider: CaptionProvider,
  ): Promise<"done" | "stop"> {
    const span = subjectSpan(db, job.subjectKind, job.subjectId);
    if (!span) {
      finishJob(db, job.id, "skipped", "subject_gone", now());
      return "done";
    }
    const subject = {
      subjectKind: job.subjectKind,
      subjectId: job.subjectId,
      cameraId: span.cameraId,
      startMs: span.startMs,
      endMs: span.endMs,
    };
    let crop: Box | null | readonly Box[];
    if (provider.id === "gemini") {
      // Held-out time is blind review: never sent anywhere, no frame is even read.
      if (isCaptionHeldOut(db, subject)) {
        finishJob(db, job.id, "skipped", "held_out", now());
        return "done";
      }
      // Each frame cropped to the dog's box at that time. A whole frame (or a crop covering most
      // of it) may show people or the street: only with gemini.sendWholeFrames.
      const crops =
        span.trackId !== null
          ? trackFrameCrops(db, span.trackId, frameTimes(span.startMs, span.endMs))
          : null;
      if ((crops === null || crops.some(nearlyWholeFrame)) && !settings().gemini.sendWholeFrames) {
        finishJob(db, job.id, "skipped", "no_crop", now());
        return "done";
      }
      crop = crops;
    } else {
      crop = span.trackId !== null ? trackCrop(db, span.trackId) : null;
    }
    const controller = new AbortController();
    if ((await provider.prepare(controller.signal)) !== "ready") {
      noteState();
      return "stop";
    }
    if (!stillActive(provider)) return "stop";
    const startedMs = now();
    db.update(vlmJobs)
      .set({ state: "running", attempts: job.attempts + 1, startedMs, provider: provider.id })
      .where(eq(vlmJobs.id, job.id))
      .run();
    abort = controller;
    runningProvider = provider.id;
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
      // Right before the cloud call: a span marked held-out while the frames were read.
      if (provider.id === "gemini" && isCaptionHeldOut(db, subject)) {
        finishJob(db, job.id, "skipped", "held_out", now());
        return "done";
      }
      // ...and captions still on with this provider (the kill switch): otherwise back in the
      // queue as it was, nothing sent.
      if (controller.signal.aborted || !stillActive(provider)) {
        restore(job);
        return "stop";
      }
      const result = await provider.caption({
        kind: job.subjectKind,
        frames,
        signal,
        job: { jobId: job.id, subjectKind: job.subjectKind, subjectId: job.subjectId },
      });
      const { answer } = result;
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
            provider: provider.id,
            model: result.model,
            modelSha256: result.modelSha256,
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
      captionUpdated(job.subjectKind, job.subjectId, span.cameraId);
      return "done";
    } catch (err) {
      if (controller.signal.aborted) {
        // Stopped or the provider changed: back in the queue as it was.
        restore(job);
        return "stop";
      }
      if (err instanceof ProviderBusyError) {
        // Not the job's fault: back in the queue as it was, try again on a later tick.
        restore(job);
        deferral =
          provider.id === "local"
            ? "deferred: the VLM server is busy"
            : "deferred: Gemini is unavailable";
        noteState();
        return "stop";
      }
      if (err instanceof ProviderUnavailableError || err instanceof ProviderAuthError) {
        // Nothing to blame on the job (daily cap, key gone or refused): it waits.
        restore(job);
        noteState();
        return "stop";
      }
      if (err instanceof ProviderRejectedError) {
        finishJob(db, job.id, "failed", "provider_rejected", now());
        return "done";
      }
      if (err instanceof ProviderBlockedError) {
        finishJob(db, job.id, "skipped", "blocked", now());
        return "done";
      }
      if (err instanceof ProviderAnswerError) {
        retryOrFail("bad_answer");
        return "done";
      }
      const timedOut = signal.aborted;
      const stderr = (err as { stderr?: unknown }).stderr;
      log.warn(
        {
          jobId: job.id,
          provider: provider.id,
          err: deps.secrets.redact(err instanceof Error ? err.message : String(err)),
          ...(typeof stderr === "string" ? { stderr: deps.secrets.redact(stderr) } : {}),
        },
        "VLM job failed",
      );
      retryOrFail(timedOut ? "timeout" : stderr !== undefined ? "frames_failed" : "server_error");
      return "done";
    } finally {
      if (abort === controller) {
        abort = null;
        runningProvider = null;
      }
      lastWorkMs = now();
    }
  }

  async function drain(): Promise<void> {
    do {
      again = false;
      const provider = active();
      if (!started || !on() || provider === null) return;
      if (!(await provider.check())) return;
      for (const job of queuedJobs(db)) {
        if (!started || !on() || active() !== provider) return;
        if (!footageReady(job)) continue;
        if (job.attempts > 0 && job.startedMs !== null && now() - job.startedMs < RETRY_DELAY_MS) {
          continue;
        }
        if (startedSince(db, now() - HOUR_MS) >= settings().maxJobsPerHour) {
          deferral = "deferred: hourly limit reached";
          return;
        }
        const busy = provider.id === "local" ? busyReason() : null;
        if (busy) {
          deferral = busy;
          return;
        }
        deferral = null;
        if ((await runJob(job, provider)) === "stop") return;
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
    const localOn = captionsOn(s) && s.provider === "local";
    if (
      !draining &&
      phase !== "stopped" &&
      phase !== "failed" &&
      (!localOn || now() - lastWorkMs >= s.idleStopMinutes * 60_000)
    ) {
      log.info("stopping the idle VLM server");
      await server.stop();
    }
    if (captionsOn(s)) {
      if (localOn) await local.checkModel();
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
    const s = settings();
    const state = noteState();
    const { reason } = currentState();
    const stats = jobStatsSince(db, now() - DAY_MS);
    const usage = gemini.usage24h();
    return {
      state,
      reason,
      sinceMs,
      provider: s.provider,
      localSupported,
      model: s.provider === "gemini" ? gemini.model() : local.model(),
      queued: queuedCount(db),
      done24h: stats.done,
      failed24h: stats.failed,
      skipped24h: stats.skipped,
      latencyP50Ms: latencyP50Since(db, now() - DAY_MS),
      rssBytes: server.rssBytes(),
      lastJobMs: stats.lastJobMs,
      gemini: {
        allowed: cfg.gemini.allow,
        keySet: gemini.keySet(),
        calls24h: usage.calls,
        cap: s.gemini.maxCallsPerDay,
        inputTokens24h: usage.inputTokens,
        outputTokens24h: usage.outputTokens,
        backoffUntilMs: gemini.backoffUntilMs(),
      },
    };
  }

  /** The health row: its reason names the provider. */
  function status(): ComponentStatus {
    const { state, reason } = currentState();
    if (!started) return { name: "vlm", state: "stopped", detail: null };
    const label = settings().provider === "gemini" ? "Google Gemini" : "local model";
    const named = (text: string | null) => `${label}: ${text ?? state}`;
    if (state === "failed" || state === "auth_failed") {
      return { name: "vlm", state: "error", detail: named(reason) };
    }
    if (
      state === "no_model" ||
      state === "backoff" ||
      state === "no_key" ||
      state === "cloud_disabled"
    ) {
      return { name: "vlm", state: "degraded", detail: named(reason) };
    }
    if (state === "daily_cap") return { name: "vlm", state: "running", detail: named(reason) };
    return { name: "vlm", state: "running", detail: state === "off" ? "off" : label };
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
          if (on()) void kick();
        }),
        deps.settings.onChange((next) => {
          // Captions off or a provider change aborts the job in flight (the kill switch: frames
          // being read or a retry wait never end in a call): it goes back to the queue as it
          // was, and is never handed to the other provider mid-run.
          if (abort && (!captionsOn(next.vlm) || next.vlm.provider !== runningProvider)) {
            abort.abort();
          }
          const localOn = captionsOn(next.vlm) && next.vlm.provider === "local";
          if (!localOn && server.phase !== "stopped") void server.stop();
        }),
      );
      tasks.push(
        deps.scheduler.every("vlm.queue", options.tickMs ?? TICK_MS, () => tick()),
        deps.scheduler.every("vlm.prune", PRUNE_MS, () => prune(), { initialDelayMs: 60_000 }),
      );
      if (on()) void startCheck().then(() => kick());
      noteState();
    },
    async stop() {
      if (!started) return;
      started = false;
      for (const off of unsubscribe.splice(0)) off();
      for (const task of tasks.splice(0)) task.cancel();
      abort?.abort();
      await draining;
      await local.stop();
      await gemini.stop();
    },
    status,
    vlmStatus,
    vlmSettings: settings,
    patchSettings(patch) {
      const before = settings();
      let next = mergeVlmSettings(before, patch);
      if (patch.geminiAcknowledge === true) {
        // Stamped here only: the client cannot send acknowledgedMs.
        next = { ...next, gemini: { ...next.gemini, acknowledgedMs: now() } };
      }
      if (next.provider === "gemini" && next.gemini.acknowledgedMs === null) {
        throw new HttpError(
          409,
          "gemini_not_acknowledged",
          "accept the Google Gemini privacy notice before choosing it",
        );
      }
      deps.settings.setRoot("vlm", next);
      // A settings change is a fresh chance after "failed" / "auth_failed" (and re-checks the
      // files).
      local.reset();
      if (next.provider !== before.provider) gemini.reset();
      deferral = null;
      if (captionsOn(next) && started) void startCheck().then(() => kick());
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
      const removed = db
        .delete(captions)
        .where(eq(captions.id, id))
        .returning({
          subjectKind: captions.subjectKind,
          subjectId: captions.subjectId,
          cameraId: captions.cameraId,
        })
        .all();
      for (const row of removed) captionUpdated(row.subjectKind, row.subjectId, row.cameraId);
      return removed.length > 0;
    },
    enqueue,
    backfill,
    kick,
    tick,
    prune,
    serverPhase: () => server.phase,
    async test(which) {
      const s = settings();
      const target = which ?? (s.provider === "gemini" ? "gemini" : "local");
      // A test sends a (synthetic) request to Google: only after the privacy notice, like choosing it.
      if (target === "gemini" && s.gemini.acknowledgedMs === null) {
        throw new HttpError(
          409,
          "gemini_not_acknowledged",
          "accept the Google Gemini privacy notice before testing it",
        );
      }
      const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
      const result = await providers[target].test(signal);
      if (target === "local" && !(captionsOn(s) && s.provider === "local")) {
        // A test does not leave the local server running when captions do not use it.
        await server.stop();
      }
      if (result.ok && started && captionsOn(s) && s.provider === target) void kick();
      noteState();
      return result;
    },
    setGeminiKey(key) {
      geminiKey.write(key);
      // A new key is a fresh chance after auth_failed.
      gemini.reset();
      log.info("Gemini API key stored");
      if (started && on()) void kick();
      noteState();
    },
    deleteGeminiKey() {
      const removed = geminiKey.remove();
      if (removed) log.info("Gemini API key removed");
      noteState();
      return removed;
    },
    async prose(input, signal) {
      const provider = active();
      if (!on() || provider === null) throw new ProviderUnavailableError("auto captions are off");
      if (!(await provider.check())) throw new ProviderUnavailableError();
      const answer = await provider.prose(input, signal);
      lastWorkMs = now();
      return { ...answer, provider: provider.id };
    },
  };

  /** The local files are checked before the first local job; Gemini needs no check. */
  function startCheck(): Promise<void> {
    return settings().provider === "local" ? local.checkModel() : Promise.resolve();
  }

  function subjectExists(kind: VlmSubjectKind, id: number): boolean {
    return (
      deps.db.sqlite
        .prepare(`SELECT 1 FROM ${kind === "track" ? "tracks" : "bark_episodes"} WHERE id = ?`)
        .get(id) !== undefined
    );
  }
}

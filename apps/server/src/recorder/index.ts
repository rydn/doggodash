// Recorder (T8): one supervised ffmpeg per enabled camera reading go2rtc's loopback restream and
// writing 60 s fMP4 segments, the segment indexer, recovery sweep, watchdog, degraded mode (sub
// stream) and the recordings-volume guard. No HTTP routes: state reaches the API through system
// (cameras) and SSE (recorder.state, segment.indexed).
import { createConnection } from "node:net";
import { join } from "node:path";
import { cameras as camerasTable } from "@doggodash/db";
import type { ProcessStatus, RecorderState, StreamKind } from "@doggodash/shared";
import type { Go2rtcService } from "../go2rtc/index.js";
import type { NotifyService } from "../notify/index.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentStatus, Core } from "../services.js";
import type { SpawnFn } from "../supervisor/index.js";
import { CameraRecorder, type RecorderTiming } from "./camera.js";
import { type IndexedSegment, maxSegmentMs, SegmentIndexer } from "./indexer.js";
import { ffprobeFile, ffprobeStream, type ProbeFile, type ProbeStream } from "./probe.js";
import { isMountPoint, VOLUME_MISSING } from "./volume.js";

export { buildRecorderArgs, RECORDER_ENV } from "./args.js";
export { parseSegmentListLine } from "./csv.js";
export { GAP_THRESHOLD_MS, recoverySweep, SegmentIndexer } from "./indexer.js";
export { isMountPoint, VOLUME_MISSING } from "./volume.js";

export interface RecorderDeps extends Core {
  go2rtc: Go2rtcService;
  notify: NotifyService;
}

/**
 * start(): recovery sweep, day dirs, volume guard, one supervised ffmpeg per enabled camera.
 * stop(): SIGTERM every ffmpeg (SIGKILL after 5 s) and index the last segments.
 */
export interface RecorderService extends Component {
  /** State of one camera's recorder ("stopped" for unknown or disabled cameras). */
  state(cameraId: string): RecorderState;
  /** Start recording a camera (after PATCH enabled=true). */
  startCamera(cameraId: string): Promise<void>;
  /** Stop recording a camera (after PATCH enabled=false), finalising its open segment. */
  stopCamera(cameraId: string): Promise<void>;
  /** Absolute paths of the files ffmpeg is writing now (retention must not touch them). */
  openFiles(): ReadonlySet<string>;
  /** Supervisor status of every recorder child, for /api/system/status. */
  processes(): ProcessStatus[];
}

export const STOPPED_RECORDER: RecorderState = {
  state: "stopped",
  stream: null,
  runId: null,
  lastSegmentEndMs: null,
  restarts24h: 0,
  lastError: null,
};

const HOUR_MS = 60 * 60 * 1000;

/** Timings and seams; production uses the defaults (design-2), tests shorten them. */
export interface RecorderOptions extends RecorderTiming {
  /** Degraded/no-segment checks. */
  tickMs: number;
  volumeCheckMs: number;
  sweepIntervalMs: number;
  dirsIntervalMs: number;
  /** Input of a camera stream; default go2rtc's loopback restream. */
  inputUrl?: (cameraId: string, kind: StreamKind) => string;
  probeFile?: ProbeFile;
  probeStream?: ProbeStream;
  isMountPoint?: (path: string) => boolean;
  spawn?: SpawnFn;
  /** Longest an ffmpeg respawn waits for go2rtc to be up again. */
  inputWaitMs?: number;
}

export function defaultRecorderOptions(segmentSeconds: number): RecorderOptions {
  return {
    // fMP4 adds a fragment per keyframe (2-2.5 s GOP): 12 s without growth is a stalled input.
    watchdogIntervalMs: 3_000,
    stallMs: 12_000,
    failedStartsToDegrade: 5,
    degradeAfterMs: 60_000,
    // A camera blip ends the run (input lost) and fails a few starts until go2rtc reconnects;
    // the backoff must not grow from blip to blip, or each later gap gets longer than the outage.
    backoff: { maxMs: 20_000, resetAfterMs: 30_000 },
    // 5 min for 60 s segments; longer segments get two segment lengths plus a keyframe margin.
    noSegmentMs: Math.max(5 * 60_000, 2 * segmentSeconds * 1000 + 30_000),
    mainProbeIntervalMs: 10 * 60_000,
    stopTimeoutMs: 5000,
    tickMs: 10_000,
    volumeCheckMs: 30_000,
    sweepIntervalMs: HOUR_MS,
    dirsIntervalMs: HOUR_MS,
  };
}

export function createRecorder(
  deps: RecorderDeps,
  overrides: Partial<RecorderOptions> = {},
): RecorderService {
  const rec = deps.config.recordings;
  const options: RecorderOptions = {
    ...defaultRecorderOptions(rec.segment_seconds),
    ...overrides,
  };
  const log = deps.log.child({ area: "recorder" });
  const now = () => deps.clock.now();
  const indexer = new SegmentIndexer({
    db: deps.db.db,
    probe: options.probeFile ?? ffprobeFile(deps.config.ffmpeg.ffprobe),
    now,
    maxDurationMs: maxSegmentMs(rec.segment_seconds),
    log,
  });
  const probeStream = options.probeStream ?? ffprobeStream(deps.config.ffmpeg.ffprobe);
  const mounted = options.isMountPoint ?? isMountPoint;
  const inputUrl =
    options.inputUrl ??
    ((cameraId: string, kind: StreamKind) => deps.go2rtc.rtspUrl(cameraId, kind));
  const tcpOpen = (host: string, port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const socket = createConnection({ host, port });
      const done = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(500, () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });

  /**
   * After a go2rtc restart ffmpeg must not be respawned before go2rtc runs and its RTSP port
   * accepts, or the attempt fails fast and costs another backoff. Capped; a go2rtc that is
   * stopped or failed is not waited for (the first connect then fails and backs off as usual).
   */
  const inputReady = async (cameraId: string): Promise<void> => {
    const deadline = Date.now() + (options.inputWaitMs ?? 15_000);
    const checkPort = options.inputUrl === undefined;
    while (Date.now() < deadline) {
      const state = deps.go2rtc.processStatus().state;
      if (state === "stopped" || state === "failed") return;
      if (state === "running") {
        if (!checkPort) return;
        const url = new URL(deps.go2rtc.rtspUrl(cameraId, "main"));
        if (await tcpOpen(url.hostname, Number(url.port))) return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const configured = new Map(deps.cameras.cameras.map((c) => [c.id, c]));

  const recorders = new Map<string, CameraRecorder>();
  const lastEmitted = new Map<string, string>();
  const tasks: ScheduledTask[] = [];
  let started = false;
  let volumeOk = false;

  const volumeError = () => (volumeOk ? null : VOLUME_MISSING);

  const checkVolume = (): boolean =>
    rec.require_mount === null ? true : mounted(rec.require_mount);

  const cameraRow = (id: string) =>
    deps.db.db
      .select()
      .from(camerasTable)
      .all()
      .find((row) => row.id === id);

  const emitState = (cameraId: string) => {
    const recorder = recorders.get(cameraId);
    const state = recorder ? recorder.state(volumeError()) : { ...STOPPED_RECORDER };
    const key = JSON.stringify(state);
    if (lastEmitted.get(cameraId) === key) return;
    lastEmitted.set(cameraId, key);
    deps.events.emit({ type: "recorder.state", cameraId, recorder: state });
  };

  const onIndexed = (segment: IndexedSegment) => {
    deps.events.emit({
      type: "segment.indexed",
      cameraId: segment.cameraId,
      segment: {
        id: segment.id,
        startMs: segment.startMs,
        endMs: segment.endMs,
        stream: segment.streamKind,
        hasGap: segment.hasGap,
      },
    });
  };

  const notify = (input: Parameters<NotifyService["notify"]>[0]) => {
    deps.notify.notify(input).catch((err: unknown) => log.warn({ err }, "notify failed"));
  };

  const recorderFor = (cameraId: string): CameraRecorder => {
    let recorder = recorders.get(cameraId);
    if (recorder) return recorder;
    const name = () => cameraRow(cameraId)?.name ?? cameraId;
    recorder = new CameraRecorder({
      cameraId,
      cameraDir: join(rec.dir, cameraId),
      recordingsDir: rec.dir,
      runDir: deps.paths.runDir,
      ffmpeg: deps.config.ffmpeg.ffmpeg,
      segmentSeconds: rec.segment_seconds,
      audioBitrateKbps: rec.audio.bitrate_kbps,
      audioSampleRate: rec.audio.sample_rate,
      inputUrl: (kind) => inputUrl(cameraId, kind),
      indexer,
      probeStream,
      timing: options,
      log: deps.log,
      redact: (text) => deps.secrets.redact(text),
      now,
      ...(options.spawn ? { spawn: options.spawn } : {}),
      volumeReady: () => volumeOk,
      inputReady: () => inputReady(cameraId),
      onIndexed,
      onChange: () => emitState(cameraId),
      onDegraded: (reason) => {
        if (!deps.settings.get().notify.recorderDegraded) return;
        notify({
          kind: "recorder_degraded",
          cameraId,
          title: `${name()}: recording degraded`,
          body: `${name()} is recording its sub stream because the main stream failed (${reason}).`,
          priority: 4,
          dedupeKey: `recorder_degraded:${cameraId}`,
        });
      },
      onRecovered: () => log.info({ cameraId }, "recording the main stream again"),
    });
    recorders.set(cameraId, recorder);
    return recorder;
  };

  /** Re-check the volume; stop or resume the recorders on a change. */
  const volumeTick = async () => {
    const ok = checkVolume();
    if (ok === volumeOk) return;
    volumeOk = ok;
    if (!ok) {
      log.error("recordings volume missing; recorders stopped");
      notify({
        kind: "volume_missing",
        title: "Recordings volume missing",
        body: "The recordings volume is not mounted. Recording is stopped until it is back.",
        priority: 5,
        dedupeKey: "volume_missing",
      });
      await Promise.all([...recorders.values()].map((r) => r.stop(true)));
    } else {
      log.info("recordings volume is back; starting recorders");
      for (const recorder of recorders.values()) {
        if (!recorder.wanted) continue;
        recorder.ensureDirs();
        await recorder.sweep();
        recorder.resume();
      }
    }
    for (const id of recorders.keys()) emitState(id);
  };

  return {
    name: "recorder",

    async start() {
      if (started) return;
      started = true;
      volumeOk = checkVolume();
      const enabled = deps.cameras.cameras.flatMap((c) => {
        const row = cameraRow(c.id);
        return row?.enabled && row.archivedMs === null ? [c.id] : [];
      });
      if (!volumeOk) {
        log.error({ path: rec.require_mount }, "recordings volume missing; recorders not started");
        notify({
          kind: "volume_missing",
          title: "Recordings volume missing",
          body: "The recordings volume is not mounted. Recording is stopped until it is back.",
          priority: 5,
          dedupeKey: "volume_missing",
        });
      }
      for (const id of enabled) {
        const recorder = recorderFor(id);
        if (volumeOk) {
          recorder.ensureDirs();
          await recorder.sweep();
        }
        recorder.start();
      }
      tasks.push(
        deps.scheduler.every("recorder.volume", options.volumeCheckMs, volumeTick),
        deps.scheduler.every("recorder.tick", options.tickMs, async () => {
          await Promise.all([...recorders.values()].map((r) => r.tick()));
        }),
        deps.scheduler.every("recorder.dirs", options.dirsIntervalMs, () => {
          if (!volumeOk) return;
          for (const r of recorders.values()) if (r.wanted) r.ensureDirs();
        }),
        deps.scheduler.every("recorder.sweep", options.sweepIntervalMs, async () => {
          if (!volumeOk) return;
          for (const r of recorders.values()) await r.sweep();
        }),
      );
    },

    async stop() {
      for (const task of tasks.splice(0)) task.cancel();
      await Promise.all([...recorders.values()].map((r) => r.stop()));
      started = false;
    },

    status(): ComponentStatus {
      if (!started) return { name: "recorder", state: "stopped", detail: null };
      if (!volumeOk) return { name: "recorder", state: "error", detail: VOLUME_MISSING };
      const states = [...recorders.values()]
        .filter((r) => r.wanted)
        .map((r) => ({ id: r.id, s: r.state(null) }));
      const failed = states.filter((x) => x.s.state === "error");
      if (failed.length > 0) {
        return {
          name: "recorder",
          state: "error",
          detail: failed.map((x) => `${x.id}: ${x.s.lastError ?? "error"}`).join("; "),
        };
      }
      const troubled = states.filter((x) => x.s.state !== "recording");
      if (troubled.length > 0) {
        return {
          name: "recorder",
          state: "degraded",
          detail: troubled.map((x) => `${x.id}: ${x.s.state}`).join("; "),
        };
      }
      return { name: "recorder", state: "running", detail: null };
    },

    state(cameraId) {
      const recorder = recorders.get(cameraId);
      return recorder ? recorder.state(volumeError()) : { ...STOPPED_RECORDER };
    },

    async startCamera(cameraId) {
      if (!configured.has(cameraId)) {
        log.warn({ cameraId }, "startCamera: unknown camera");
        return;
      }
      const recorder = recorderFor(cameraId);
      if (volumeOk && !recorder.wanted) {
        recorder.ensureDirs();
        await recorder.sweep();
      }
      recorder.start();
    },

    async stopCamera(cameraId) {
      const recorder = recorders.get(cameraId);
      if (recorder?.wanted) await recorder.stop();
    },

    openFiles() {
      const open = new Set<string>();
      for (const recorder of recorders.values()) {
        const file = recorder.openFile();
        if (file) open.add(file.abs);
      }
      return open;
    },

    processes() {
      return [...recorders.values()].map((r) => r.processStatus());
    },
  };
}

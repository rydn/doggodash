// Health (T12, design-2): poll go2rtc's stream list every 5 s, derive per-stream and per-camera
// state, notify on (debounced) outages and write one stream_health heartbeat row per camera
// stream per minute. A missing heartbeat minute therefore means the server was down.
import { cameras, type Db, recordingSegments, streamHealth } from "@doggodash/db";
import {
  type CameraState,
  type CameraStream,
  type StreamHealthState,
  systemRoutes,
} from "@doggodash/shared";
import { and, asc, desc, eq, gte, isNull, lt } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { type Go2rtcService, streamName } from "../go2rtc/index.js";
import { HttpError } from "../http/errors.js";
import { registerRoute } from "../http/routes.js";
import type { NotifyService } from "../notify/index.js";
import { formatDuration } from "../notify/policy.js";
import type { RecorderService } from "../recorder/index.js";
import type { ScheduledTask } from "../scheduler.js";
import type { Component, ComponentState, Core, Services } from "../services.js";
import { CameraHealthMachine, type HealthTimings, type MachineEvent } from "./machine.js";
import { bytesDelta, parseGo2rtcStreams, streamHealthState, worseState } from "./streams.js";

export interface HealthDeps extends Core {
  go2rtc: Go2rtcService;
  recorder: RecorderService;
  notify: NotifyService;
}

export interface CameraStatus {
  state: CameraState;
  sinceMs: number;
}

/** start(): go2rtc stream poll (5 s), per-minute stream_health heartbeats. */
export interface HealthService extends Component {
  cameraStatus(cameraId: string): CameraStatus;
  /** "unknown" until the first poll. */
  streamState(cameraId: string, kind: "main" | "sub"): CameraStream["state"];
}

/** What createHealth returns: the service plus the hooks its timer (and tests) drive. */
export interface HealthMonitor extends HealthService {
  /** One poll: go2rtc streams + recorder state -> states, events, notifications, heartbeats. */
  pollOnce(): Promise<void>;
  /** Write the heartbeat rows of the minute in progress (stop() does this). */
  flushHeartbeats(): void;
}

export interface HealthOptions {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Default 5 s. */
  pollIntervalMs?: number;
  /** Default 3 s. */
  go2rtcTimeoutMs?: number;
}

const KINDS = ["main", "sub"] as const;
type Kind = (typeof KINDS)[number];

/** fps of the newest segment is reported only while that segment is this recent. */
const FPS_MAX_AGE_MS = 3 * 60_000;

interface Bucket {
  minuteMs: number;
  state: StreamHealthState;
  bytes: number;
  /** Milliseconds over which `bytes` were measured. */
  ms: number;
}

interface StreamTrack {
  state: CameraStream["state"];
  /** go2rtc's bytes_recv at the last poll; null while the producer was not connected. */
  lastBytes: number | null;
  lastSampleMs: number | null;
  bucket: Bucket | null;
}

interface CameraTrack {
  name: string;
  enabled: boolean;
  machine: CameraHealthMachine;
  /** Recorder lastSegmentEndMs at the last poll. */
  lastSegmentEndMs: number | null;
  /** Recorder restarts24h when the last heartbeat with restarts was written. */
  restartsSeen: number;
  streams: Record<Kind, StreamTrack>;
}

export function healthTimings(config: Core["config"]): HealthTimings {
  return {
    offlineAfterMs: config.health.offline_after_s * 1000,
    onlineAfterMs: config.health.online_after_s * 1000,
    notifyAfterMs: config.health.notify_after_s * 1000,
  };
}

export const minuteOf = (ms: number) => Math.floor(ms / 60_000) * 60_000;

export function createHealth(deps: HealthDeps, options: HealthOptions = {}): HealthMonitor {
  const log = deps.log.child({ area: "health" });
  const { db } = deps.db;
  const fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
  const pollIntervalMs = options.pollIntervalMs ?? 5000;
  const go2rtcTimeoutMs = options.go2rtcTimeoutMs ?? 3000;
  const timings = healthTimings(deps.config);
  const bootMs = deps.clock.now();
  const tracks = new Map<string, CameraTrack>();

  let state: ComponentState = "stopped";
  let go2rtcDown = false;
  let task: ScheduledTask | null = null;
  let polling: Promise<void> | null = null;

  function track(cameraId: string, name: string, enabled: boolean, now: number): CameraTrack {
    let cam = tracks.get(cameraId);
    if (!cam) {
      const rec = deps.recorder.state(cameraId);
      const stream = (): StreamTrack => ({
        state: "unknown",
        lastBytes: null,
        lastSampleMs: null,
        bucket: null,
      });
      cam = {
        name,
        enabled,
        machine: new CameraHealthMachine(timings, now),
        lastSegmentEndMs: rec.lastSegmentEndMs,
        restartsSeen: rec.restarts24h,
        streams: { main: stream(), sub: stream() },
      };
      tracks.set(cameraId, cam);
    }
    cam.name = name;
    return cam;
  }

  async function handle(cameraId: string, cam: CameraTrack, events: MachineEvent[]) {
    for (const event of events) {
      if (event.type === "state") {
        log.info({ cameraId, state: event.state }, "camera status");
        deps.events.emit({
          type: "camera.status",
          cameraId,
          state: event.state,
          sinceMs: event.sinceMs,
        });
      } else if (event.type === "offline_alert") {
        await deps.notify.notify({
          kind: "camera_offline",
          cameraId,
          title: `${cam.name} is offline`,
          body: `No video from ${cam.name} for ${formatDuration(event.downMs)}.`,
          priority: 4,
          dedupeKey: `camera_offline:${cameraId}`,
        });
      } else {
        await deps.notify.notify({
          kind: "camera_online",
          cameraId,
          title: `${cam.name} is back online`,
          body: `${cam.name} recovered after ${formatDuration(event.downMs)}.`,
          priority: 3,
          dedupeKey: `camera_online:${cameraId}`,
        });
      }
    }
  }

  function latestSegment(cameraId: string) {
    return db
      .select({
        streamKind: recordingSegments.streamKind,
        fps: recordingSegments.fps,
        endMs: recordingSegments.endMs,
      })
      .from(recordingSegments)
      .where(eq(recordingSegments.cameraId, cameraId))
      .orderBy(desc(recordingSegments.startMs))
      .limit(1)
      .get();
  }

  function writeHeartbeat(cameraId: string, kind: Kind, cam: CameraTrack, bucket: Bucket) {
    const now = deps.clock.now();
    const rec = deps.recorder.state(cameraId);
    const recorded = rec.state !== "stopped" && (rec.stream ?? "main") === kind;
    let restarts = 0;
    if ((rec.stream ?? "main") === kind) {
      restarts = Math.max(0, rec.restarts24h - cam.restartsSeen);
      cam.restartsSeen = rec.restarts24h;
    }
    const latest = latestSegment(cameraId);
    const fps =
      latest && latest.streamKind === kind && now - latest.endMs <= FPS_MAX_AGE_MS
        ? latest.fps
        : null;
    const values = {
      state: bucket.state,
      kbps: bucket.ms > 0 ? Math.round((bucket.bytes * 8 * 10) / bucket.ms) / 10 : null,
      fps,
      lastSegmentAgeMs:
        recorded && rec.lastSegmentEndMs !== null ? Math.max(0, now - rec.lastSegmentEndMs) : null,
      recorderRestarts: restarts,
    };
    db.insert(streamHealth)
      .values({ cameraId, streamKind: kind, minuteMs: bucket.minuteMs, ...values })
      .onConflictDoUpdate({
        target: [streamHealth.cameraId, streamHealth.streamKind, streamHealth.minuteMs],
        set: values,
      })
      .run();
  }

  /** Account one poll's observation of a stream; a new minute writes the previous one. */
  function sample(
    cameraId: string,
    cam: CameraTrack,
    kind: Kind,
    now: number,
    streamState: StreamHealthState,
    delta: number | null,
  ) {
    const st = cam.streams[kind];
    const minuteMs = minuteOf(now);
    if (st.bucket && st.bucket.minuteMs !== minuteMs) {
      writeHeartbeat(cameraId, kind, cam, st.bucket);
      st.bucket = null;
    }
    st.bucket ??= { minuteMs, state: streamState, bytes: 0, ms: 0 };
    st.bucket.state = worseState(st.bucket.state, streamState);
    if (delta !== null && st.lastSampleMs !== null && now > st.lastSampleMs) {
      st.bucket.bytes += delta;
      st.bucket.ms += now - st.lastSampleMs;
    }
    st.state = streamState;
    st.lastSampleMs = now;
  }

  async function fetchStreams() {
    try {
      const res = await fetchImpl(deps.go2rtc.apiUrl("/api/streams"), {
        headers: deps.go2rtc.apiHeaders(),
        signal: AbortSignal.timeout(go2rtcTimeoutMs),
      });
      if (!res.ok) throw new Error(`go2rtc answered HTTP ${res.status}`);
      const streams = parseGo2rtcStreams(await res.json());
      if (go2rtcDown) log.info("go2rtc stream API answers again");
      go2rtcDown = false;
      return streams;
    } catch (err) {
      // Only the message: never the body (it names camera hosts and paths).
      if (!go2rtcDown) {
        log.warn(
          { error: deps.secrets.redact(err instanceof Error ? err.message : String(err)) },
          "go2rtc stream API unreachable",
        );
      }
      go2rtcDown = true;
      return null;
    }
  }

  async function poll(): Promise<void> {
    const streams = await fetchStreams();
    const now = deps.clock.now();
    const rows = db
      .select({ id: cameras.id, name: cameras.name, enabled: cameras.enabled })
      .from(cameras)
      .where(isNull(cameras.archivedMs))
      .all();
    const listed = new Set<string>();
    for (const row of rows) {
      listed.add(row.id);
      const cam = track(row.id, row.name, row.enabled, now);
      if (!row.enabled) {
        if (cam.enabled) await handle(row.id, cam, cam.machine.reset(now));
        cam.enabled = false;
        for (const kind of KINDS) {
          cam.streams[kind].lastBytes = null;
          sample(row.id, cam, kind, now, "idle", null);
        }
        continue;
      }
      if (!cam.enabled) cam.machine.reset(now); // re-enabled: count from now
      cam.enabled = true;

      const rec = deps.recorder.state(row.id);
      const segmentAdvanced =
        rec.lastSegmentEndMs !== null && rec.lastSegmentEndMs !== cam.lastSegmentEndMs;
      cam.lastSegmentEndMs = rec.lastSegmentEndMs;
      let receivingAny = false;
      for (const kind of KINDS) {
        const st = cam.streams[kind];
        const info = streams?.get(streamName(row.id, kind));
        let delta: number | null = null;
        if (info?.connected) {
          delta = bytesDelta(st.lastBytes, info.bytesRecv);
          st.lastBytes = info.bytesRecv;
        } else {
          st.lastBytes = null;
        }
        const receiving = delta !== null && delta > 0;
        receivingAny ||= receiving;
        sample(
          row.id,
          cam,
          kind,
          now,
          streamHealthState({ kind, info, receiving, recorder: rec }),
          delta,
        );
      }
      // go2rtc unreachable says nothing about the camera itself: hold its state (go2rtc's own
      // crash loop is reported by the go2rtc area).
      if (streams !== null || segmentAdvanced) {
        await handle(row.id, cam, cam.machine.observe(now, receivingAny || segmentAdvanced));
      }
    }
    for (const [cameraId, cam] of tracks) {
      if (listed.has(cameraId)) continue;
      flushCamera(cameraId, cam);
      tracks.delete(cameraId);
    }
  }

  function flushCamera(cameraId: string, cam: CameraTrack) {
    for (const kind of KINDS) {
      const bucket = cam.streams[kind].bucket;
      if (bucket) writeHeartbeat(cameraId, kind, cam, bucket);
      cam.streams[kind].bucket = null;
    }
  }

  function pollOnce(): Promise<void> {
    polling ??= poll().finally(() => {
      polling = null;
    });
    return polling;
  }

  function flushHeartbeats() {
    for (const [cameraId, cam] of tracks) flushCamera(cameraId, cam);
  }

  return {
    name: "health",
    async start() {
      task = deps.scheduler.every("health.poll", pollIntervalMs, pollOnce, { initialDelayMs: 0 });
      state = "running";
    },
    async stop() {
      task?.cancel();
      task = null;
      await polling?.catch(() => {});
      try {
        flushHeartbeats();
      } catch (err) {
        log.warn({ err }, "could not write the last heartbeats");
      }
      state = "stopped";
    },
    // go2rtc being down is the go2rtc area's state to report; health keeps running and says
    // why its stream states are not live.
    status: () => ({
      name: "health",
      state,
      detail: state === "running" && go2rtcDown ? "go2rtc stream API unreachable" : null,
    }),
    cameraStatus(cameraId) {
      const cam = tracks.get(cameraId);
      return cam
        ? { state: cam.machine.state, sinceMs: cam.machine.sinceMs }
        : { state: "unknown", sinceMs: bootMs };
    },
    streamState: (cameraId, kind) => tracks.get(cameraId)?.streams[kind].state ?? "unknown",
    pollOnce,
    flushHeartbeats,
  };
}

/** Heartbeat minutes of one camera in [from, to), oldest first. */
export function queryStreamHealth(db: Db, query: { cameraId: string; from: number; to: number }) {
  return db
    .select()
    .from(streamHealth)
    .where(
      and(
        eq(streamHealth.cameraId, query.cameraId),
        gte(streamHealth.minuteMs, query.from),
        lt(streamHealth.minuteMs, query.to),
      ),
    )
    .orderBy(asc(streamHealth.minuteMs), asc(streamHealth.streamKind))
    .all()
    .map((row) => ({
      minuteMs: row.minuteMs,
      kind: row.streamKind,
      state: row.state,
      kbps: row.kbps,
      fps: row.fps,
    }));
}

/** systemRoutes.streamHealth (GET /api/health/streams). GET /api/health is the HTTP layer's. */
export function registerHealthRoutes(app: FastifyInstance, services: Services): void {
  registerRoute(app, systemRoutes.streamHealth, (request) => {
    const { db } = services.db;
    const known = db
      .select({ id: cameras.id })
      .from(cameras)
      .where(eq(cameras.id, request.query.cameraId))
      .get();
    if (!known) throw new HttpError(404, "camera_not_found", "no such camera");
    return queryStreamHealth(db, request.query);
  });
}

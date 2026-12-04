import { cameras, recordingSegments, streamHealth } from "@doggodash/db";
import type { RecorderState, ServerEvent } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { createHealth, type HealthMonitor, minuteOf } from "../../src/health/index.js";
import { parseGo2rtcStreams, streamHealthState } from "../../src/health/streams.js";
import { buildHttpServer } from "../../src/http/server.js";
import type { NotifyInput, NotifyService } from "../../src/notify/index.js";
import { type RecorderService, STOPPED_RECORDER } from "../../src/recorder/index.js";
import type { Scheduler } from "../../src/scheduler.js";
import { type Services, stubComponent } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";
import { AUTHED, fakeAuth, fakeClock } from "../notify/fakes.js";

// Credentials-looking source URL as go2rtc reports it: it must never reach logs or the DB.
const SOURCE = "rtsp://devuser:devpass-secret@127.0.0.1:18554/fake-1-main";

type StreamsJson = Record<string, { producers: object[]; consumers: object[] | null }>;

function producer(bytes: number | null): object {
  return bytes === null
    ? { url: SOURCE }
    : {
        id: 2,
        format_name: "rtsp",
        protocol: "rtsp+tcp",
        remote_addr: "127.0.0.1:18554",
        source: SOURCE,
        medias: ["video, recvonly, H264"],
        ...(bytes > 0 ? { bytes_recv: bytes } : {}),
      };
}

const consumer = { id: 1, format_name: "rtsp", protocol: "rtsp+tcp" };

function fakeRecorder() {
  const states = new Map<string, RecorderState>();
  const service: RecorderService = {
    ...stubComponent("recorder"),
    state: (id) => ({ ...STOPPED_RECORDER, ...states.get(id) }),
    async startCamera() {},
    async stopCamera() {},
    openFiles: () => new Set<string>(),
    processes: () => [],
  };
  return {
    service,
    set(id: string, patch: Partial<RecorderState>) {
      states.set(id, { ...STOPPED_RECORDER, ...states.get(id), ...patch });
    },
  };
}

function fakeNotify() {
  const sent: NotifyInput[] = [];
  const service: NotifyService = {
    ...stubComponent("notify"),
    async notify(input) {
      sent.push(input);
    },
    async sendTest() {},
  };
  return { service, sent };
}

describe("go2rtc stream list", () => {
  it("tells connected producers from configured ones and sums their bytes", () => {
    const parsed = parseGo2rtcStreams({
      a_main: { producers: [producer(5000)], consumers: [consumer] },
      a_sub: { producers: [producer(null)], consumers: null },
      b_main: { producers: [producer(0)], consumers: [] },
      junk: "x",
    });
    expect(Object.fromEntries(parsed)).toEqual({
      a_main: { connected: true, bytesRecv: 5000, consumers: 1 },
      a_sub: { connected: false, bytesRecv: 0, consumers: 0 },
      b_main: { connected: true, bytesRecv: 0, consumers: 0 },
    });
    expect(parseGo2rtcStreams(null).size).toBe(0);
  });

  it("derives online, idle, degraded and offline", () => {
    const recording: RecorderState = { ...STOPPED_RECORDER, state: "recording", stream: "main" };
    const idle = { connected: false, bytesRecv: 0, consumers: 0 };
    const waiting = { connected: true, bytesRecv: 10, consumers: 1 };
    const s = (
      kind: "main" | "sub",
      info: typeof idle | undefined,
      receiving = false,
      rec: RecorderState = recording,
    ) => streamHealthState({ kind, info, receiving, recorder: rec });
    expect(s("main", waiting, true)).toBe("online");
    expect(s("main", waiting)).toBe("offline"); // frozen producer
    expect(s("main", idle)).toBe("offline"); // recorder wants it, nothing there
    expect(s("main", idle, false, STOPPED_RECORDER)).toBe("idle");
    expect(s("sub", idle)).toBe("idle");
    expect(s("sub", { ...idle, consumers: 1 })).toBe("offline");
    expect(s("main", undefined)).toBe("offline");
    expect(s("main", idle, false, { ...recording, state: "degraded", stream: "sub" })).toBe(
      "degraded",
    );
  });
});

describe("health monitor", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let clock: ReturnType<typeof fakeClock>;
  let recorder: ReturnType<typeof fakeRecorder>;
  let notify: ReturnType<typeof fakeNotify>;
  let streams: StreamsJson;
  let go2rtcUp: boolean;
  let events: ServerEvent[];
  let health: HealthMonitor;
  let main1: number;

  const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);

  /** fake-1 main delivers `rate` bytes per 5 s poll; fake-1 sub and fake-2 idle. */
  function setMain(bytes: number | null, consumers = 1) {
    streams["fake-1_main"] = {
      producers: [producer(bytes)],
      consumers: Array.from({ length: consumers }, () => consumer),
    };
  }

  async function pollFor(seconds: number, mainBytesPer5s: number) {
    for (let i = 0; i < seconds / 5; i++) {
      clock.advance(5000);
      if (mainBytesPer5s > 0) {
        main1 += mainBytesPer5s;
        setMain(main1);
      }
      await health.pollOnce();
    }
  }

  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
    services = testServices(dir);
    clock = fakeClock(T0);
    reconcileCameras(services.db.db, services.cameras, T0);
    recorder = fakeRecorder();
    notify = fakeNotify();
    go2rtcUp = true;
    main1 = 1000;
    streams = {
      "fake-1_main": { producers: [producer(main1)], consumers: [consumer] },
      "fake-1_sub": { producers: [producer(null)], consumers: null },
      "fake-2_main": { producers: [producer(null)], consumers: null },
      "fake-2_sub": { producers: [producer(null)], consumers: null },
    };
    recorder.set("fake-1", { state: "recording", stream: "main", runId: "r1" });
    // fake-2 stays disabled so it neither alerts nor emits status events here
    services.db.db.update(cameras).set({ enabled: false }).where(eq(cameras.id, "fake-2")).run();
    events = [];
    services.events.subscribe((e) => events.push(e));
    // The poll timer is not under test: start() must not race the polls the tests drive.
    const scheduler = {
      every: (name: string) => ({ name, cancel() {}, runNow: async () => {} }),
      dailyAt: (name: string) => ({ name, cancel() {}, runNow: async () => {} }),
    } as unknown as Scheduler;
    health = createHealth(
      { ...services, clock, scheduler, recorder: recorder.service, notify: notify.service },
      {
        fetch: async (url) => {
          expect(url).toBe("http://127.0.0.1:21984/api/streams");
          if (!go2rtcUp) throw new TypeError("fetch failed");
          return new Response(JSON.stringify(streams), {
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
  });
  afterEach(() => {
    services.db.sqlite.close();
    cleanup();
  });

  function heartbeats(cameraId = "fake-1") {
    return services.db.db
      .select()
      .from(streamHealth)
      .where(eq(streamHealth.cameraId, cameraId))
      .all();
  }

  it("reports unknown before the first poll", () => {
    expect(health.cameraStatus("fake-1")).toEqual({ state: "unknown", sinceMs: T0 });
    expect(health.streamState("fake-1", "main")).toBe("unknown");
    expect(health.cameraStatus("nope").state).toBe("unknown");
  });

  it("derives stream and camera state and writes one heartbeat per stream per minute", async () => {
    await health.pollOnce(); // 12:00:00
    expect(health.cameraStatus("fake-1")).toEqual({ state: "online", sinceMs: T0 });
    expect(health.streamState("fake-1", "main")).toBe("online");
    expect(health.streamState("fake-1", "sub")).toBe("idle");
    expect(health.streamState("fake-2", "main")).toBe("idle");
    expect(events).toContainEqual({
      type: "camera.status",
      cameraId: "fake-1",
      state: "online",
      sinceMs: T0,
    });

    services.db.db
      .insert(recordingSegments)
      .values({
        cameraId: "fake-1",
        streamKind: "main",
        path: "fake-1/2026-12-04/11-59-00.mp4",
        startMs: T0 - 60_000,
        endMs: T0 + 1000,
        durationMs: 61_000,
        bytes: 1,
        fps: 19.9,
        runId: "r1",
        createdMs: T0,
      })
      .run();
    recorder.set("fake-1", { lastSegmentEndMs: T0 + 1000, restarts24h: 0 });
    // 12:00:05 .. 12:00:55: 62 500 bytes per 5 s = 100 kbit/s; one recorder restart
    await pollFor(25, 62_500);
    recorder.set("fake-1", { restarts24h: 1 });
    await pollFor(30, 62_500);
    expect(heartbeats()).toEqual([]); // the minute is still open

    await pollFor(5, 62_500); // 12:01:00 closes 12:00
    const rows = heartbeats();
    expect(rows).toEqual([
      {
        cameraId: "fake-1",
        streamKind: "main",
        minuteMs: T0,
        state: "online",
        kbps: 100,
        fps: 19.9,
        lastSegmentAgeMs: 59_000,
        recorderRestarts: 1,
      },
      {
        cameraId: "fake-1",
        streamKind: "sub",
        minuteMs: T0,
        state: "idle",
        kbps: null,
        fps: null,
        lastSegmentAgeMs: null,
        recorderRestarts: 0,
      },
    ]);
    expect(heartbeats("fake-2").map((r) => [r.streamKind, r.state])).toEqual([
      ["main", "idle"],
      ["sub", "idle"],
    ]);
    expect(JSON.stringify(services.db.db.select().from(streamHealth).all())).not.toContain(
      "devpass",
    );

    // stop() writes the minute in progress; a later write of the same minute updates the row
    await health.stop();
    expect(heartbeats().filter((r) => r.minuteMs === T0 + 60_000)).toHaveLength(2);
    health.flushHeartbeats();
    expect(heartbeats()).toHaveLength(4);
  });

  it("debounces an outage, notifies once it persists and reports the recovery", async () => {
    await health.pollOnce();
    await pollFor(20, 50_000); // healthy until 12:00:20
    // main freezes: producer connected, consumer waiting, no new bytes, no segments
    await pollFor(55, 0);
    expect(health.cameraStatus("fake-1").state).toBe("online");
    expect(health.streamState("fake-1", "main")).toBe("offline");
    await pollFor(5, 0); // 60 s after the last video
    expect(health.cameraStatus("fake-1")).toEqual({ state: "offline", sinceMs: T0 + 20_000 });
    expect(
      events.flatMap((e) => (e.type === "camera.status" ? [[e.cameraId, e.state]] : [])),
    ).toEqual([
      ["fake-1", "online"],
      ["fake-1", "offline"],
    ]);
    await pollFor(115, 0);
    expect(notify.sent).toEqual([]);
    await pollFor(5, 0); // offline for notify_after_s (120 s)
    expect(notify.sent).toEqual([
      {
        kind: "camera_offline",
        cameraId: "fake-1",
        title: "Fake 1 is offline",
        body: "No video from Fake 1 for 3 min.",
        priority: 4,
        dedupeKey: "camera_offline:fake-1",
      },
    ]);
    await pollFor(300, 0);
    expect(notify.sent).toHaveLength(1);

    // video returns at 12:08:25; online after online_after_s (30 s)
    await pollFor(30, 50_000);
    expect(health.cameraStatus("fake-1").state).toBe("offline");
    await pollFor(5, 50_000);
    expect(health.cameraStatus("fake-1")).toEqual({ state: "online", sinceMs: T0 + 505_000 });
    expect(notify.sent[1]).toEqual({
      kind: "camera_online",
      cameraId: "fake-1",
      title: "Fake 1 is back online",
      body: "Fake 1 recovered after 8 min.",
      priority: 3,
      dedupeKey: "camera_online:fake-1",
    });
  });

  it("keeps a camera recording on sub online, with main degraded", async () => {
    recorder.set("fake-1", { state: "degraded", stream: "sub", lastSegmentEndMs: T0 });
    setMain(null, 0);
    let sub = 0;
    for (let i = 0; i < 40; i++) {
      clock.advance(5000);
      sub += 20_000;
      streams["fake-1_sub"] = { producers: [producer(sub)], consumers: [consumer] };
      await health.pollOnce();
    }
    expect(health.cameraStatus("fake-1").state).toBe("online");
    expect(health.streamState("fake-1", "main")).toBe("degraded");
    expect(health.streamState("fake-1", "sub")).toBe("online");

    // closed segments alone count as progress too (go2rtc reports nothing connected)
    streams["fake-1_sub"] = { producers: [producer(null)], consumers: null };
    let end = T0;
    for (let i = 0; i < 60; i++) {
      clock.advance(5000);
      if (i % 6 === 5) {
        end += 30_000;
        recorder.set("fake-1", { lastSegmentEndMs: end });
      }
      await health.pollOnce();
    }
    expect(health.cameraStatus("fake-1").state).toBe("online");
    expect(health.streamState("fake-1", "sub")).toBe("offline");
  });

  it("holds the camera state while go2rtc does not answer", async () => {
    await health.pollOnce();
    expect(health.status().state).toBe("stopped");
    await health.start();
    expect(health.status().state).toBe("running");
    go2rtcUp = false;
    await pollFor(300, 0);
    expect(health.cameraStatus("fake-1").state).toBe("online");
    expect(health.streamState("fake-1", "main")).toBe("offline");
    expect(health.status()).toEqual({
      name: "health",
      state: "running",
      detail: "go2rtc stream API unreachable",
    });
    expect(notify.sent).toEqual([]);
    go2rtcUp = true;
    await pollFor(5, 10_000);
    expect(health.status().detail).toBeNull();
    await health.stop();
  });

  it("treats a disabled camera as unknown and idle, without alerts", async () => {
    await health.pollOnce();
    services.db.db.update(cameras).set({ enabled: false }).where(eq(cameras.id, "fake-1")).run();
    setMain(null, 0);
    await pollFor(600, 0);
    expect(health.cameraStatus("fake-1")).toEqual({ state: "unknown", sinceMs: T0 + 5000 });
    expect(health.streamState("fake-1", "main")).toBe("idle");
    expect(notify.sent).toEqual([]);
    expect(heartbeats().every((r) => r.state === "idle" || r.minuteMs === T0)).toBe(true);
  });
});

describe("GET /api/health/streams", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let app: FastifyInstance;
  const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    services = testServices(dir, { areas: (core) => ({ auth: fakeAuth(core) }) });
    reconcileCameras(services.db.db, services.cameras, T0);
    const rows = [0, 1, 2].flatMap((i) =>
      (["main", "sub"] as const).map((kind) => ({
        cameraId: "fake-1",
        streamKind: kind,
        minuteMs: minuteOf(T0) + i * 60_000,
        state: kind === "main" ? ("online" as const) : ("idle" as const),
        kbps: kind === "main" ? 2048.5 : null,
        fps: kind === "main" ? 20 : null,
        lastSegmentAgeMs: 1000,
        recorderRestarts: 0,
      })),
    );
    services.db.db.insert(streamHealth).values(rows).run();
    app = await buildHttpServer(services, { webRoot: null });
  });
  afterEach(async () => {
    await app.close();
    services.db.sqlite.close();
    cleanup();
  });

  it("returns the minutes in [from, to)", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/health/streams?cameraId=fake-1&from=${T0 + 60_000}&to=${T0 + 180_000}`,
      ...AUTHED,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { minuteMs: T0 + 60_000, kind: "main", state: "online", kbps: 2048.5, fps: 20 },
      { minuteMs: T0 + 60_000, kind: "sub", state: "idle", kbps: null, fps: null },
      { minuteMs: T0 + 120_000, kind: "main", state: "online", kbps: 2048.5, fps: 20 },
      { minuteMs: T0 + 120_000, kind: "sub", state: "idle", kbps: null, fps: null },
    ]);
  });

  it("rejects unknown cameras and oversized ranges", async () => {
    const unknown = await app.inject({
      method: "GET",
      url: `/api/health/streams?cameraId=nope&from=${T0}&to=${T0 + 60_000}`,
      ...AUTHED,
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe("camera_not_found");
    const wide = await app.inject({
      method: "GET",
      url: `/api/health/streams?cameraId=fake-1&from=0&to=${8 * 24 * 3600_000}`,
      ...AUTHED,
    });
    expect(wide.statusCode).toBe(400);
  });
});

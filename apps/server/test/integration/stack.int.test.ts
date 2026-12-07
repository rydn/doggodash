// T15 part A: the whole server (bootServer with every real area: go2rtc, recorders, live proxy,
// PTZ, retention, playback, auth) against the synthetic cameras. Never the real ones.
// Runs with RUN_INT=1 (or full); needs .dev-data/bin/go2rtc and ffmpeg/ffprobe (skips otherwise).
// One stack is shared by the tests below, which run in order (each builds on the footage the
// previous ones left); the last one restarts the server on the same data dir.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { recordingSegments } from "@doggodash/db";
import { type FakeCamera, FPS, GOP, startFakeCamera } from "@doggodash/fake-camera";
import { asc } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createRetention } from "../../src/retention/index.js";
import { type Areas, type Core, createAreas } from "../../src/services.js";
import { tempDir } from "../helpers.js";
import {
  ApiClient,
  executable,
  FFMPEG,
  FFPROBE,
  ffprobe,
  GO2RTC,
  readSetupToken,
  type Stack,
  startStack,
  waitFor,
  webrtcOffer,
  writeConfigs,
} from "./helpers.js";

// Own ports: not the recorder int test's (18754.., 12184..), the live int test's (18854..,
// 12284.., 32984/39554), the fake camera's own test (18654.., 12084..) or `pnpm dev` (18554..).
const FAKE_PORTS = {
  rtsp: 18954,
  go2rtcRtsp: 18955,
  go2rtcApi: 12384,
  control: 12385,
  onvifBase: 12420,
};
const SERVER_GO2RTC = { api: 33984, rtsp: 39654, webrtc: 39655 };
const RTSP_USER = "devuser";
const RTSP_PASS = "devpass-integration";
const SEGMENT_SECONDS = 10;
const CAMERAS = ["fake-1", "fake-2"] as const;

type Segment = typeof recordingSegments.$inferSelect;

function nth<T>(items: readonly T[], i: number): T {
  const item = items[i];
  if (item === undefined) throw new Error(`no item ${i} (have ${items.length})`);
  return item;
}

describe.skipIf(!executable(GO2RTC) || !(existsSync(FFMPEG) || FFMPEG === "ffmpeg"))(
  "server stack against the fake camera",
  () => {
    let tmp: ReturnType<typeof tempDir>;
    let fake: FakeCamera;
    let stack: Stack | null = null;
    let api: ApiClient;
    let recordingsDir: string;
    let runDir: string;
    let configPaths: ReturnType<typeof writeConfigs>;
    /** Bytes the fake statfs pretends something else uses (the retention test moves it). */
    let otherBytes = 0;
    const VOLUME_BYTES = 1e10;
    const started = Date.now();

    const cur = (): Stack => {
      if (!stack) throw new Error("stack is not running");
      return stack;
    };
    const rows = (): Segment[] =>
      stack
        ? stack.server.services.db.db
            .select()
            .from(recordingSegments)
            .orderBy(asc(recordingSegments.startMs))
            .all()
        : [];
    const rowsOf = (cameraId: string) => rows().filter((r) => r.cameraId === cameraId);

    function du(dir: string): number {
      let total = 0;
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const p = join(dir, name);
        const st = statSync(p);
        total += st.isDirectory() ? du(p) : st.size;
      }
      return total;
    }

    function mp4Files(dir: string): string[] {
      const out: string[] = [];
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name !== "_quarantine") out.push(...mp4Files(p));
        } else if (name.endsWith(".mp4")) out.push(p);
      }
      return out;
    }

    /** Real areas, except retention sees a fake 10 GB volume whose use we control. */
    const areas = (core: Core): Areas => {
      const real = createAreas(core);
      real.retention = createRetention(
        { ...core, recorder: real.recorder, notify: real.notify },
        {
          statfs: async () => ({
            totalBytes: VOLUME_BYTES,
            freeBytes: VOLUME_BYTES - otherBytes - du(recordingsDir),
          }),
          hysteresisBytes: 1000,
        },
      );
      return real;
    };

    beforeAll(async () => {
      tmp = tempDir("dd-stack-int-");
      fake = await startFakeCamera({
        light: true,
        ports: FAKE_PORTS,
        go2rtcBin: GO2RTC,
        ffmpegBin: FFMPEG,
        runDir: join(tmp.dir, "fake"),
        credentials: { username: RTSP_USER, password: RTSP_PASS },
        log: () => {},
      });
      const dataDir = join(tmp.dir, "data");
      recordingsDir = join(tmp.dir, "recordings");
      runDir = join(dataDir, "run");
      mkdirSync(recordingsDir, { recursive: true });
      const cam = (n: number) => `  - id: fake-${n}
    name: Fake ${n}
    host: 127.0.0.1
    rtsp: { port: ${FAKE_PORTS.rtsp}, username: ${RTSP_USER}, password: ${RTSP_PASS}, main_path: fake-${n}-main, sub_path: fake-${n}-sub }
    onvif: { port: ${FAKE_PORTS.onvifBase + n - 1} }`;
      configPaths = writeConfigs(
        tmp.dir,
        `version: 1
data_dir: ${dataDir}
recordings:
  dir: ${recordingsDir}
  segment_seconds: ${SEGMENT_SECONDS}
  retention_days: 14
  # The fake volume is 10 GB: no free-space pressure until the guard test sets a threshold.
  min_free_gib: 0
  min_free_percent: 0
  # All footage here is minutes old; let the guard test prove deletion (production floor is 24 h).
  guard_min_age_hours: 0
http: { host: 127.0.0.1, port: 18980, allowed_clients: [loopback] }
go2rtc:
  binary: ${GO2RTC}
  api_port: ${SERVER_GO2RTC.api}
  rtsp_port: ${SERVER_GO2RTC.rtsp}
  webrtc_listen: "127.0.0.1:${SERVER_GO2RTC.webrtc}"
ffmpeg: { ffmpeg: ${FFMPEG}, ffprobe: ${FFPROBE} }
log_level: info
`,
        `version: 1\ncameras:\n${cam(1)}\n${cam(2)}\n`,
      );
      stack = await startStack(configPaths, areas);
      api = new ApiClient(stack.origin);
    }, 60_000);

    afterAll(async () => {
      await stack?.stop().catch(() => {});
      await fake?.stop();
      // Leave the temp dir for a failed run only when asked (debugging).
      if (process.env["KEEP_INT_TMP"] !== "1") tmp?.cleanup();
      else console.log(`integration temp dir kept: ${tmp.dir}`);
      console.log(`stack integration runtime ${Math.round((Date.now() - started) / 1000)} s`);
    }, 60_000);

    it("boots, takes the setup token and signs in", async () => {
      const state = await api.get<{ setupRequired: boolean }>("/api/auth/state");
      expect(state.body.setupRequired).toBe(true);
      const setup = await api.post("/api/auth/setup", {
        setupToken: readSetupToken(runDir),
        username: "admin",
        password: "correct horse battery",
      });
      expect(setup.status).toBe(204);
      expect(api.cookie).toMatch(/^dd_session=/);
      const after = await api.get<{ authenticated: boolean }>("/api/auth/state");
      expect(after.body.authenticated).toBe(true);
      expect(stack?.server.services.go2rtc.version()).toBe("1.10.0");
    }, 30_000);

    it("records contiguous segments for both cameras", async () => {
      const services = cur().server.services;
      await waitFor(
        () => CAMERAS.every((id) => services.recorder.state(id).state === "recording"),
        30_000,
        "both recorders recording",
      );
      await waitFor(
        () => CAMERAS.every((id) => rowsOf(id).length >= 3),
        75_000,
        "3 segments per camera",
        500,
      );
      for (const id of CAMERAS) {
        const segs = rowsOf(id).slice(0, 3);
        for (const s of segs) {
          expect(s).toMatchObject({
            streamKind: "main",
            videoCodec: "h264",
            audioCodec: "aac",
            width: 1280,
            height: 720,
          });
          expect(s.durationMs).toBeGreaterThan(0);
          expect(s.durationMs).toBeLessThanOrEqual((SEGMENT_SECONDS + 3) * 1000);
          expect(existsSync(join(recordingsDir, s.path))).toBe(true);
        }
        expect(segs.slice(1).map((s) => s.hasGap)).toEqual([false, false]);
        // The API agrees: no gaps between the first and third segment.
        const from = nth(segs, 0).startMs;
        const to = nth(segs, 2).endMs;
        const tl = await api.get<{ segments: unknown[]; gaps: { startMs: number }[] }>(
          `/api/recordings/${id}/timeline?from=${from}&to=${to}`,
        );
        expect(tl.status).toBe(200);
        expect(tl.body.segments.length).toBeGreaterThanOrEqual(3);
        expect(tl.body.gaps).toEqual([]);
        // A real file plays: ffprobe sees h264 + aac.
        const probe = await ffprobe(join(recordingsDir, nth(segs, 1).path));
        expect(probe.streams.map((st) => st.codec_name).sort()).toEqual(["aac", "h264"]);
      }
      // Recorders read go2rtc's restream: one RTSP session per camera so far.
      const status = await fake.status();
      for (const c of status.cameras) expect(c.sessions).toBeLessThanOrEqual(2);
    }, 120_000);

    it("answers a WebRTC offer through the live WS proxy and keeps <= 2 sessions per camera", async () => {
      const wsOrigin = cur().origin;
      const sockets: WebSocket[] = [];
      try {
        // Two viewers on fake-1's sub and one on its main: go2rtc must share the sessions.
        const offers = [
          ["fake-1", "sub"],
          ["fake-1", "sub"],
          ["fake-1", "main"],
          ["fake-2", "sub"],
        ] as const;
        for (const [cameraId, kind] of offers) {
          const ws = new WebSocket(
            `${wsOrigin.replace("http", "ws")}/api/live/${cameraId}/${kind}/ws`,
            { headers: { origin: wsOrigin, cookie: api.cookie ?? "" } },
          );
          sockets.push(ws);
          const answer = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`no answer for ${cameraId}/${kind}`)),
              20_000,
            );
            ws.on("message", (data, isBinary) => {
              if (isBinary) return;
              const msg = JSON.parse(data.toString()) as { type: string; value: string };
              if (msg.type === "webrtc/answer") {
                clearTimeout(timer);
                resolve(msg.value);
              } else if (msg.type === "error") {
                clearTimeout(timer);
                reject(new Error(msg.value));
              }
            });
            ws.once("open", () =>
              ws.send(JSON.stringify({ type: "webrtc/offer", value: webrtcOffer() })),
            );
            ws.once("error", reject);
            ws.once("unexpected-response", (_req, res) =>
              reject(new Error(`upgrade refused ${res.statusCode}`)),
            );
          });
          expect(answer).toMatch(/^v=0/);
          expect(answer).toMatch(/a=fingerprint:sha-256 /);
          expect(answer).toMatch(/m=video /);
          // Candidates only on the configured listener (loopback here), never a public address.
          for (const line of answer.split(/\r?\n/).filter((l) => l.startsWith("a=candidate"))) {
            expect(line).toContain("127.0.0.1");
          }
        }
        // The sessions stay open while go2rtc pulls the streams for the viewers.
        await new Promise((r) => setTimeout(r, 3000));
        const status = await fake.status();
        for (const c of status.cameras) {
          expect(c.sessions, `${c.id} RTSP sessions`).toBeLessThanOrEqual(2);
          for (const [stream, n] of Object.entries(c.consumers)) {
            expect(n, `${stream} consumers`).toBeLessThanOrEqual(1);
          }
        }
        expect(status.cameras.find((c) => c.id === "fake-1")?.sessions).toBe(2);
        expect(cur().server.services.live.activeSessions("fake-1")).toBe(3);
      } finally {
        for (const ws of sockets) ws.close();
      }
      await waitFor(
        () => cur().server.services.live.activeSessions() === 0,
        10_000,
        "live sessions closed",
      );
    }, 90_000);

    it("does a PTZ round trip and logs the poses", async () => {
      type PtzState = {
        position: { pan: number; tilt: number } | null;
        moving: boolean;
        presets: { id: number; name: string }[];
      };
      const state = await waitFor(
        async () => {
          const res = await api.get<PtzState>("/api/cameras/fake-1/ptz");
          return res.status === 200 && res.body.position && res.body.presets.length >= 3
            ? res.body
            : null;
        },
        30_000,
        "PTZ available",
        500,
      );
      const home = state.presets.find((p) => p.name === "Viewpoint 1");
      if (!home) throw new Error("no Viewpoint 1 preset");
      const start = state.position as { pan: number; tilt: number };

      const move = await api.post("/api/cameras/fake-1/ptz/move", { pan: 1, tilt: 0 });
      expect([200, 204]).toContain(move.status);
      await new Promise((r) => setTimeout(r, 800));
      const stop = await api.post("/api/cameras/fake-1/ptz/stop");
      expect([200, 204]).toContain(stop.status);
      const moved = await waitFor(
        async () => {
          const res = await api.get<PtzState>("/api/cameras/fake-1/ptz");
          return !res.body.moving ? res.body.position : null;
        },
        10_000,
        "stopped after move",
      );
      expect(Math.abs(moved.pan - start.pan)).toBeGreaterThan(0.05);

      const go = await api.post(`/api/cameras/fake-1/ptz/presets/${home.id}/goto`);
      expect([200, 202, 204]).toContain(go.status);
      const back = await waitFor(
        async () => {
          const res = await api.get<PtzState>("/api/cameras/fake-1/ptz");
          const p = res.body.position;
          return !res.body.moving && p && Math.abs(p.pan - start.pan) < 0.01 ? p : null;
        },
        15_000,
        "back on Viewpoint 1",
      );
      expect(Math.abs(back.tilt - start.tilt)).toBeLessThan(0.01);
      expect(fake.ptz["fake-1"]?.position()).toMatchObject({ x: expect.closeTo(start.pan, 2) });

      const log = await api.get<{ event: string; source: string }[]>(
        "/api/cameras/fake-1/pose-log?limit=50",
      );
      const events = log.body.map((e) => e.event);
      expect(events).toEqual(expect.arrayContaining(["move_start", "move_end", "goto_preset"]));
      expect(log.body.find((e) => e.event === "move_start")?.source).toBe("user");
    }, 60_000);

    it("leaves a gap when the camera drops and recovers on its own", async () => {
      const services = cur().server.services;
      const before = rowsOf("fake-1").length;
      fake.faults.inject({ camera: "fake-1", kind: "drop", seconds: 15 });
      await waitFor(
        () =>
          rowsOf("fake-1")
            .slice(before)
            .some((s) => s.hasGap),
        120_000,
        "a segment after the gap",
        500,
      );
      await waitFor(
        () => services.recorder.state("fake-1").state === "recording",
        30_000,
        "recording again",
      );
      const gapSeg = nth(
        rowsOf("fake-1").filter((s, i) => i >= before && s.hasGap),
        0,
      );
      expect(gapSeg.gapBeforeMs).toBeGreaterThan(2000);
      const tl = await api.get<{ gaps: { startMs: number; endMs: number }[] }>(
        `/api/recordings/fake-1/timeline?from=${nth(rowsOf("fake-1"), 0).startMs}&to=${Date.now()}`,
      );
      expect(tl.body.gaps.length).toBeGreaterThanOrEqual(1);
      // fake-2 kept recording through fake-1's fault.
      expect(services.recorder.state("fake-2").state).toBe("recording");
    }, 180_000);

    it("exports a clip that ffprobe can read", async () => {
      const segs = rowsOf("fake-2");
      const fromMs = nth(segs, 0).startMs + 2000;
      const toMs = nth(segs, 2).endMs - 2000;
      const created = await api.post<{ clipId: string }>("/api/clips", {
        cameraId: "fake-2",
        fromMs,
        toMs,
      });
      expect([200, 201, 202]).toContain(created.status);
      const clipId = created.body.clipId;
      const done = await waitFor(
        async () => {
          const res = await api.get<{ state: string; error?: string }>(`/api/clips/${clipId}`);
          if (res.body.state === "failed") throw new Error(`clip failed: ${res.body.error}`);
          return res.body.state === "done" ? res.body : null;
        },
        60_000,
        "clip done",
        500,
      );
      expect(done.state).toBe("done");
      const file = await api.get(`/api/clips/${clipId}/file`);
      expect(file.status).toBe(200);
      const out = join(tmp.dir, "clip.mp4");
      writeFileSync(out, file.raw);
      const probe = await ffprobe(out);
      expect(probe.streams.map((s) => s.codec_name)).toContain("h264");
      const wantS = (toMs - fromMs) / 1000;
      // Stream copy starts at the keyframe at or before fromMs, so the clip may begin up to one
      // GOP early (2.5 s); the end is cut at the first packet at/after toMs. Segment start times
      // come from whole-second file names written when the muxer opens the file, so the DB span
      // used for wantS can differ from the media span by up to ~1 s per boundary.
      const gopS = GOP / FPS;
      const timingSlackS = 2;
      expect(probe.durationS).toBeGreaterThan(wantS - timingSlackS);
      expect(probe.durationS).toBeLessThan(wantS + gopS + timingSlackS);
    }, 90_000);

    it("free-space guard deletes the oldest footage, never an open file", async () => {
      const services = cur().server.services;
      // Threshold 50 % of the fake 10 GB volume; nothing else used yet, so no deletion now.
      const patched = await api.patch("/api/settings", { minFreeGib: 0, minFreePercent: 50 });
      expect(patched.status).toBe(200);
      const threshold = VOLUME_BYTES / 2;
      await new Promise((r) => setTimeout(r, 500));
      const all = rows();
      const oldest = nth(
        [...all].sort((a, b) => a.endMs - b.endMs || a.id - b.id),
        0,
      );
      const open = new Set(services.recorder.openFiles());
      // Pretend free space is half the oldest segment short of the threshold.
      otherBytes = VOLUME_BYTES - du(recordingsDir) - threshold + Math.floor(oldest.bytes / 2);
      const result = await services.retention.runOnce();
      expect(result.deletedSegments).toBeGreaterThanOrEqual(1);
      expect(result.deletedSegments).toBeLessThanOrEqual(2);
      const remaining = new Set(rows().map((r) => r.id));
      expect(remaining.has(oldest.id)).toBe(false);
      expect(existsSync(join(recordingsDir, oldest.path))).toBe(false);
      for (const f of open)
        expect(existsSync(f), `open file ${relative(recordingsDir, f)}`).toBe(true);
      const storage = await api.get<{
        thresholdBytes: number;
        lastRetentionRun: { deletedSegments: number } | null;
      }>("/api/storage");
      expect(storage.body.thresholdBytes).toBe(threshold);
      expect(storage.body.lastRetentionRun?.deletedSegments).toBe(result.deletedSegments);
      otherBytes = 0;
    }, 60_000);

    it("recovers when go2rtc is killed: supervisor restarts it, recorders resume", async () => {
      const services = cur().server.services;
      const pid = services.go2rtc.processStatus().pid;
      expect(pid).toBeGreaterThan(0);
      const restartsBefore = services.go2rtc.processStatus().restarts24h;
      const killedAt = Date.now();
      process.kill(pid as number, "SIGKILL");
      await waitFor(
        () => {
          const st = services.go2rtc.processStatus();
          return st.state === "running" && st.pid !== pid && st.restarts24h > restartsBefore;
        },
        30_000,
        "go2rtc restarted",
      );
      await waitFor(
        () =>
          CAMERAS.every((id) =>
            rowsOf(id).some((s) => s.startMs > killedAt - 1000 && s.createdMs > killedAt),
          ),
        90_000,
        "new segments for both cameras after the go2rtc restart",
        500,
      );
      const st = await fake.status();
      for (const c of st.cameras) expect(c.sessions).toBeLessThanOrEqual(2);
    }, 150_000);

    it("restarts the server on the same data dir and indexes the interrupted segment", async () => {
      const before = rows();
      const lastRun = new Map(
        CAMERAS.map((id) => [id, nth(rowsOf(id), rowsOf(id).length - 1).runId]),
      );
      await cur().stop();
      stack = null;
      const shutdownAt = Date.now();
      // Every file written so far is either indexed or quarantined after the restart.
      stack = await startStack(configPaths, areas);
      api.origin = stack.origin;
      // Sessions survive a restart (they are in the DB).
      const state = await api.get<{ authenticated: boolean }>("/api/auth/state");
      expect(state.body.authenticated).toBe(true);
      await waitFor(
        () =>
          CAMERAS.every((id) =>
            rowsOf(id).some((s) => s.runId !== lastRun.get(id) && s.createdMs > shutdownAt),
          ),
        75_000,
        "new-run segments after the restart",
        500,
      );
      const after = rows();
      expect(after.length).toBeGreaterThan(before.length);
      const indexed = new Set(after.map((r) => join(recordingsDir, r.path)));
      const open = stack.server.services.recorder.openFiles();
      const orphans = mp4Files(recordingsDir).filter((f) => !indexed.has(f) && !open.has(f));
      expect(orphans.map((f) => relative(recordingsDir, f))).toEqual([]);
      // The first segment of the new run is marked as following a gap (or within the threshold).
      for (const id of CAMERAS) {
        const first = rowsOf(id).find(
          (s) => s.runId !== lastRun.get(id) && s.createdMs > shutdownAt,
        );
        expect(first?.gapBeforeMs).not.toBeNull();
      }
      // Secrets never reach the log.
      const log = readFileSync(configPaths.logFile, "utf8");
      expect(log.length).toBeGreaterThan(0);
      expect(log).not.toContain(RTSP_PASS);
    }, 120_000);
  },
);

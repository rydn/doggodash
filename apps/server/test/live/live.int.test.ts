// go2rtc + live proxy end to end against the synthetic cameras (never the real ones).
// Runs with RUN_INT=1 (or full); needs .dev-data/bin/go2rtc and ffmpeg. Own ports, so it runs beside
// `pnpm dev` and the fake camera's own integration test.
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type FakeCamera, startFakeCamera } from "@doggodash/fake-camera";
import { parseCameraConfig, parseServerConfig } from "@doggodash/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/index.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { createGo2rtc } from "../../src/go2rtc/index.js";
import { buildHttpServer } from "../../src/http/server.js";
import { createLive } from "../../src/live/index.js";
import type { Services } from "../../src/services.js";
import { createTalkback } from "../../src/talkback/index.js";
import { tempDir, testServices } from "../helpers.js";
import { connect } from "./fixtures.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const GO2RTC =
  process.env["DOGGODASH_TEST_GO2RTC"] ?? join(REPO_ROOT, ".dev-data", "bin", "go2rtc");
const FFMPEG = existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg";
// Not the recorder int test's 18754/18755/12184/12185/12220: both run in one vitest pass.
const FAKE_PORTS = {
  rtsp: 18854,
  go2rtcRtsp: 18855,
  go2rtcApi: 12284,
  control: 12285,
  onvifBase: 12320,
};

describe.skipIf(!existsSync(GO2RTC))("live view through go2rtc (fake camera)", () => {
  let fake: FakeCamera;
  let services: Services;
  let app: FastifyInstance;
  let origin: string;
  let cleanup: () => void;

  beforeAll(async () => {
    const tmp = tempDir();
    cleanup = tmp.cleanup;
    fake = await startFakeCamera({
      light: true,
      ports: FAKE_PORTS,
      go2rtcBin: GO2RTC,
      ffmpegBin: FFMPEG,
      runDir: join(tmp.dir, "fake"),
      log: () => {},
    });
    const config = parseServerConfig(
      `version: 1
data_dir: ${tmp.dir}/data
recordings: { dir: ${tmp.dir}/data/recordings }
http: { host: 127.0.0.1, port: 18081, allowed_clients: [loopback] }
go2rtc: { binary: ${GO2RTC}, api_port: 32984, rtsp_port: 39554, webrtc_listen: "127.0.0.1:39555" }
ffmpeg: { ffmpeg: ${FFMPEG}, ffprobe: ffprobe }
log_level: silent
`,
      { baseDir: tmp.dir },
    );
    const cam = (n: number) => `  - id: fake-${n}
    name: Fake ${n}
    host: 127.0.0.1
    rtsp: { port: ${FAKE_PORTS.rtsp}, username: dev, password: dev, main_path: fake-${n}-main, sub_path: fake-${n}-sub }
    onvif: { port: ${FAKE_PORTS.onvifBase + n - 1} }`;
    const cameras = parseCameraConfig(`version: 1\ncameras:\n${cam(1)}\n${cam(2)}\n`);
    services = testServices(tmp.dir, {
      areas: (core) => {
        const c = {
          ...core,
          config,
          cameras,
          paths: { ...core.paths, runDir: join(tmp.dir, "run") },
        };
        const go2rtc = createGo2rtc(c);
        const live = createLive({ ...c, go2rtc });
        const auth = {
          ...createAuth(core),
          async authenticate(request: { headers: { cookie?: string | undefined } }) {
            return request.headers.cookie?.includes("dd_session=good")
              ? { id: 1, username: "admin" }
              : null;
          },
        };
        // Not connected: pauseForTalk resolves at once (design-3 s13).
        const analytics = { pauseForTalk: async () => {}, resume: () => {} };
        const talkback = createTalkback({ ...c, go2rtc, live, analytics });
        return { go2rtc, live, talkback, auth };
      },
    });
    Object.assign(services, { config, cameras });
    reconcileCameras(services.db.db, cameras, Date.now());
    await services.go2rtc.start();
    await services.live.start();
    app = await buildHttpServer(services, { webRoot: null });
    await app.listen({ port: 0, host: "127.0.0.1" });
    origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await services?.live.stop();
    await app?.close();
    await services?.go2rtc.stop();
    await fake?.stop();
    services?.db.sqlite.close();
    cleanup?.();
  }, 30_000);

  it("runs go2rtc 1.10.0 on loopback", () => {
    expect(services.go2rtc.status()).toEqual({ name: "go2rtc", state: "running", detail: null });
    expect(services.go2rtc.version()).toBe("1.10.0");
  });

  it("streams MSE through the authenticated proxy using the env credentials", async () => {
    const { ws } = await connect(`${origin.replace("http", "ws")}/api/live/fake-1/sub/ws`, {
      origin,
      cookie: "dd_session=good",
    });
    if (!ws) throw new Error("not connected");
    let codecs = "";
    let bytes = 0;
    const got = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`only ${bytes} bytes`)), 20_000);
      ws.on("message", (data: Buffer, isBinary) => {
        if (!isBinary) {
          const msg = JSON.parse(data.toString()) as { type: string; value: string };
          if (msg.type === "mse") codecs = msg.value;
          if (msg.type === "error") reject(new Error(msg.value));
        } else {
          bytes += data.length;
        }
        if (codecs && bytes > 50_000) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    ws.send(
      JSON.stringify({ type: "mse", value: "avc1.640029,avc1.64002A,avc1.640033,mp4a.40.2,opus" }),
    );
    await got;
    expect(codecs).toMatch(/^video\/mp4; codecs="avc1/);
    const status = await fake.status();
    expect(status.cameras.find((c) => c.id === "fake-1")?.sessions).toBeGreaterThan(0);
    ws.close();
  }, 30_000);

  it("serves a JPEG snapshot of the sub stream", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/live/fake-2/snapshot.jpg",
      cookies: { dd_session: "good" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  }, 30_000);
});

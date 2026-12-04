import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cameras as camerasTable } from "@doggodash/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { createGo2rtc, enabledCameras, type Go2rtcService } from "../../src/go2rtc/index.js";
import type { Services } from "../../src/services.js";
import { tempDir, testServices } from "../helpers.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const GO2RTC =
  process.env["DOGGODASH_TEST_GO2RTC"] ?? join(REPO_ROOT, ".dev-data", "bin", "go2rtc");
const HAVE_GO2RTC = existsSync(GO2RTC);

// Ports of their own, so the test runs beside `pnpm dev` (21984/28554/28555).
const API_PORT = 31984;
const RTSP_PORT = 38554;

function go2rtcFor(services: Services, binary: string): Go2rtcService {
  return createGo2rtc(
    {
      ...services,
      config: {
        ...services.config,
        go2rtc: {
          ...services.config.go2rtc,
          binary,
          api_port: API_PORT,
          rtsp_port: RTSP_PORT,
          webrtc_listen: "127.0.0.1:38555",
        },
      },
    },
    { readyTimeoutMs: 10_000 },
  );
}

describe("go2rtc service", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let go2rtc: Go2rtcService | undefined;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
    services = testServices(dir);
    reconcileCameras(services.db.db, services.cameras, Date.now());
  });
  afterEach(async () => {
    await go2rtc?.stop();
    go2rtc = undefined;
    services.db.sqlite.close();
    cleanup();
  });

  it("builds loopback URLs for known streams", () => {
    go2rtc = go2rtcFor(services, "/nonexistent/go2rtc");
    expect(go2rtc.apiUrl("/api/streams")).toBe(`http://127.0.0.1:${API_PORT}/api/streams`);
    expect(go2rtc.wsUrl("fake-1", "sub")).toBe(`ws://127.0.0.1:${API_PORT}/api/ws?src=fake-1_sub`);
    expect(go2rtc.rtspUrl("fake-2", "main")).toBe(`rtsp://127.0.0.1:${RTSP_PORT}/fake-2_main`);
  });

  it("reports a missing binary through status instead of throwing", async () => {
    go2rtc = go2rtcFor(services, join(dir, "no-such-go2rtc"));
    await go2rtc.start();
    expect(go2rtc.status().state).toBe("error");
    expect(go2rtc.processStatus().state).toBe("failed");
    expect(go2rtc.version()).toBeNull();
    // The config is still written, 0600 and secret-free.
    const file = join(services.paths.runDir, "go2rtc.yaml");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).not.toContain("devpass-secret");
  });

  it("leaves disabled cameras out", () => {
    services.db.db
      .update(camerasTable)
      .set({ enabled: false })
      .where(eq(camerasTable.id, "fake-2"))
      .run();
    expect(enabledCameras(services).map((cam) => cam.id)).toEqual(["fake-1"]);
  });

  it.skipIf(!HAVE_GO2RTC)(
    "runs go2rtc 1.10.0 with credentials only in its env, and reloads",
    async () => {
      const g = go2rtcFor(services, GO2RTC);
      go2rtc = g;
      await g.start();
      expect(go2rtc.status()).toEqual({ name: "go2rtc", state: "running", detail: null });
      expect(go2rtc.version()).toBe("1.10.0");
      expect(go2rtc.processStatus().pid).toBeGreaterThan(0);

      const yaml = readFileSync(join(services.paths.runDir, "go2rtc.yaml"), "utf8");
      expect(yaml).not.toContain("devpass-secret");
      expect(yaml).not.toContain("devuser");

      const streams = async () =>
        (await (
          await fetch(g.apiUrl("/api/streams"), { headers: g.apiHeaders() })
        ).json()) as Record<string, unknown>;
      expect(Object.keys(await streams()).sort()).toEqual([
        "fake-1_main",
        "fake-1_sub",
        "fake-2_main",
        "fake-2_sub",
      ]);
      // go2rtc expanded the DD_* env references (its API masks the resulting userinfo).
      const info = (await (
        await fetch(go2rtc.apiUrl("/api/streams?src=fake-1_main"), { headers: g.apiHeaders() })
      ).json()) as {
        producers?: { url?: string }[];
      };
      expect(info.producers?.[0]?.url).toBe("rtsp://***@127.0.0.1:18554/fake-1-main");

      // The API demands the per-start login even on loopback and whatever the Host (DNS
      // rebinding), keeps it out of go2rtc.yaml, and serves only the paths DoggoDash uses.
      const auth = g.apiHeaders()["authorization"] ?? "";
      const password = Buffer.from(auth.replace(/^Basic /, ""), "base64")
        .toString()
        .split(":")[1];
      expect(password?.length).toBeGreaterThanOrEqual(32);
      expect(yaml).not.toContain(password);
      expect(services.secrets.redact(`pw=${password}`)).not.toContain(password);
      const status = async (path: string, init: RequestInit = {}) => {
        const res = await fetch(g.apiUrl(path), init);
        await res.body?.cancel();
        return res.status;
      };
      expect(await status("/api/streams")).toBe(401);
      expect(await status("/api/streams", { headers: { host: "attacker.example:1984" } })).toBe(
        401,
      );
      expect(await status("/api/frame.jpeg?src=fake-1_main")).toBe(401);
      expect(await status("/api/config", { method: "PATCH", body: "streams: {}" })).toBe(401);
      expect(
        await status("/api/streams", {
          headers: { ...g.apiHeaders(), host: "attacker.example:1984" },
        }),
      ).toBe(200);
      expect(await status("/api/config", { headers: g.apiHeaders() })).toBe(404);

      services.db.db
        .update(camerasTable)
        .set({ enabled: false })
        .where(eq(camerasTable.id, "fake-2"))
        .run();
      await go2rtc.reload();
      expect(go2rtc.status().state).toBe("running");
      expect(Object.keys(await streams()).sort()).toEqual(["fake-1_main", "fake-1_sub"]);

      await go2rtc.stop();
      expect(go2rtc.processStatus().state).toBe("stopped");
    },
    30_000,
  );
});

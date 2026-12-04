import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { cameras } from "@doggodash/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootServer } from "../src/app.js";
import { createLogger } from "../src/log.js";
import { Secrets } from "../src/secrets.js";
import { type Areas, type Core, createAreas, STOP_ORDER } from "../src/services.js";
import { tempDir } from "./helpers.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/** config/server.dev.yaml with its data under `dataDir` (not the repo's .dev-data). */
function devServerConfig(dataDir: string): string {
  return readFileSync(join(REPO, "config/server.dev.yaml"), "utf8")
    .replace(/^data_dir: .*$/m, `data_dir: ${dataDir}`)
    .replace(/^ {2}dir: .*$/m, `  dir: ${dataDir}/recordings`)
    .replace(/^log_level: .*$/m, "log_level: info");
}

function writeConfigs(dir: string): { server: string; cameras: string } {
  const server = join(dir, "server.yaml");
  const cams = join(dir, "cameras.yaml");
  writeFileSync(server, devServerConfig(join(dir, "data")));
  writeFileSync(cams, readFileSync(join(REPO, "config/cameras.dev.yaml"), "utf8"), { mode: 0o600 });
  chmodSync(cams, 0o600);
  return { server, cameras: cams };
}

function quietLogger(secrets: Secrets) {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { handle: createLogger({ secrets, stream }), lines };
}

describe("bootServer", () => {
  let dir: string;
  let cleanup: () => void;
  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
  });
  afterEach(() => cleanup());

  it("boots on the dev config with an empty data dir and shuts down in order", async () => {
    const paths = writeConfigs(dir);
    const secrets = new Secrets();
    const { handle, lines } = quietLogger(secrets);
    const steps: string[] = [];
    const stopped: string[] = [];
    const server = await bootServer({
      logger: handle,
      secrets,
      serverConfigPath: paths.server,
      cameraConfigPath: paths.cameras,
      env: {},
      port: 0,
      http: { webRoot: null },
      onShutdownStep: (s) => steps.push(s),
      createAreas: (core: Core) => {
        const areas = createAreas(core);
        for (const name of Object.keys(areas) as (keyof Areas)[]) {
          const area = areas[name];
          const stop = area.stop.bind(area);
          area.stop = async () => {
            stopped.push(name);
            await stop();
          };
        }
        return areas;
      },
    });

    expect(server.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await fetch(`${server.address}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const denied = await fetch(`${server.address}/api/cameras`);
    expect(denied.status).toBe(401);

    const data = join(dir, "data");
    expect(existsSync(join(data, "db", "doggodash.sqlite"))).toBe(true);
    for (const sub of ["backups", "run", "exports", "bin"])
      expect(existsSync(join(data, sub))).toBe(true);
    const rows = server.services.db.db.select().from(cameras).all();
    expect(rows.map((r) => r.id)).toEqual(["fake-1", "fake-2"]);
    // dev/dev: too short to mask as literals. Only go2rtc's random per-start API login (user,
    // password, Basic token) is registered.
    expect(secrets.values).toHaveLength(3);
    expect(secrets.values).not.toContain("dev");
    const token = server.services.go2rtc.apiHeaders()["authorization"] ?? "";
    expect(secrets.values).toContain(token.replace(/^Basic /, ""));
    // Honest states without binaries or cameras: no go2rtc in the temp data dir/bin, so every
    // ffmpeg is in backoff (or "error" when ffmpeg is not on PATH) and PTZ cannot connect.
    const state = (name: keyof Areas) => server.services[name].status().state;
    expect(server.services.go2rtc.status()).toMatchObject({ state: "error" });
    expect(server.services.go2rtc.status().detail).toMatch(/ENOENT/);
    expect(["degraded", "error"]).toContain(state("recorder"));
    expect(["running", "degraded"]).toContain(state("ptz"));
    for (const name of [
      "auth",
      "health",
      "live",
      "talkback",
      "playback",
      "retention",
      "backup",
      "notify",
      "system",
    ] as const) {
      expect(state(name), name).toBe("running");
    }
    expect(lines.join("")).toContain('"msg":"area status"');

    await server.shutdown("test");
    await server.shutdown("again"); // idempotent
    expect(steps).toEqual(["http", "scheduler", "areas", "db", "done"]);
    expect(stopped).toEqual([...STOP_ORDER]);
    expect(stopped.indexOf("recorder")).toBeLessThan(stopped.indexOf("go2rtc"));
    expect(server.services.db.sqlite.open).toBe(false);
    await expect(fetch(`${server.address}/api/health`)).rejects.toThrow();
  });

  it("refuses a camera config other users can read", async () => {
    const paths = writeConfigs(dir);
    chmodSync(paths.cameras, 0o644);
    const secrets = new Secrets();
    const { handle } = quietLogger(secrets);
    await expect(
      bootServer({
        logger: handle,
        secrets,
        serverConfigPath: paths.server,
        cameraConfigPath: paths.cameras,
        listen: false,
      }),
    ).rejects.toThrow(/600|permission|mode/i);
    expect(existsSync(join(dir, "data"))).toBe(false);
  });

  it("restarts on an existing database without a backup", async () => {
    const paths = writeConfigs(dir);
    for (let i = 0; i < 2; i++) {
      const secrets = new Secrets();
      const { handle } = quietLogger(secrets);
      const server = await bootServer({
        logger: handle,
        secrets,
        serverConfigPath: paths.server,
        cameraConfigPath: paths.cameras,
        listen: false,
        http: { webRoot: null },
      });
      await server.shutdown("test");
    }
    expect(readFileSync(join(dir, "server.yaml"), "utf8")).toContain("data_dir");
  });

  it("refuses a second server on the same data dir before touching its children", async () => {
    const paths = writeConfigs(dir);
    const boot = () => {
      const secrets = new Secrets();
      const { handle } = quietLogger(secrets);
      return bootServer({
        logger: handle,
        secrets,
        serverConfigPath: paths.server,
        cameraConfigPath: paths.cameras,
        listen: false,
        http: { webRoot: null },
      });
    };
    const first = await boot();
    await expect(boot()).rejects.toThrow(/already running/);
    // The first server is untouched and still holds the lock until it shuts down.
    await first.shutdown("test");
    const again = await boot();
    await again.shutdown("test");
  });
});

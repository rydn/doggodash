// Phase 5 T15: a server with SYNTHETIC statistics for checking the Stats page in a browser under
// the production CSP (the Fastify server serves apps/web/dist with its strict
// Content-Security-Policy; Vite's dev and preview servers send no CSP, so they cannot show a
// violation). No camera, no recording, nobody's dogs ("Dog A" / "Dog B").
//
//   pnpm --filter @doggodash/web build
//   STATS_CSP_PORT=22896 pnpm --filter @doggodash/server exec tsx test/real/stats-csp-server.ts
//
// It boots the whole server on 127.0.0.1 in a temp dir (cameras fake-1 / fake-2 point at ports
// nothing listens on, analytics off), seeds 35 local days of synthetic dog tracks, segments,
// samples, persons, bark episodes, coverage and health, rebuilds the statistics and prints the
// origin and the one-time setup token. Create the account in the browser, open /stats and every
// tab, and read the console for "Content Security Policy" errors. Ctrl-C stops it and deletes the
// temp dir.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bootServer } from "../../src/app.js";
import { DEFAULT_WEB_ROOT } from "../../src/http/static.js";
import { createLogger } from "../../src/log.js";
import { Secrets } from "../../src/secrets.js";
import type { StatsRunner } from "../../src/stats/index.js";
import { addDays, dayBounds, daysBetween, hostTimeZone, localDayOf } from "../../src/stats/time.js";
import { tempDir } from "../helpers.js";
import { GO2RTC, readSetupToken } from "../integration/helpers.js";
import {
  addCoverage,
  addDogTrack,
  addEpisode,
  addHealth,
  addOtherTrack,
  addPreset,
  at,
  CAMERAS,
  insertDogs,
} from "../stats/fixture.js";

const PORT = Number(process.env["STATS_CSP_PORT"] ?? 22896);
const DAYS = 35;
const MIN = 60_000;

const tmp = tempDir("dd-stats-csp-");
const recordings = join(tmp.dir, "recordings");
mkdirSync(recordings, { recursive: true });
const serverYaml = join(tmp.dir, "server.yaml");
const camerasYaml = join(tmp.dir, "cameras.yaml");
writeFileSync(
  serverYaml,
  `version: 1
data_dir: ${join(tmp.dir, "data")}
recordings: { dir: ${recordings}, retention_days: 14, min_free_gib: 0, min_free_percent: 0 }
http: { host: 127.0.0.1, port: ${PORT}, allowed_clients: [loopback] }
go2rtc: { binary: ${GO2RTC}, api_port: 22897, rtsp_port: 22898, webrtc_listen: "127.0.0.1:22899" }
analytics: { enabled: false }
log_level: warn
`,
  { mode: 0o600 },
);
writeFileSync(
  camerasYaml,
  `version: 1
cameras:
${CAMERAS.map(
  (id, i) => `  - id: ${id}
    name: Fake ${i + 1}
    host: 127.0.0.1
    rtsp: { port: ${22900 + i}, username: devuser, password: devpass-csp, main_path: ${id}-main, sub_path: ${id}-sub }
    onvif: { port: ${22910 + i} }
`,
).join("")}`,
  { mode: 0o600 },
);

const secrets = new Secrets();
const logger = createLogger({ secrets, file: join(tmp.dir, "server.log") });
const server = await bootServer({
  logger,
  secrets,
  serverConfigPath: serverYaml,
  cameraConfigPath: camerasYaml,
  env: {},
  http: { webRoot: DEFAULT_WEB_ROOT },
});

const { services } = server;
const tz = services.stats.timezone() || hostTimeZone();
const today = localDayOf(Date.now(), tz);
const first = addDays(today, -(DAYS - 1));
const handle = services.db;
const { db } = handle;
handle.sqlite.transaction(() => {
  const { dogA, dogB } = insertDogs(db);
  const presets = Object.fromEntries(CAMERAS.map((c) => [c, addPreset(db, c, "home")]));
  daysBetween(first, today).forEach((day, d) => {
    const { startMs } = dayBounds(day, tz);
    const endMs = Math.min(dayBounds(day, tz).endMs, Date.now() - 10 * MIN);
    for (const cam of CAMERAS) {
      addHealth(handle, cam, startMs, endMs, "online", ["main", "sub"]);
      addCoverage(db, "analytics", { cameraId: cam, startMs, endMs, state: "analysing" });
      addCoverage(db, "audio", { cameraId: cam, startMs, endMs, state: "listening" });
      let i = 0;
      // A little variation per day, and a loud evening on the last full day (an anomaly).
      const busy = 20 + ((d * 7) % 11);
      for (let t = at(day, "07:00", tz); t < at(day, "22:00", tz); t += busy * MIN, i++) {
        if (t + 5 * MIN > endMs) break;
        const dog = i % 2 === 0 ? dogA : dogB;
        const trackId = addDogTrack(db, {
          cameraId: cam,
          startMs: t,
          endMs: t + 5 * MIN,
          presetId: presets[cam] ?? null,
          auto: { status: "dog", dogId: dog },
          embeddings: 6,
          sampleStepMs: 5000,
          box: { x: 0.1 + (i % 7) * 0.1, y: 0.3 + (i % 3) * 0.1, w: 0.1, h: 0.2 },
          segments: [
            { state: "walking", startMs: t, endMs: t + 2 * MIN, meanSpeed: 0.5 },
            { state: "stationary", startMs: t + 2 * MIN, endMs: t + 4 * MIN, meanSpeed: 0 },
            { state: "running", startMs: t + 4 * MIN, endMs: t + 5 * MIN, meanSpeed: 2 },
          ],
        });
        const loud = d === DAYS - 2 && t >= at(day, "19:00", tz);
        if (i % 3 === 0 || loud) {
          addEpisode(db, {
            cameraId: cam,
            startMs: t + 30_000,
            endMs: t + (loud ? 240_000 : 60_000),
            barkCount: loud ? 40 : 6,
            attribution: "visible",
            trackId,
          });
        }
        if (i % 4 === 0) {
          addOtherTrack(db, {
            cameraId: cam,
            class: "person",
            startMs: t + MIN,
            endMs: t + 4 * MIN,
            presetId: presets[cam] ?? null,
            sampleStepMs: 5000,
          });
        }
      }
    }
  });
})();

const stats = services.stats as StatsRunner;
const t0 = performance.now();
await stats.rebuild(first, today);
await stats.idle();
console.log(
  `rebuilt ${DAYS} days in ${Math.round(performance.now() - t0)} ms (timezone ${tz})\n` +
    `origin ${server.address}\nsetup token ${readSetupToken(join(tmp.dir, "data", "run"))}`,
);

const stop = async () => {
  await server.shutdown("signal");
  logger.close();
  tmp.cleanup();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

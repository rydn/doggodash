// Digest of a busy day of 4 cameras (docs/summaries-design.md section 4: a day x 4 cameras under
// 150 ms with a yield between cameras): 3 days of one-minute segments with facts, a dog, person or
// cat track every 2 minutes per camera (dog tracks captioned, a behaviour segment on every other
// one), a bark episode every 6 minutes and 400 identity spans, a quarter of them held out. Neither
// buildDigest nor GET digest (with prose on and a provider that never answers) may block the event
// loop for 200 ms or more, and GET digest answers at once with prose null. Built with prepared
// statements in one transaction so the file runs in seconds.
import { createHash } from "node:crypto";
import { DOG_KEY_HIDDEN } from "@doggodash/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDigest } from "../../src/digest/build.js";
import { dayBounds } from "../../src/stats/time.js";
import { insertCamera } from "../retention/helpers.js";
import {
  DAY,
  type DigestFixture,
  HOUR,
  MIN,
  NOW,
  openDigestFixture,
  putDay,
  putHousehold,
  TZ,
  YESTERDAY,
} from "./fixture.js";

const CAMERAS = ["fake-1", "fake-2", "fake-3", "fake-4"];
const DAYS = 3;
const MAX_BLOCK_MS = 200;
const SHA = createHash("sha256").update("m").digest("hex");

function populate(f: DigestFixture) {
  for (const id of CAMERAS.slice(2)) insertCamera(f.handle.db, id);
  const { sqlite } = f.handle;
  const seg = sqlite.prepare(
    `INSERT INTO recording_segments (camera_id, stream_kind, path, start_ms, end_ms, duration_ms,
       bytes, run_id, created_ms) VALUES (?, 'main', ?, ?, ?, 60000, 1000000, 'run', ?)`,
  );
  const act = sqlite.prepare(
    `INSERT INTO segment_activity (segment_id, camera_id, start_ms, end_ms, analysed_ms, motion_ms,
       motion_peak, classes, bark_ms, computed_ms, version)
     VALUES (?, ?, ?, ?, 60000, ?, 0, ?, 0, ?, 1)`,
  );
  const track = sqlite.prepare(
    `INSERT INTO tracks (uuid, camera_id, class, boot_id, start_ms, end_ms, last_seen_ms,
       max_score, best_ts_ms, best_x, best_y, best_w, best_h, created_ms, moving_ms,
       stationary_ms, end_reason)
     VALUES (?, ?, ?, 'boot', ?, ?, ?, 0.9, ?, 0, 0, 0.1, 0.1, ?, 1000, 1000, 'lost')`,
  );
  const bark = sqlite.prepare(
    `INSERT INTO bark_episodes (uuid, camera_id, boot_id, start_ms, end_ms, end_reason, kind,
       tagger, review, created_ms) VALUES (?, ?, 'boot', ?, ?, 'quiet', 'bark', 'tone',
       'unreviewed', ?)`,
  );
  const caption = sqlite.prepare(
    `INSERT INTO captions (subject_kind, subject_id, camera_id, start_ms, end_ms, text, behaviours,
       dogs_visible, model, model_sha256, prompt_version, latency_ms, created_ms)
     VALUES (?, ?, ?, ?, ?, 'The dog digs by the fence.', '{"digging":0.8}', 1, 'm', ?, 1, 900,
       ?)`,
  );
  const behaviour = sqlite.prepare(
    `INSERT INTO behaviour_segments (track_id, dog_id, camera_id, kind, start_ms, end_ms,
       confidence, head_sha) VALUES (?, ?, ?, ?, ?, ?, 0.8, ?)`,
  );
  const span = sqlite.prepare(
    `INSERT INTO identity_spans (camera_id, start_ms, end_ms, complete, held_out, created_ms,
       updated_ms) VALUES (?, ?, ?, 1, ?, ?, ?)`,
  );
  const kinds = ["eating", "digging", "toileting"];
  const start = NOW - DAYS * DAY;
  let n = 0;
  sqlite.transaction(() => {
    for (let t = start; t < NOW - MIN; t += MIN) {
      for (const cameraId of CAMERAS) {
        const r = seg.run(cameraId, `${cameraId}/${t}.mp4`, t, t + MIN, t + MIN);
        const i = n++;
        const classes = i % 5 === 0 ? '{"dog":{"seenMs":20000,"movingMs":8000}}' : "{}";
        act.run(r.lastInsertRowid, cameraId, t, t + MIN, i % 3 === 0 ? 1000 : 0, classes, t + MIN);
      }
    }
    for (const cameraId of CAMERAS) {
      for (let t = start, k = 0; t < NOW - MIN; t += 2 * MIN, k++) {
        const cls = k % 3 === 0 ? "dog" : k % 3 === 1 ? "person" : "cat";
        const r = track.run(`${cameraId}-${k}`, cameraId, cls, t, t + 30_000, t + 30_000, t, t);
        if (cls === "dog") {
          caption.run("track", r.lastInsertRowid, cameraId, t, t + 30_000, SHA, t + MIN);
          if (k % 2 === 0) {
            const dogId = k % 4 === 0 ? f.dogA : f.dogB;
            const kind = kinds[k % kinds.length] ?? "eating";
            behaviour.run(r.lastInsertRowid, dogId, cameraId, kind, t, t + 20_000, SHA);
          }
        }
        if (k % 3 === 0) {
          const b = bark.run(`${cameraId}-b${k}`, cameraId, t + MIN, t + MIN + 4000, t);
          if (k % 9 === 0) {
            caption.run("bark", b.lastInsertRowid, cameraId, t + MIN, t + MIN + 4000, SHA, t + MIN);
          }
        }
      }
    }
    // 10-minute review spans, one in four held out, a tenth of them on every camera.
    const spans = 400;
    const step = Math.floor((DAYS * DAY) / spans);
    for (let k = 0; k < spans; k++) {
      const t = start + k * step;
      const cameraId = k % 10 === 0 ? null : (CAMERAS[k % CAMERAS.length] ?? "fake-1");
      span.run(cameraId, t, t + 10 * MIN, k % 4 === 0 ? 1 : 0, t, t);
    }
  })();
  putHousehold(f.handle, YESTERDAY, { barkEpisodes: 960 });
  putDay(f.handle, YESTERDAY, f.dogA, { visibleMs: 5 * HOUR, activeMs: 2 * HOUR });
  putDay(f.handle, YESTERDAY, f.dogB, { visibleMs: 4 * HOUR, activeMs: HOUR });
  putDay(f.handle, YESTERDAY, DOG_KEY_HIDDEN, { visibleMs: HOUR, activeMs: 20 * MIN });
}

/** Run `fn`, returning its result and the longest stretch the event loop was blocked. */
async function longestBlock<T>(fn: () => Promise<T>): Promise<{ value: T; blockMs: number }> {
  let last = performance.now();
  let blockMs = 0;
  let running = true;
  const probe = () => {
    const now = performance.now();
    blockMs = Math.max(blockMs, now - last);
    last = now;
    if (running) setImmediate(probe);
  };
  setImmediate(probe);
  const value = await fn();
  probe();
  running = false;
  return { value, blockMs };
}

describe("digest of a busy day of 4 cameras", () => {
  let f: DigestFixture;

  beforeAll(() => {
    f = openDigestFixture(NOW);
    populate(f);
  }, 60_000);
  afterAll(async () => {
    await f.service.stop();
    f.cleanup();
  });

  it("builds the digest without blocking", async () => {
    const { value, blockMs } = await longestBlock(() =>
      buildDigest(f.handle, { settings: f.settings, nowMs: NOW, timezone: TZ }, YESTERDAY),
    );
    const { digest } = value;
    expect(digest.cameras.map((c) => c.cameraId)).toEqual(CAMERAS);
    for (const camera of digest.cameras) {
      expect(camera.recording.recordedMs).toBeGreaterThan(dayBounds(YESTERDAY, TZ).lengthMs - HOUR);
    }
    expect(digest.captions.length).toBeGreaterThan(0);
    expect(blockMs).toBeLessThan(MAX_BLOCK_MS);
  });

  it("answers GET digest at once with prose null while the prose call hangs", async () => {
    f.setVlm({ enabled: true, provider: "local", digestProse: true });
    // A provider that answers only when aborted (stop() in afterAll).
    f.prose.mockImplementation(
      (_input, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const started = performance.now();
    const { value, blockMs } = await longestBlock(() => f.service.digest(YESTERDAY));
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(value.prose).toBeNull();
    expect(value.cameras).toHaveLength(CAMERAS.length);
    expect(f.prose).toHaveBeenCalledTimes(1);
    expect(blockMs).toBeLessThan(MAX_BLOCK_MS);
  });
});

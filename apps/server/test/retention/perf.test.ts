// Review R6: the tiers report and the guard order rank every segment. On a month of footage of
// 4 cameras (172,800 one-minute segments, ~25k tracks) that blocked the event loop for 1.5-1.9 s
// each; now the dog policy is one indexed probe per segment and the ranking runs in id chunks
// that yield to the event loop.
import type { DbHandle } from "@doggodash/db";
import type { Settings } from "@doggodash/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTierRanker, tierUsage } from "../../src/retention/tiers.js";
import { memoryDb, tempDir, testServices } from "../helpers.js";
import { DAY, insertCamera, MIN } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const CAMERAS = ["cam-1", "cam-2", "cam-3", "cam-4"];
const DAYS = 30;
/** Longest the event loop may stay blocked by one call (generous for slow CI runners). */
const MAX_BLOCK_MS = 400;

function populate(handle: DbHandle) {
  for (const id of CAMERAS) insertCamera(handle.db, id);
  const { sqlite } = handle;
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
  let n = 0;
  sqlite.transaction(() => {
    const start = NOW - DAYS * DAY;
    // Segments of all cameras interleaved in time, like the recorder writes them.
    for (let t = start; t < NOW - MIN; t += MIN) {
      for (const cameraId of CAMERAS) {
        const r = seg.run(cameraId, `${cameraId}/${t}.mp4`, t, t + MIN, t + MIN);
        const i = n++;
        const classes = i % 7 === 0 ? '{"person":{"seenMs":5000,"movingMs":2000}}' : "{}";
        act.run(r.lastInsertRowid, cameraId, t, t + MIN, i % 3 === 0 ? 1000 : 0, classes, t + MIN);
      }
    }
    // ~206 tracks per camera and day, a third of them dogs.
    for (const cameraId of CAMERAS) {
      for (let t = start, k = 0; t < NOW - MIN; t += 7 * MIN, k++) {
        const cls = k % 3 === 0 ? "dog" : k % 3 === 1 ? "person" : "cat";
        track.run(`${cameraId}-${k}`, cameraId, cls, t, t + 30_000, t + 30_000, t, t + 30_000);
      }
    }
  })();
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

describe("tiers on a month of footage of 4 cameras", () => {
  let handle: DbHandle;
  let settings: Settings;

  beforeAll(() => {
    handle = memoryDb();
    populate(handle);
    const { dir, cleanup } = tempDir("dd-tiers-perf-");
    settings = testServices(dir).settings.get();
    cleanup();
  }, 120_000);
  afterAll(() => handle.sqlite.close());

  it("ranks the guard order without blocking the event loop", async () => {
    const { value: order, blockMs } = await longestBlock(() =>
      createTierRanker(handle, settings, NOW).guardOrder(NOW - DAY),
    );
    expect(order.length).toBeGreaterThan(160_000);
    expect(blockMs).toBeLessThan(MAX_BLOCK_MS);
  }, 60_000);

  it("reports tier usage without blocking the event loop", async () => {
    const { value: usage, blockMs } = await longestBlock(() =>
      tierUsage(handle, settings, NOW, CAMERAS),
    );
    const segments = usage.reduce((sum, c) => sum + c.tiers.reduce((s, t) => s + t.segments, 0), 0);
    expect(segments).toBe(CAMERAS.length * (DAYS * 24 * 60 - 1));
    expect(blockMs).toBeLessThan(MAX_BLOCK_MS);
  }, 60_000);
});

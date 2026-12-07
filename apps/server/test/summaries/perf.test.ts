// Summaries on a month of footage of 4 cameras (172,800 one-minute segments with facts, ~35k
// tracks, bark episodes and captions): no call blocks the event loop for more than 200 ms
// (docs/summaries-design.md section 4). The fixture is built with prepared statements in one
// transaction so the file stays fast.
import { createHash } from "node:crypto";
import type { DbHandle } from "@doggodash/db";
import type { Settings } from "@doggodash/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordingDays } from "../../src/summaries/days.js";
import { recordingActivity } from "../../src/summaries/recording.js";
import { windowSummary } from "../../src/summaries/window.js";
import { memoryDb, tempDir, testServices } from "../helpers.js";
import { DAY, insertCamera, MIN } from "../retention/helpers.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const CAMERAS = ["fake-1", "fake-2", "fake-3", "fake-4"];
const DAYS = 30;
const MAX_BLOCK_MS = 200;
const SHA = createHash("sha256").update("m").digest("hex");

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
  const bark = sqlite.prepare(
    `INSERT INTO bark_episodes (uuid, camera_id, boot_id, start_ms, end_ms, end_reason, kind,
       tagger, review, created_ms) VALUES (?, ?, 'boot', ?, ?, 'quiet', 'bark', 'tone',
       'unreviewed', ?)`,
  );
  const caption = sqlite.prepare(
    `INSERT INTO captions (subject_kind, subject_id, camera_id, start_ms, end_ms, text, behaviours,
       dogs_visible, model, model_sha256, prompt_version, latency_ms, created_ms)
     VALUES ('track', ?, ?, ?, ?, 'The dog crosses the lawn.', '{"playing":0.7}', 1, 'm', ?, 1,
       900, ?)`,
  );
  let n = 0;
  sqlite.transaction(() => {
    const start = NOW - DAYS * DAY;
    for (let t = start; t < NOW - MIN; t += MIN) {
      for (const cameraId of CAMERAS) {
        const r = seg.run(cameraId, `${cameraId}/${t}.mp4`, t, t + MIN, t + MIN);
        const i = n++;
        const classes = i % 7 === 0 ? '{"person":{"seenMs":5000,"movingMs":2000}}' : "{}";
        act.run(r.lastInsertRowid, cameraId, t, t + MIN, i % 3 === 0 ? 1000 : 0, classes, t + MIN);
      }
    }
    // ~206 tracks per camera and day, a third of them dogs (each dog track has a caption);
    // a bark episode every 20 minutes.
    for (const cameraId of CAMERAS) {
      for (let t = start, k = 0; t < NOW - MIN; t += 7 * MIN, k++) {
        const cls = k % 3 === 0 ? "dog" : k % 3 === 1 ? "person" : "cat";
        const r = track.run(`${cameraId}-${k}`, cameraId, cls, t, t + 30_000, t + 30_000, t, t);
        if (cls === "dog") caption.run(r.lastInsertRowid, cameraId, t, t + 30_000, SHA, t + MIN);
        if (k % 3 === 0) bark.run(`${cameraId}-b${k}`, cameraId, t + MIN, t + MIN + 4000, t);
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

describe("summaries on a month of footage of 4 cameras", () => {
  let handle: DbHandle;
  let settings: Settings;

  beforeAll(() => {
    handle = memoryDb();
    populate(handle);
    const { dir, cleanup } = tempDir("dd-summaries-perf-");
    settings = testServices(dir).settings.get();
    cleanup();
  }, 120_000);
  afterAll(() => handle.sqlite.close());

  it("serves 48 h of recording activity per segment without blocking", async () => {
    const { value, blockMs } = await longestBlock(() =>
      recordingActivity(
        handle,
        settings,
        NOW,
        { cameraId: "fake-1", from: NOW - 2 * DAY, to: NOW, step: "segment" },
        null,
      ),
    );
    expect(value.buckets.length).toBeGreaterThan(2800);
    expect(blockMs).toBeLessThan(MAX_BLOCK_MS);
  }, 60_000);

  it("summarises a day of every camera without blocking", async () => {
    const { value, blockMs } = await longestBlock(() =>
      windowSummary(handle, { settings, nowMs: NOW }, { cameraId: null, from: NOW - DAY, to: NOW }),
    );
    expect(value.recording.recordedMs).toBeGreaterThan(4 * (DAY - 2 * MIN));
    expect(value.barks.episodes).toBeGreaterThan(200);
    expect(value.captionCount).toBeGreaterThan(200);
    expect(value.captions).toHaveLength(5);
    expect(blockMs).toBeLessThan(MAX_BLOCK_MS);
  }, 60_000);

  it("lists 30 recording days of every camera without blocking", async () => {
    const { value, blockMs } = await longestBlock(() =>
      recordingDays(handle, settings, NOW, { days: 30 }, "UTC"),
    );
    expect(value.days.length).toBe(30 * CAMERAS.length);
    expect(blockMs).toBeLessThan(MAX_BLOCK_MS);
  }, 60_000);
});

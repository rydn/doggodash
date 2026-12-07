// Caption search at volume (docs/summaries-design.md section 4: 50 000 captions, FTS MATCH plus the
// held-out check per row, < 50 ms): 50 000 captions of 4 cameras over 60 days (a fifth of them on
// bark episodes linked to dog tracks), with 2 000 identity spans and 2 000 audio label spans, half
// of each held out. searchCaptions is synchronous, so no query may take 200 ms or more of the
// event loop, including a 2-letter prefix that matches every caption and a deep keyset page.
// Built with prepared statements in one transaction so the file runs in seconds.
import { createHash } from "node:crypto";
import type { DbHandle } from "@doggodash/db";
import { type CaptionSearchQuery, captionSearchQuerySchema } from "@doggodash/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchCaptions } from "../../src/vlm/search.js";
import { memoryDb } from "../helpers.js";
import { DAY, insertCamera, MIN } from "../retention/helpers.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const CAMERAS = ["fake-1", "fake-2", "fake-3", "fake-4"];
const CAPTIONS = 50_000;
const DAYS = 60;
const SPANS = 2_000;
const MAX_BLOCK_MS = 200;
const SHA = createHash("sha256").update("m").digest("hex");
const TEXTS = [
  "The dog digs by the fence.",
  "A brown dog drinks from the bowl.",
  "Two dogs play with a ball on the lawn.",
  "The dog sleeps on the doormat.",
  "A dog eats from its bowl near the door.",
  "The dog barks at the gate.",
];
const BEHAVIOURS = [
  '{"digging":0.8}',
  '{"drinking":0.7}',
  '{"playing":0.9}',
  '{"sleeping":0.6}',
  '{"eating":0.85}',
  "{}",
];

function populate(handle: DbHandle) {
  for (const id of CAMERAS) insertCamera(handle.db, id);
  const { sqlite } = handle;
  const track = sqlite.prepare(
    `INSERT INTO tracks (uuid, camera_id, class, boot_id, start_ms, end_ms, last_seen_ms,
       max_score, best_ts_ms, best_x, best_y, best_w, best_h, created_ms, moving_ms,
       stationary_ms, end_reason)
     VALUES (?, ?, 'dog', 'boot', ?, ?, ?, 0.9, ?, 0, 0, 0.1, 0.1, ?, 1000, 1000, 'lost')`,
  );
  const bark = sqlite.prepare(
    `INSERT INTO bark_episodes (uuid, camera_id, boot_id, start_ms, end_ms, end_reason, kind,
       tagger, review, created_ms, track_id) VALUES (?, ?, 'boot', ?, ?, 'quiet', 'bark', 'tone',
       'unreviewed', ?, ?)`,
  );
  const caption = sqlite.prepare(
    `INSERT INTO captions (subject_kind, subject_id, camera_id, start_ms, end_ms, text, behaviours,
       dogs_visible, model, model_sha256, prompt_version, latency_ms, created_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'm', ?, 1, 900, ?)`,
  );
  const identity = sqlite.prepare(
    `INSERT INTO identity_spans (camera_id, start_ms, end_ms, complete, held_out, created_ms,
       updated_ms) VALUES (?, ?, ?, 1, ?, ?, ?)`,
  );
  const audio = sqlite.prepare(
    `INSERT INTO audio_label_spans (camera_id, start_ms, end_ms, complete, held_out, created_ms,
       updated_ms) VALUES (?, ?, ?, 1, ?, ?, ?)`,
  );
  const start = NOW - DAYS * DAY;
  const step = Math.floor((DAYS * DAY) / CAPTIONS);
  sqlite.transaction(() => {
    for (let i = 0; i < CAPTIONS; i++) {
      const cameraId = CAMERAS[i % CAMERAS.length] ?? "fake-1";
      const t = start + i * step;
      const trackId = Number(
        track.run(`t${i}`, cameraId, t, t + 30_000, t + 30_000, t, t).lastInsertRowid,
      );
      const text = TEXTS[i % TEXTS.length] ?? "The dog.";
      const behaviours = BEHAVIOURS[i % BEHAVIOURS.length] ?? "{}";
      if (i % 5 === 0) {
        const barkId = Number(bark.run(`b${i}`, cameraId, t, t + 4000, t, trackId).lastInsertRowid);
        caption.run("bark", barkId, cameraId, t, t + 4000, text, behaviours, SHA, t + MIN);
      } else {
        caption.run("track", trackId, cameraId, t, t + 30_000, text, behaviours, SHA, t + MIN);
      }
    }
    // 10-minute review spans spread over the period, every other one held out.
    const spanStep = Math.floor((DAYS * DAY) / SPANS);
    for (let k = 0; k < SPANS; k++) {
      const t = start + k * spanStep;
      const cameraId = CAMERAS[k % CAMERAS.length] ?? "fake-1";
      const heldOut = k % 2;
      identity.run(k % 10 === 0 ? null : cameraId, t, t + 10 * MIN, heldOut, t, t);
      audio.run(cameraId, t + 5 * MIN, t + 15 * MIN, heldOut, t, t);
    }
  })();
}

/** Run `fn`, returning its result and the longest stretch the event loop was blocked. */
async function longestBlock<T>(fn: () => T): Promise<{ value: T; blockMs: number }> {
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
  // Let the probe run once so the measured stretch is the call's own.
  await new Promise((resolve) => setImmediate(resolve));
  const value = fn();
  await new Promise((resolve) => setImmediate(resolve));
  probe();
  running = false;
  return { value, blockMs };
}

const query = (q: Partial<Record<keyof CaptionSearchQuery, unknown>>) =>
  captionSearchQuerySchema.parse(q);

describe("caption search over 50 000 captions", () => {
  let handle: DbHandle;

  beforeAll(() => {
    handle = memoryDb();
    populate(handle);
  }, 60_000);
  afterAll(() => handle.sqlite.close());

  it("has the volume it claims", () => {
    const n = handle.sqlite.prepare("SELECT count(*) AS n FROM captions").get() as { n: number };
    expect(n.n).toBe(CAPTIONS);
  });

  it.each([
    ["no text (newest first)", {}],
    ["a 2-letter prefix matching every caption", { q: "do" }],
    ["two words", { q: "dog lawn" }],
    ["a word no caption has", { q: "zebra" }],
    ["barks only, with the prefix", { kind: "bark", q: "do" }],
    ["a behaviour filter", { behaviour: "eating", q: "bowl" }],
    ["one camera over a week", { cameraId: "fake-3", from: NOW - 7 * DAY, to: NOW, q: "do" }],
  ])("searches %s without blocking", async (_name, q) => {
    const { value, blockMs } = await longestBlock(() => searchCaptions(handle.db, query(q)));
    if ((q as { q?: string }).q !== "zebra") expect(value.items.length).toBeGreaterThan(0);
    else expect(value.items).toEqual([]);
    expect(blockMs).toBeLessThan(MAX_BLOCK_MS);
  });

  it("pages deep with the cursor without blocking and never returns held-out captions", async () => {
    let cursor: string | undefined;
    let worst = 0;
    let seen = 0;
    for (let page = 0; page < 20; page++) {
      const { value, blockMs } = await longestBlock(() =>
        searchCaptions(handle.db, query({ q: "do", limit: 100, cursor })),
      );
      worst = Math.max(worst, blockMs);
      seen += value.items.length;
      if (value.nextCursor === null) break;
      cursor = value.nextCursor;
    }
    expect(seen).toBe(2000);
    expect(worst).toBeLessThan(MAX_BLOCK_MS);

    // The first page holds only visible captions: none overlaps a held-out identity span.
    const page = searchCaptions(handle.db, query({ q: "do", limit: 100, kind: "track" }));
    const overlaps = handle.sqlite.prepare(
      `SELECT count(*) AS n FROM identity_spans WHERE held_out = 1
         AND (camera_id IS NULL OR camera_id = ?) AND start_ms < ? AND end_ms > ?`,
    );
    for (const hit of page.items) {
      const row = overlaps.get(hit.cameraId, Math.max(hit.endMs, hit.startMs + 1), hit.startMs) as {
        n: number;
      };
      expect(row.n).toBe(0);
    }
  });
});

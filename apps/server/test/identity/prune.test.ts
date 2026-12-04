import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tracks } from "@doggodash/db";
import { defaultAnalyticsSettings } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pruneAnalytics } from "../../src/analytics/prune.js";
import { pruneIdentity, sweepOrphanCrops } from "../../src/identity/prune.js";
import type { Services } from "../../src/services.js";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { tempDir, testServices } from "../helpers.js";
import { DAY, insertCamera } from "../retention/helpers.js";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

/** Runs before every crop unlink (a request racing the prune). */
const unlinkHook = vi.hoisted(() => ({ before: null as null | (() => void) }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    unlink: async (path: Parameters<typeof actual.unlink>[0]) => {
      unlinkHook.before?.();
      return actual.unlink(path);
    },
  };
});

describe("identity prune", () => {
  let dir: string;
  let cleanup: () => void;
  let services: Services;
  let cropsDir: string;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir("dd-identity-prune-"));
    services = testServices(dir);
    cropsDir = services.paths.cropsDir;
    insertCamera(services.db.db, "fake-1");
    insertCamera(services.db.db, "fake-2");
  });
  afterEach(async () => {
    unlinkHook.before = null;
    await services.scheduler.stop();
    services.db.sqlite.close();
    cleanup();
  });

  const sqlite = () => services.db.sqlite;

  /** An embedding of the track at `tsMs` with a crop file (unless `file` is false). */
  function embedding(trackId: number, tsMs: number, cameraId = "fake-1", file = true) {
    const uuid = randomUUID();
    const rel = `${cameraId}/${new Date(tsMs).toISOString().slice(0, 10)}/${uuid}.jpg`;
    if (file) {
      mkdirSync(dirname(join(cropsDir, rel)), { recursive: true });
      writeFileSync(join(cropsDir, rel), "jpeg");
    }
    const { id } = sqlite()
      .prepare(
        `INSERT INTO track_embeddings (uuid, track_id, camera_id, ts_ms, x, y, w, h, source,
           lighting, px_h, score, stationary, model, dim, vector, crop_path, created_ms)
         VALUES (?, ?, ?, ?, 0.1, 0.1, 0.2, 0.2, 'sub', 'day', 120, 0.9, 0, 'fake', 1, ?, ?, ?)
         RETURNING id`,
      )
      .get(uuid, trackId, cameraId, tsMs, Buffer.alloc(4), rel, tsMs) as { id: number };
    return { id, abs: join(cropsDir, rel), rel };
  }
  function dog(): number {
    return (
      sqlite()
        .prepare(
          "INSERT INTO dogs (name, color, created_ms, updated_ms) VALUES (?, '#aa5500', 0, 0) RETURNING id",
        )
        .get(`dog-${randomUUID().slice(0, 8)}`) as { id: number }
    ).id;
  }
  function label(embeddingId: number, dogId: number): void {
    sqlite()
      .prepare(
        "INSERT INTO crop_labels (embedding_id, identity, dog_id, created_ms, updated_ms) VALUES (?, 'dog', ?, 0, 0)",
      )
      .run(embeddingId, dogId);
  }
  function correct(trackId: number): void {
    sqlite()
      .prepare(
        `INSERT INTO track_identities (track_id, correction, corrected_ms, effective_status)
         VALUES (?, 'not_ours', 1, 'not_ours')`,
      )
      .run(trackId);
  }
  function span(cameraId: string | null, startMs: number, endMs: number): void {
    sqlite()
      .prepare(
        `INSERT INTO identity_spans (camera_id, start_ms, end_ms, held_out, created_ms, updated_ms)
         VALUES (?, ?, ?, 1, 0, 0)`,
      )
      .run(cameraId, startMs, endMs);
  }
  const embeddingIds = () =>
    (sqlite().prepare("SELECT id FROM track_embeddings ORDER BY id").all() as { id: number }[]).map(
      (r) => r.id,
    );
  const trackIds = () =>
    services.db.db
      .select({ id: tracks.id })
      .from(tracks)
      .all()
      .map((r) => r.id)
      .sort((a, b) => a - b);

  const prune = (batchSize?: number) =>
    pruneIdentity({
      db: services.db,
      cropsDir,
      nowMs: NOW,
      sampleRetentionDays: 30,
      log: services.log,
      forceSweep: true,
      ...(batchSize === undefined ? {} : { batchSize }),
    });

  it("deletes old embeddings in batches, except labelled, corrected and in spans", async () => {
    const t1 = insertTrack(services.db.db, { startMs: NOW - 40 * DAY }).id;
    const old = [0, 1, 2, 3].map((i) => embedding(t1, NOW - 40 * DAY + i * 1000));
    const recent = embedding(t1, NOW - 10 * DAY);
    const labelled = embedding(t1, NOW - 40 * DAY + 9000);
    label(labelled.id, dog());
    const t2 = insertTrack(services.db.db, { startMs: NOW - 50 * DAY }).id;
    const corrected = embedding(t2, NOW - 50 * DAY);
    correct(t2);
    const t3 = insertTrack(services.db.db, { startMs: NOW - 60 * DAY, cameraId: "fake-2" }).id;
    const inSpan = embedding(t3, NOW - 60 * DAY, "fake-2");
    span(null, NOW - 61 * DAY, NOW - 59 * DAY);
    // A span on another camera does not protect.
    const t4 = insertTrack(services.db.db, { startMs: NOW - 70 * DAY }).id;
    const otherCamSpan = embedding(t4, NOW - 70 * DAY);
    span("fake-2", NOW - 71 * DAY, NOW - 69 * DAY);

    const result = await prune(2);
    expect(result.embeddings).toBe(5);
    for (const e of [...old, otherCamSpan]) expect(existsSync(e.abs)).toBe(false);
    for (const e of [recent, labelled, corrected, inSpan]) expect(existsSync(e.abs)).toBe(true);
    expect(embeddingIds()).toEqual(
      [recent.id, labelled.id, corrected.id, inSpan.id].sort((a, b) => a - b),
    );
  });

  it("deletes the row first: a crop file that cannot be deleted is left for the sweep", async () => {
    const t = insertTrack(services.db.db, { startMs: NOW - 40 * DAY }).id;
    const stuck = embedding(t, NOW - 40 * DAY, "fake-1", false);
    mkdirSync(stuck.abs, { recursive: true }); // a directory: unlink fails
    expect((await prune()).embeddings).toBe(1);
    expect(embeddingIds()).toEqual([]);
    expect(existsSync(stuck.abs)).toBe(true);
  });

  it("never leaves a row without its crop when a label arrives during the prune", async () => {
    const t = insertTrack(services.db.db, { startMs: NOW - 40 * DAY }).id;
    const first = embedding(t, NOW - 40 * DAY);
    const second = embedding(t, NOW - 40 * DAY + 1000);
    const dogId = dog();
    let labelled = false;
    unlinkHook.before = () => {
      if (labelled) return;
      labelled = true;
      try {
        label(second.id, dogId); // a label PUT while the prune unlinks crop files
      } catch {
        // The row is already gone (foreign key): the label is refused, as the route would.
      }
    };
    await prune();
    expect(labelled).toBe(true);
    const kept = new Set(embeddingIds());
    for (const e of [first, second]) {
      if (kept.has(e.id)) expect(existsSync(e.abs)).toBe(true);
    }
  });

  it("sweeps unreferenced crops older than a day and empty old day dirs", async () => {
    const t = insertTrack(services.db.db, { startMs: NOW - 2 * DAY }).id;
    const kept = embedding(t, NOW - 2 * DAY);
    const orphanDir = join(cropsDir, "fake-1", "2026-11-01");
    mkdirSync(orphanDir, { recursive: true });
    const orphan = join(orphanDir, `${randomUUID()}.jpg`);
    writeFileSync(orphan, "jpeg");
    const old = (NOW - 3 * DAY) / 1000;
    utimesSync(orphan, old, old);
    utimesSync(kept.abs, old, old);
    const fresh = join(cropsDir, "fake-1", "2026-12-04", `${randomUUID()}.jpg`);
    mkdirSync(dirname(fresh), { recursive: true });
    writeFileSync(fresh, "jpeg");
    const foreign = join(orphanDir, "notes.txt");
    writeFileSync(foreign, "x");
    utimesSync(foreign, old, old);

    const swept = await sweepOrphanCrops(services.db, cropsDir, NOW, services.log);
    expect(swept.orphanCrops).toBe(1);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(kept.abs)).toBe(true);
    // Too young to judge (the daemon writes the file before the message).
    expect(existsSync(fresh)).toBe(true);
    // Not a name the daemon writes: left alone, so the dir stays.
    expect(existsSync(foreign)).toBe(true);
    rmSync(foreign);
    expect((await sweepOrphanCrops(services.db, cropsDir, NOW, services.log)).cropDirsRemoved).toBe(
      1,
    );
    expect(existsSync(orphanDir)).toBe(false);
  });

  it("runs the orphan sweep at most daily", async () => {
    const orphanDir = join(cropsDir, "fake-1", "2026-11-01");
    const run = (nowMs: number) =>
      pruneIdentity({
        db: services.db,
        cropsDir,
        nowMs,
        sampleRetentionDays: 30,
        log: services.log,
      });
    const write = () => {
      mkdirSync(orphanDir, { recursive: true });
      const file = join(orphanDir, `${randomUUID()}.jpg`);
      writeFileSync(file, "jpeg");
      const old = (NOW - 3 * DAY) / 1000;
      utimesSync(file, old, old);
      return file;
    };
    write();
    expect((await run(NOW)).orphanCrops).toBe(1);
    write();
    expect((await run(NOW + 3_600_000)).orphanCrops).toBe(0);
    expect((await run(NOW + DAY)).orphanCrops).toBe(1);
  });

  it("the analytics track prune keeps ground-truth tracks and unlinks the others' crops", async () => {
    const settings = { ...defaultAnalyticsSettings(), protectedClasses: [] };
    const ancient = NOW - 400 * DAY;
    const plain = insertTrack(services.db.db, { startMs: ancient }).id;
    const plainCrop = embedding(plain, ancient);
    const labelledTrack = insertTrack(services.db.db, { startMs: ancient }).id;
    const labelled = embedding(labelledTrack, ancient + 1000);
    label(labelled.id, dog());
    const correctedTrack = insertTrack(services.db.db, { startMs: ancient }).id;
    correct(correctedTrack);
    const spanTrack = insertTrack(services.db.db, {
      startMs: ancient + DAY,
      cameraId: "fake-2",
    }).id;
    span("fake-2", ancient + DAY - 5000, ancient + DAY + 5000);
    const otherCamera = insertTrack(services.db.db, { startMs: ancient + DAY }).id;

    const result = await pruneAnalytics({
      db: services.db,
      thumbnailsDir: services.paths.thumbnailsDir,
      cropsDir,
      nowMs: NOW,
      settings,
      log: services.log,
    });
    expect(result.tracks).toBe(2);
    expect(trackIds()).toEqual([labelledTrack, correctedTrack, spanTrack]);
    expect([plain, otherCamera].some((id) => trackIds().includes(id))).toBe(false);
    expect(existsSync(plainCrop.abs)).toBe(false);
    expect(existsSync(labelled.abs)).toBe(true);
    expect(embeddingIds()).toEqual([labelled.id]);
  });
});

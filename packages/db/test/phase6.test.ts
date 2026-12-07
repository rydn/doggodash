// Phase 6 tables and columns (migration 0005_phase6): segment_activity, motion_spans, behaviour_*,
// vlm_jobs, captions, and the pose columns of track_embeddings / activity_segments. Synthetic data.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  activitySegments,
  BEHAVIOUR_CLASSES,
  BEHAVIOUR_LABELS,
  BEHAVIOURS,
  behaviourLabels,
  behaviourSamples,
  behaviourSegments,
  behaviourWindows,
  cameras,
  captions,
  dogs,
  MIGRATIONS_DIR,
  migrateWithBackup,
  motionSpans,
  openDb,
  POSE_BYTES,
  POSE_KEYPOINTS,
  pendingMigrations,
  RETENTION_MODES,
  recordingSegments,
  segmentActivity,
  trackEmbeddings,
  tracks,
  vlmJobs,
} from "../src/index.js";
import { migratedDb, tempDir } from "./helpers.js";

const NOW = 1_796_000_000_000;
const SHA = "a".repeat(64);
type Handle = ReturnType<typeof migratedDb>["handle"];

function setup() {
  const { handle } = migratedDb();
  handle.db
    .insert(cameras)
    .values({ id: "fake-1", name: "fake-1", createdMs: NOW, updatedMs: NOW })
    .run();
  return handle;
}

function seedTrack(handle: Handle, uuid = "t-1") {
  return handle.db
    .insert(tracks)
    .values({
      uuid,
      cameraId: "fake-1",
      class: "dog",
      bootId: "boot-1",
      startMs: NOW,
      lastSeenMs: NOW,
      maxScore: 0.9,
      bestTsMs: NOW,
      bestX: 0.1,
      bestY: 0.1,
      bestW: 0.2,
      bestH: 0.2,
      createdMs: NOW,
    })
    .returning()
    .get();
}

function seedSegment(handle: Handle) {
  return handle.db
    .insert(recordingSegments)
    .values({
      cameraId: "fake-1",
      streamKind: "main",
      path: "fake-1/2026-12-07/00-00-00.mp4",
      startMs: NOW,
      endMs: NOW + 60_000,
      durationMs: 60_000,
      bytes: 1_000,
      runId: "run-1",
      createdMs: NOW,
    })
    .returning()
    .get();
}

const pose = () => Buffer.alloc(POSE_BYTES);

describe("value lists", () => {
  it("are the design's", () => {
    expect(POSE_KEYPOINTS).toBe(17);
    expect(POSE_BYTES).toBe(204);
    expect(RETENTION_MODES).toEqual(["all", "motion", "active_objects"]);
    expect(BEHAVIOURS).toEqual(["eating", "digging", "toileting"]);
    expect(BEHAVIOUR_CLASSES).toEqual(["eating", "digging", "toileting", "other"]);
    expect(BEHAVIOUR_LABELS).toEqual(["eating", "digging", "toileting", "other", "not_visible"]);
  });
});

describe("segment_activity", () => {
  const facts = (segmentId: number) => ({
    segmentId,
    cameraId: "fake-1",
    startMs: NOW,
    endMs: NOW + 60_000,
    analysedMs: 60_000,
    motionMs: 10_000,
    computedMs: NOW + 120_000,
    version: 1,
  });

  it("stores facts with defaults and cascades with the segment", () => {
    const handle = setup();
    const seg = seedSegment(handle);
    handle.db
      .insert(segmentActivity)
      .values({ ...facts(seg.id), classes: JSON.stringify({ dog: { seenMs: 5, movingMs: 2 } }) })
      .run();
    expect(handle.db.select().from(segmentActivity).get()).toMatchObject({
      motionPeak: 0,
      barkMs: 0,
      motionMs: 10_000,
    });
    handle.db.delete(recordingSegments).where(eq(recordingSegments.id, seg.id)).run();
    expect(handle.db.select().from(segmentActivity).all()).toEqual([]);
  });

  it.each([
    ["more analysed time than the segment", { analysedMs: 60_001 }],
    ["negative motion", { motionMs: -1 }],
    ["a motion peak over 1", { motionPeak: 1.5 }],
    ["classes as an array", { classes: "[]" }],
    ["version 0", { version: 0 }],
    ["an unknown segment", { segmentId: 999 }],
  ])("rejects %s", (_name, overrides) => {
    const handle = setup();
    const seg = seedSegment(handle);
    expect(() =>
      handle.db
        .insert(segmentActivity)
        .values({ ...facts(seg.id), ...overrides })
        .run(),
    ).toThrow();
  });
});

describe("motion_spans", () => {
  const span = {
    cameraId: "fake-1",
    startMs: NOW,
    endMs: NOW + 10_000,
    activeMs: 4_000,
    peak: 0.2,
  };

  it("stores a span", () => {
    const handle = setup();
    handle.db.insert(motionSpans).values(span).run();
    expect(handle.db.select().from(motionSpans).get()).toMatchObject(span);
  });

  it.each([
    ["an empty span", { endMs: NOW }],
    ["more active time than the span", { activeMs: 10_001 }],
    ["a peak over 1", { peak: 2 }],
    ["an unknown camera", { cameraId: "nope" }],
  ])("rejects %s", (_name, overrides) => {
    const handle = setup();
    expect(() =>
      handle.db
        .insert(motionSpans)
        .values({ ...span, ...overrides })
        .run(),
    ).toThrow();
  });
});

describe("pose columns", () => {
  const embedding = (trackId: number) => ({
    uuid: "e-1",
    trackId,
    cameraId: "fake-1",
    tsMs: NOW,
    x: 0.1,
    y: 0.1,
    w: 0.2,
    h: 0.2,
    source: "sub" as const,
    lighting: "day" as const,
    pxH: 100,
    score: 0.9,
    stationary: false,
    model: "fake",
    dim: 4,
    vector: Buffer.alloc(16),
    createdMs: NOW,
  });

  it("accept a pose with its model, or neither", () => {
    const handle = setup();
    const track = seedTrack(handle);
    handle.db.insert(trackEmbeddings).values(embedding(track.id)).run();
    handle.db
      .insert(trackEmbeddings)
      .values({ ...embedding(track.id), uuid: "e-2", pose: pose(), poseModel: "fake" })
      .run();
    const rows = handle.db.select().from(trackEmbeddings).all();
    expect(rows.map((r) => r.poseModel)).toEqual([null, "fake"]);
    expect(rows[1]?.pose?.length).toBe(POSE_BYTES);
  });

  it.each([
    ["a pose without a model", { pose: pose() }],
    ["a model without a pose", { poseModel: "fake" }],
    ["a pose of the wrong size", { pose: Buffer.alloc(200), poseModel: "fake" }],
  ])("track_embeddings rejects %s", (_name, overrides) => {
    const handle = setup();
    const track = seedTrack(handle);
    expect(() =>
      handle.db
        .insert(trackEmbeddings)
        .values({ ...embedding(track.id), ...overrides })
        .run(),
    ).toThrow();
  });

  it("activity_segments bounds the pose ratios", () => {
    const handle = setup();
    const track = seedTrack(handle);
    const seg = {
      trackId: track.id,
      cameraId: "fake-1",
      startMs: NOW,
      endMs: NOW + 5_000,
      state: "stationary" as const,
      meanSpeed: 0,
      samples: 5,
    };
    handle.db
      .insert(activitySegments)
      .values({ ...seg, headDownRatio: 0.4, poseCoverage: 1 })
      .run();
    expect(() =>
      handle.db
        .insert(activitySegments)
        .values({ ...seg, startMs: NOW + 1, headDownRatio: 1.2 })
        .run(),
    ).toThrow();
    expect(() =>
      handle.db
        .insert(activitySegments)
        .values({ ...seg, startMs: NOW + 2, poseCoverage: -0.1 })
        .run(),
    ).toThrow();
  });
});

describe("behaviour tables", () => {
  const sample = (trackId: number) => ({
    uuid: "b-1",
    trackId,
    cameraId: "fake-1",
    tsMs: NOW,
    x: 0.1,
    y: 0.1,
    w: 0.2,
    h: 0.2,
    speed: 0.1,
    stationary: true,
    model: "fake",
    dim: 4,
    vector: Buffer.alloc(8),
    createdMs: NOW,
  });

  it("stores samples, windows and segments and deletes them with the track", () => {
    const handle = setup();
    const track = seedTrack(handle);
    const dog = handle.db
      .insert(dogs)
      .values({ name: "Dog A", color: "#e4572e", createdMs: NOW, updatedMs: NOW })
      .returning()
      .get();
    handle.db
      .insert(behaviourSamples)
      .values({ ...sample(track.id), pose: pose(), poseModel: "fake" })
      .run();
    handle.db
      .insert(behaviourWindows)
      .values({
        trackId: track.id,
        startMs: NOW,
        endMs: NOW + 3_000,
        headSha: SHA,
        scores: JSON.stringify({ eating: 0.8, digging: 0.1, toileting: 0, other: 0.1 }),
        scoredMs: NOW,
      })
      .run();
    handle.db
      .insert(behaviourSegments)
      .values({
        trackId: track.id,
        dogId: dog.id,
        cameraId: "fake-1",
        kind: "eating",
        startMs: NOW,
        endMs: NOW + 3_000,
        confidence: 0.8,
        headSha: SHA,
      })
      .run();
    const label = handle.db
      .insert(behaviourLabels)
      .values({
        cameraId: "fake-1",
        trackId: track.id,
        startMs: NOW,
        endMs: NOW + 4_000,
        label: "eating",
        createdMs: NOW,
        updatedMs: NOW,
      })
      .returning()
      .get();
    expect(label.source).toBe("user");

    handle.db.delete(tracks).where(eq(tracks.id, track.id)).run();
    expect(handle.db.select().from(behaviourSamples).all()).toEqual([]);
    expect(handle.db.select().from(behaviourWindows).all()).toEqual([]);
    expect(handle.db.select().from(behaviourSegments).all()).toEqual([]);
    // The user's label outlives the track.
    expect(handle.db.select().from(behaviourLabels).get()).toMatchObject({
      id: label.id,
      trackId: null,
    });
  });

  it.each([
    ["an f32 vector", { vector: Buffer.alloc(16) }],
    ["a negative speed", { speed: -1 }],
    ["a pose without its model", { pose: pose() }],
    ["posture as an array", { posture: "[]" }],
    ["an empty model", { model: "" }],
  ])("behaviour_samples rejects %s", (_name, overrides) => {
    const handle = setup();
    const track = seedTrack(handle);
    expect(() =>
      handle.db
        .insert(behaviourSamples)
        .values({ ...sample(track.id), ...overrides })
        .run(),
    ).toThrow();
  });

  it("rejects bad windows, segments and labels", () => {
    const handle = setup();
    const track = seedTrack(handle);
    const window = {
      trackId: track.id,
      startMs: NOW,
      endMs: NOW + 3_000,
      headSha: SHA,
      scores: "{}",
      scoredMs: NOW,
    };
    expect(() =>
      handle.db
        .insert(behaviourWindows)
        .values({ ...window, headSha: "ABC" })
        .run(),
    ).toThrow();
    expect(() =>
      handle.db
        .insert(behaviourWindows)
        .values({ ...window, endMs: NOW })
        .run(),
    ).toThrow();
    const segment = {
      trackId: track.id,
      cameraId: "fake-1",
      kind: "eating" as const,
      startMs: NOW,
      endMs: NOW + 1,
      confidence: 0.5,
      headSha: SHA,
    };
    expect(() =>
      handle.db
        .insert(behaviourSegments)
        // biome-ignore lint/suspicious/noExplicitAny: invalid value on purpose
        .values({ ...segment, kind: "other" as any })
        .run(),
    ).toThrow();
    expect(() =>
      handle.db
        .insert(behaviourSegments)
        .values({ ...segment, confidence: 1.1 })
        .run(),
    ).toThrow();
    const label = {
      cameraId: "fake-1",
      startMs: NOW,
      endMs: NOW + 1_000,
      label: "digging" as const,
      createdMs: NOW,
      updatedMs: NOW,
    };
    expect(() =>
      handle.db
        .insert(behaviourLabels)
        .values({ ...label, endMs: NOW + 600_001 })
        .run(),
    ).toThrow();
    expect(() =>
      handle.db
        .insert(behaviourLabels)
        // biome-ignore lint/suspicious/noExplicitAny: invalid value on purpose
        .values({ ...label, source: "vlm" as any })
        .run(),
    ).toThrow();
  });
});

describe("vlm_jobs and captions", () => {
  const job = {
    subjectKind: "track" as const,
    subjectId: 7,
    cameraId: "fake-1",
    startMs: NOW,
    endMs: NOW + 10_000,
    enqueuedMs: NOW,
  };
  const caption = {
    subjectKind: "bark" as const,
    subjectId: 3,
    cameraId: "fake-1",
    startMs: NOW,
    endMs: NOW + 5_000,
    text: "The dog digs near the fence.",
    behaviours: JSON.stringify({ digging: 0.9 }),
    dogsVisible: 1,
    model: "qwen3-vl-2b-q4_k_m",
    modelSha256: SHA,
    promptVersion: 1,
    latencyMs: 4_200,
    createdMs: NOW,
  };

  it("keeps one job and one caption per subject", () => {
    const handle = setup();
    handle.db.insert(vlmJobs).values(job).run();
    expect(handle.db.select().from(vlmJobs).get()).toMatchObject({
      state: "queued",
      attempts: 0,
      finishedMs: null,
    });
    expect(() => handle.db.insert(vlmJobs).values(job).run()).toThrow();
    handle.db
      .insert(vlmJobs)
      .values({ ...job, subjectKind: "bark", state: "skipped", reason: "backlog", finishedMs: NOW })
      .run();
    handle.db.insert(captions).values(caption).run();
    expect(() => handle.db.insert(captions).values(caption).run()).toThrow();
  });

  it.each([
    ["an unknown state", { state: "lost" }],
    ["a finished job without finishedMs", { state: "done" }],
    ["a queued job with finishedMs", { finishedMs: NOW }],
    ["subject id 0", { subjectId: 0 }],
    ["a long reason", { reason: "x".repeat(201) }],
  ])("vlm_jobs rejects %s", (_name, overrides) => {
    const handle = setup();
    expect(() =>
      handle.db
        .insert(vlmJobs)
        // biome-ignore lint/suspicious/noExplicitAny: invalid values on purpose
        .values({ ...job, ...(overrides as any) })
        .run(),
    ).toThrow();
  });

  it.each([
    ["an empty caption", { text: "" }],
    ["a caption over 400 chars", { text: "x".repeat(401) }],
    ["behaviours as an array", { behaviours: "[]" }],
    ["four dogs", { dogsVisible: 4 }],
    ["a bad sha", { modelSha256: "abc" }],
    ["prompt version 0", { promptVersion: 0 }],
  ])("captions rejects %s", (_name, overrides) => {
    const handle = setup();
    expect(() =>
      handle.db
        .insert(captions)
        .values({ ...caption, ...overrides })
        .run(),
    ).toThrow();
  });
});

function migrationCount(): number {
  return JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8")).entries
    .length;
}

/** A copy of the committed migrations containing only the first `count` entries. */
function migrationsPrefix(dir: string, count: number): string {
  const out = join(dir, "migrations-prefix");
  mkdirSync(join(out, "meta"), { recursive: true });
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"));
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(join(out, "meta", "_journal.json"), JSON.stringify(journal));
  for (const entry of journal.entries as Array<{ tag: string }>) {
    copyFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), join(out, `${entry.tag}.sql`));
  }
  return out;
}

describe("upgrading a phase-5 database", () => {
  it("adds the phase 6 tables and columns and keeps the rows", () => {
    const dir = tempDir();
    const file = join(dir, "doggodash.sqlite");
    const backups = join(dir, "backups");

    const phase5 = openDb(file);
    migrateWithBackup(phase5, backups, { migrationsFolder: migrationsPrefix(dir, 5) });
    // Raw SQL: drizzle inserts would name the phase 6 columns.
    phase5.sqlite
      .prepare(
        "INSERT INTO cameras (id, name, created_ms, updated_ms) VALUES ('fake-1', 'fake-1', ?, ?)",
      )
      .run(NOW, NOW);
    phase5.sqlite
      .prepare(
        `INSERT INTO tracks (uuid, camera_id, class, boot_id, start_ms, last_seen_ms, max_score,
           best_ts_ms, best_x, best_y, best_w, best_h, created_ms)
         VALUES ('t-1', 'fake-1', 'dog', 'boot-1', ?, ?, 0.8, ?, 0.2, 0.3, 0.1, 0.2, ?)`,
      )
      .run(NOW, NOW, NOW, NOW);
    phase5.sqlite
      .prepare(
        `INSERT INTO track_embeddings (uuid, track_id, camera_id, ts_ms, x, y, w, h, source,
           lighting, px_h, score, stationary, model, dim, vector, created_ms)
         VALUES ('e-1', 1, 'fake-1', ?, 0.1, 0.1, 0.2, 0.2, 'sub', 'day', 80, 0.9, 0, 'fake', 4, ?, ?)`,
      )
      .run(NOW, Buffer.alloc(16), NOW);
    phase5.sqlite
      .prepare(
        "INSERT INTO crop_labels (embedding_id, identity, created_ms, updated_ms) VALUES (1, 'unsure', ?, ?)",
      )
      .run(NOW, NOW);
    phase5.sqlite
      .prepare(
        `INSERT INTO activity_segments (track_id, camera_id, start_ms, end_ms, state, mean_speed, samples)
         VALUES (1, 'fake-1', ?, ?, 'walking', 0.5, 3)`,
      )
      .run(NOW, NOW + 3_000);
    // 0005 and every later migration are pending.
    const later = migrationCount() - 5;
    expect(pendingMigrations(phase5)).toBe(later);
    phase5.sqlite.close();

    const handle = openDb(file);
    try {
      const result = migrateWithBackup(handle, backups);
      expect(result.applied).toBe(later);
      expect(result.backupFile).not.toBeNull();
      expect(handle.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(handle.db.select().from(trackEmbeddings).get()).toMatchObject({
        uuid: "e-1",
        pose: null,
        poseModel: null,
      });
      expect(handle.db.select().from(activitySegments).get()).toMatchObject({
        state: "walking",
        headDownRatio: null,
        poseCoverage: null,
      });
      // The new columns are checked on the old tables.
      handle.db
        .update(trackEmbeddings)
        .set({ pose: pose(), poseModel: "fake" })
        .where(eq(trackEmbeddings.uuid, "e-1"))
        .run();
      expect(() =>
        handle.db
          .update(trackEmbeddings)
          .set({ poseModel: null })
          .where(eq(trackEmbeddings.id, 1))
          .run(),
      ).toThrow();
      expect(() => handle.db.update(activitySegments).set({ headDownRatio: 2 }).run()).toThrow();
      for (const table of [
        "segment_activity",
        "motion_spans",
        "behaviour_samples",
        "behaviour_windows",
        "behaviour_segments",
        "behaviour_labels",
        "vlm_jobs",
        "captions",
        "track_embeddings",
        "activity_segments",
      ]) {
        const row = handle.sqlite
          .prepare("SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?")
          .get(table) as { strict: number };
        expect({ table, strict: row.strict }).toEqual({ table, strict: 1 });
      }
    } finally {
      handle.sqlite.close();
    }
  });
});

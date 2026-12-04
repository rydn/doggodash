import { randomUUID } from "node:crypto";
import {
  audioCoverage,
  audioLabelSpans,
  audioLabels,
  barkEpisodes,
  type DbHandle,
} from "@doggodash/db";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pruneAudio } from "../../src/audio/prune.js";
import { reconcileCameras } from "../../src/cameras/reconcile.js";
import { memoryDb, silentLogger, testConfigs } from "../helpers.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

describe("pruneAudio", () => {
  let db: DbHandle;

  beforeEach(() => {
    db = memoryDb();
    reconcileCameras(db.db, testConfigs("/tmp/unused").cameras, NOW - 900 * DAY);
  });
  afterEach(() => db.sqlite.close());

  function episode(
    startMs: number,
    endMs: number | null,
    extra: { continuationOfId?: number } = {},
  ) {
    return db.db
      .insert(barkEpisodes)
      .values({
        uuid: randomUUID(),
        cameraId: "fake-1",
        bootId: "boot",
        startMs,
        endMs,
        endReason: endMs === null ? null : "quiet",
        kind: "bark",
        tagger: "tone",
        createdMs: startMs,
        ...extra,
      })
      .returning({ id: barkEpisodes.id })
      .get().id;
  }

  it("deletes old episodes (open ones by their start) and coverage; labels and spans stay", async () => {
    const old = NOW - 400 * DAY;
    const gone = episode(old, old + 5000);
    const goneOpen = episode(old, null);
    const kept = episode(NOW - 300 * DAY, NOW - 300 * DAY + 5000, { continuationOfId: gone });
    // Ended inside the retention although it started before it.
    const straddles = episode(NOW - 366 * DAY, NOW - 364 * DAY);
    db.db
      .insert(audioLabels)
      .values({
        cameraId: "fake-1",
        episodeId: gone,
        startMs: old,
        endMs: old + 5000,
        label: "bark",
        source: "episode",
        createdMs: old,
        updatedMs: old,
      })
      .run();
    db.db
      .insert(audioLabelSpans)
      .values({
        cameraId: "fake-1",
        startMs: old,
        endMs: old + DAY,
        createdMs: old,
        updatedMs: old,
      })
      .run();
    db.db
      .insert(audioCoverage)
      .values([
        { cameraId: "fake-1", startMs: old, endMs: old + DAY, state: "listening" },
        { cameraId: "fake-1", startMs: NOW - DAY, endMs: NOW, state: "listening" },
      ])
      .run();

    const result = await pruneAudio({
      db,
      nowMs: NOW,
      settings: { trackRetentionDays: 365 },
      log: silentLogger(),
      batchSize: 1,
    });
    expect(result).toEqual({ episodes: 2, coverage: 1 });
    const ids = db.db
      .select({ id: barkEpisodes.id, continuationOfId: barkEpisodes.continuationOfId })
      .from(barkEpisodes)
      .orderBy(asc(barkEpisodes.id))
      .all();
    expect(ids).toEqual([
      { id: kept, continuationOfId: null },
      { id: straddles, continuationOfId: null },
    ]);
    expect(ids.map((r) => r.id)).not.toContain(goneOpen);
    const label = db.db.select().from(audioLabels).where(eq(audioLabels.cameraId, "fake-1")).get();
    expect(label).toMatchObject({ episodeId: null, startMs: old, label: "bark" });
    expect(db.db.select().from(audioLabelSpans).all()).toHaveLength(1);
    expect(db.db.select().from(audioCoverage).all()).toHaveLength(1);
  });
});

// Shared rows for the summaries tests: "fake-1"/"fake-2" cameras, one-minute segments with
// activity facts, tracks, bark episodes, captions and held-out spans.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  audioLabelSpans,
  barkEpisodes,
  behaviourSegments,
  captions,
  type DbHandle,
  identitySpans,
  segmentActivity,
  trackIdentities,
} from "@doggodash/db";
import type { Settings } from "@doggodash/shared";
import { insertTrack } from "../analytics/tracks-fixture.js";
import { tempDir, testServices } from "../helpers.js";
import { addSegment, insertCamera, MIN } from "../retention/helpers.js";

export { DAY, MIN } from "../retention/helpers.js";
export { insertTrack };

export const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
export const HOUR = 60 * MIN;

export interface Fixture {
  handle: DbHandle;
  base: Settings;
  recDir: string;
  cleanup(): void;
}

export function openFixture(): Fixture {
  const { dir, cleanup } = tempDir("dd-summaries-");
  const services = testServices(dir);
  const recDir = services.config.recordings.dir;
  mkdirSync(recDir, { recursive: true });
  insertCamera(services.db.db, "fake-1");
  insertCamera(services.db.db, "fake-2");
  return {
    handle: services.db,
    base: services.settings.get(),
    recDir,
    cleanup() {
      services.db.sqlite.close();
      cleanup();
    },
  };
}

export type Facts = { analysed?: number; motion?: number; bark?: number; classes?: object };

/** A one-minute segment (no file); `facts` null leaves it unsummarised. */
export function segment(
  f: Fixture,
  startMs: number,
  facts: Facts | null = {},
  opts: { cameraId?: string; retainUntilMs?: number | null } = {},
): number {
  const cameraId = opts.cameraId ?? "fake-1";
  const { id } = addSegment(f.handle.db, f.recDir, {
    cameraId,
    startMs,
    file: false,
    retainUntilMs: opts.retainUntilMs ?? null,
  });
  if (facts !== null) {
    f.handle.db
      .insert(segmentActivity)
      .values({
        segmentId: id,
        cameraId,
        startMs,
        endMs: startMs + MIN,
        analysedMs: facts.analysed ?? MIN,
        motionMs: facts.motion ?? 0,
        barkMs: facts.bark ?? 0,
        classes: JSON.stringify(facts.classes ?? {}),
        computedMs: startMs + MIN,
        version: 1,
      })
      .run();
  }
  return id;
}

export function bark(
  f: Fixture,
  startMs: number,
  opts: {
    cameraId?: string;
    durationMs?: number;
    review?: "unreviewed" | "confirmed" | "rejected";
    continuationOfId?: number | null;
    duplicateOfId?: number | null;
  } = {},
): number {
  return f.handle.db
    .insert(barkEpisodes)
    .values({
      uuid: randomUUID(),
      cameraId: opts.cameraId ?? "fake-1",
      bootId: "boot",
      startMs,
      endMs: startMs + (opts.durationMs ?? 5000),
      endReason: "quiet",
      kind: "bark",
      tagger: "tone",
      review: opts.review ?? "unreviewed",
      continuationOfId: opts.continuationOfId ?? null,
      duplicateOfId: opts.duplicateOfId ?? null,
      createdMs: startMs,
    })
    .returning({ id: barkEpisodes.id })
    .get().id;
}

export function audioLabelSpan(
  f: Fixture,
  startMs: number,
  endMs: number,
  opts: { cameraId?: string; heldOut?: boolean } = {},
): void {
  f.handle.db
    .insert(audioLabelSpans)
    .values({
      cameraId: opts.cameraId ?? "fake-1",
      startMs,
      endMs,
      heldOut: opts.heldOut ?? false,
      createdMs: startMs,
      updatedMs: startMs,
    })
    .run();
}

export function heldOutIdentitySpan(
  f: Fixture,
  startMs: number,
  endMs: number,
  cameraId: string | null = null,
): void {
  f.handle.db
    .insert(identitySpans)
    .values({
      cameraId,
      startMs,
      endMs,
      heldOut: true,
      complete: true,
      createdMs: startMs,
      updatedMs: startMs,
    })
    .run();
}

export function caption(
  f: Fixture,
  subjectKind: "track" | "bark",
  subjectId: number,
  startMs: number,
  opts: {
    cameraId?: string;
    durationMs?: number;
    text?: string;
    behaviours?: Partial<Record<string, number>>;
  } = {},
): number {
  const behaviours = {
    eating: 0,
    digging: 0,
    toileting: 0,
    drinking: 0,
    playing: 0,
    sleeping: 0,
    ...opts.behaviours,
  };
  return f.handle.db
    .insert(captions)
    .values({
      subjectKind,
      subjectId,
      cameraId: opts.cameraId ?? "fake-1",
      startMs,
      endMs: startMs + (opts.durationMs ?? 20_000),
      text: opts.text ?? "The dog walks across the lawn.",
      behaviours: JSON.stringify(behaviours),
      dogsVisible: 1,
      model: "test-vlm",
      modelSha256: createHash("sha256").update("m").digest("hex"),
      promptVersion: 1,
      latencyMs: 900,
      createdMs: startMs + 60_000,
    })
    .returning({ id: captions.id })
    .get().id;
}

export function behaviourSegment(
  f: Fixture,
  trackId: number,
  startMs: number,
  endMs: number,
  kind: "digging" | "eating" = "digging",
  cameraId = "fake-1",
  /** The denormalised behaviour_segments.dog_id (the track's dog when it was stored). */
  dogId: number | null = null,
): void {
  f.handle.db
    .insert(behaviourSegments)
    .values({
      trackId,
      dogId,
      cameraId,
      kind,
      startMs,
      endMs,
      confidence: 0.8,
      headSha: createHash("sha256").update("head").digest("hex"),
    })
    .run();
}

/** A dog track the matcher gave to `dogId` (no user correction), with its identity row. */
export function identifiedTrack(
  f: Fixture,
  dogId: number,
  startMs: number,
  endMs: number,
  cameraId = "fake-1",
): number {
  const { id } = insertTrack(f.handle.db, { cameraId, startMs, endMs });
  f.handle.db
    .insert(trackIdentities)
    .values({
      trackId: id,
      autoStatus: "dog",
      autoDogId: dogId,
      autoConfidence: 0.9,
      embeddings: 3,
      computedMs: endMs,
      effectiveStatus: "dog",
      effectiveDogId: dogId,
    })
    .run();
  return id;
}

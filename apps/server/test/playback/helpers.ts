import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cameras, type Db, recordingSegments } from "@doggodash/db";

export const FIXTURES_DIR = fileURLToPath(new URL("../fixtures/playback/", import.meta.url));

/** The committed fixtures (see fixtures/playback/generate.sh): durations from ffprobe. */
export const FIXTURES = [
  { name: "seg-0.mp4", durationMs: 5120, size: 85531, initEnd: 1214 },
  { name: "seg-1.mp4", durationMs: 4024, size: 68061, initEnd: 1214 },
  { name: "seg-2.mp4", durationMs: 3000, size: 48607, initEnd: 1214 },
] as const;

export function fixturePath(name: string): string {
  return join(FIXTURES_DIR, name);
}

export function insertCamera(db: Db, id: string, nowMs = 0): void {
  db.insert(cameras)
    .values({ id, name: id, enabled: true, sortOrder: 0, createdMs: nowMs, updatedMs: nowMs })
    .run();
}

export interface SegmentSpec {
  cameraId?: string;
  path: string;
  startMs: number;
  durationMs: number;
  bytes?: number;
  streamKind?: "main" | "sub";
  hasGap?: boolean;
}

export function insertSegment(db: Db, spec: SegmentSpec): number {
  const row = db
    .insert(recordingSegments)
    .values({
      cameraId: spec.cameraId ?? "fake-1",
      streamKind: spec.streamKind ?? "main",
      path: spec.path,
      startMs: spec.startMs,
      endMs: spec.startMs + spec.durationMs,
      durationMs: spec.durationMs,
      bytes: spec.bytes ?? 1000,
      hasGap: spec.hasGap ?? false,
      runId: "run-1",
      createdMs: spec.startMs + spec.durationMs,
    })
    .returning({ id: recordingSegments.id })
    .get();
  return row.id;
}

/** Recorder-style relative path (<camera>/<UTC day>/<HH-MM-SS>.mp4) for a start time. */
export function recorderPath(cameraId: string, startMs: number): string {
  const iso = new Date(startMs).toISOString();
  return `${cameraId}/${iso.slice(0, 10)}/${iso.slice(11, 19).replaceAll(":", "-")}.mp4`;
}

/**
 * Copy the three fixtures into `recordingsDir` as consecutive recordings of `cameraId` starting
 * at `t0`, with `gapMs` of missing footage before the third one, and index them.
 */
export function installFixtures(
  db: Db,
  recordingsDir: string,
  t0: number,
  options: { cameraId?: string; gapMs?: number } = {},
): { ids: number[]; starts: number[]; paths: string[] } {
  const cameraId = options.cameraId ?? "fake-1";
  const gapMs = options.gapMs ?? 0;
  const ids: number[] = [];
  const starts: number[] = [];
  const paths: string[] = [];
  let start = t0;
  FIXTURES.forEach((fx, index) => {
    if (index === 2) start += gapMs;
    const rel = recorderPath(cameraId, start);
    const abs = join(recordingsDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    copyFileSync(fixturePath(fx.name), abs);
    ids.push(
      insertSegment(db, {
        cameraId,
        path: rel,
        startMs: start,
        durationMs: fx.durationMs,
        bytes: fx.size,
        hasGap: index === 2 && gapMs > 2000,
      }),
    );
    starts.push(start);
    paths.push(rel);
    start += fx.durationMs;
  });
  return { ids, starts, paths };
}

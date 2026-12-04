import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cameras, type Db, recordingSegments } from "@doggodash/db";
import { vi } from "vitest";
import type { NotifyInput, NotifyService } from "../../src/notify/index.js";
import type { RecorderService } from "../../src/recorder/index.js";
import type { StatfsFn } from "../../src/retention/index.js";

export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;

export function insertCamera(db: Db, id: string, options: { archivedMs?: number } = {}): void {
  db.insert(cameras)
    .values({
      id,
      name: id,
      enabled: true,
      sortOrder: 0,
      createdMs: 0,
      updatedMs: 0,
      archivedMs: options.archivedMs ?? null,
    })
    .run();
}

/** The recorder's relative path (<camera>/<UTC day>/<HH-MM-SS>.mp4) for a start time. */
export function recorderPath(cameraId: string, startMs: number): string {
  const iso = new Date(startMs).toISOString();
  return `${cameraId}/${iso.slice(0, 10)}/${iso.slice(11, 19).replaceAll(":", "-")}.mp4`;
}

export interface SegmentSpec {
  cameraId?: string;
  startMs: number;
  durationMs?: number;
  bytes?: number;
  retainUntilMs?: number | null;
  /** Write a file of `bytes` bytes (default true). */
  file?: boolean;
  /** Stored path override (default: the recorder layout). */
  path?: string;
}

/** Index one segment (and write its file) the way the recorder would. */
export function addSegment(
  db: Db,
  recordingsDir: string,
  spec: SegmentSpec,
): { id: number; rel: string; abs: string } {
  const cameraId = spec.cameraId ?? "fake-1";
  const durationMs = spec.durationMs ?? MIN;
  const bytes = spec.bytes ?? 1000;
  const rel = spec.path ?? recorderPath(cameraId, spec.startMs);
  const abs = join(recordingsDir, rel);
  if (spec.file ?? true) {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, Buffer.alloc(bytes, 1));
  }
  const row = db
    .insert(recordingSegments)
    .values({
      cameraId,
      streamKind: "main",
      path: rel,
      startMs: spec.startMs,
      endMs: spec.startMs + durationMs,
      durationMs,
      bytes,
      runId: "run-1",
      retainUntilMs: spec.retainUntilMs ?? null,
      createdMs: spec.startMs + durationMs,
    })
    .returning({ id: recordingSegments.id })
    .get();
  return { id: row.id, rel, abs };
}

/** Total size of every file under `dir`. */
export function du(dir: string): number {
  let total = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const path = join(dir, name);
    const st = statSync(path);
    total += st.isDirectory() ? du(path) : st.size;
  }
  return total;
}

/**
 * A volume of `totalBytes` where `otherBytes` belong to something else and the rest of the used
 * space is whatever is in `dir` right now: deleting a file frees its size, like a real disk.
 */
export function fakeVolume(dir: string, totalBytes: number, otherBytes: number): StatfsFn {
  return async () => ({ totalBytes, freeBytes: totalBytes - otherBytes - du(dir) });
}

export const roomyVolume: StatfsFn = async () => ({ totalBytes: 4e12, freeBytes: 2e12 });

export function fakeRecorder(open: ReadonlySet<string> = new Set()): RecorderService {
  return { openFiles: () => open } as unknown as RecorderService;
}

export function fakeNotify(): NotifyService & { sent: NotifyInput[] } {
  const sent: NotifyInput[] = [];
  return {
    name: "notify",
    start: async () => {},
    stop: async () => {},
    status: () => ({ name: "notify", state: "running", detail: null }),
    notify: vi.fn(async (input: NotifyInput) => {
      sent.push(input);
    }),
    sendTest: async () => {},
    sent,
  };
}

export function segmentIds(db: Db): number[] {
  return db
    .select({ id: recordingSegments.id })
    .from(recordingSegments)
    .all()
    .map((r) => r.id)
    .sort((a, b) => a - b);
}

// Recording layout: <recordings>/<cameraId>/<YYYY-MM-DD>/<HH-MM-SS>.mp4, all in UTC.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FILE_RE = /^(\d{2})-(\d{2})-(\d{2})\.mp4$/;

/** Quarantine for files ffprobe cannot read (kept for a human to look at). */
export const QUARANTINE_DIR = "_quarantine";

export interface SegmentFile {
  /** YYYY-MM-DD (UTC). */
  day: string;
  /** HH-MM-SS.mp4 (UTC). */
  file: string;
  abs: string;
  /** Relative to the recordings dir, with forward slashes (recording_segments.path). */
  rel: string;
  startMs: number;
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Start time encoded in <day>/<HH-MM-SS>.mp4, or null when either part is not in the layout. */
export function segmentStartMs(day: string, file: string): number | null {
  const d = DAY_RE.exec(day);
  const f = FILE_RE.exec(file);
  if (!d || !f) return null;
  const [year, month, date] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const [h, m, s] = [Number(f[1]), Number(f[2]), Number(f[3])];
  if (month < 1 || month > 12 || date < 1 || date > 31 || h > 23 || m > 59 || s > 59) return null;
  const ms = Date.UTC(year, month - 1, date, h, m, s);
  // Rejects dates like 2026-02-31 that Date.UTC would roll over.
  return utcDay(ms) === day ? ms : null;
}

export function segmentRelPath(cameraId: string, day: string, file: string): string {
  return `${cameraId}/${day}/${file}`;
}

function segmentFile(cameraId: string, cameraDir: string, day: string, file: string) {
  const startMs = segmentStartMs(day, file);
  if (startMs === null) return null;
  return {
    day,
    file,
    abs: join(cameraDir, day, file),
    rel: segmentRelPath(cameraId, day, file),
    startMs,
  } satisfies SegmentFile;
}

/**
 * ffmpeg's segment muxer does not create directories: make today's and tomorrow's (UTC) day dir
 * so the segment opened at 00:00 has somewhere to go. Only call this once the recordings volume
 * has been checked (mkdir -p would otherwise recreate the path on the internal disk).
 */
export function ensureDayDirs(cameraDir: string, nowMs: number): void {
  for (const ms of [nowMs, nowMs + DAY_MS]) {
    mkdirSync(join(cameraDir, utcDay(ms)), { recursive: true });
  }
}

/**
 * Full path of a segment ffmpeg just reported as closed (the csv line carries the basename only).
 * The segment started at most a few minutes ago, so it is in today's or yesterday's dir: the
 * latest existing candidate that does not start in the future.
 */
export function resolveClosedSegment(
  cameraId: string,
  cameraDir: string,
  file: string,
  nowMs: number,
): SegmentFile | null {
  for (const ms of [nowMs, nowMs - DAY_MS]) {
    const candidate = segmentFile(cameraId, cameraDir, utcDay(ms), file);
    if (!candidate || candidate.startMs > nowMs + 5000) continue;
    if (existsSync(candidate.abs)) return candidate;
  }
  return null;
}

function readdirOrEmpty(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Every segment file of a camera, oldest first. */
export function listSegmentFiles(cameraId: string, cameraDir: string): SegmentFile[] {
  const out: SegmentFile[] = [];
  for (const day of readdirOrEmpty(cameraDir)) {
    if (!DAY_RE.test(day)) continue;
    for (const file of readdirOrEmpty(join(cameraDir, day))) {
      const entry = segmentFile(cameraId, cameraDir, day, file);
      if (entry) out.push(entry);
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

/** Newest segment file in today's or yesterday's dir (where a running ffmpeg writes). */
export function newestSegmentFile(
  cameraId: string,
  cameraDir: string,
  nowMs: number,
): SegmentFile | null {
  for (const ms of [nowMs + DAY_MS, nowMs, nowMs - DAY_MS]) {
    const day = utcDay(ms);
    let newest: SegmentFile | null = null;
    for (const file of readdirOrEmpty(join(cameraDir, day))) {
      const entry = segmentFile(cameraId, cameraDir, day, file);
      if (entry && (!newest || entry.startMs > newest.startMs)) newest = entry;
    }
    if (newest) return newest;
  }
  return null;
}

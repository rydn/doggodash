// Frames for one VLM job (docs/phase6-design.md s4.3): 4-6 JPEGs cut by ffmpeg from the closed
// recording segments (main stream preferred, like the thumbnailer), cropped to the union of the
// dog's boxes grown by 30 % (the whole frame for a bark without a track), 448 px on the long
// side. They are written under <data>/tmp/vlm, read back and deleted at once: only their bytes
// travel, and only to the local llama-server.
import { mkdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "@doggodash/db";
import { trackSamples, tracks } from "@doggodash/db";
import type { Box } from "@doggodash/shared";
import { eq } from "drizzle-orm";
import { coveringSegment } from "../analytics/queries.js";
import { SEEK_END_MARGIN_MS } from "../analytics/thumbnails.js";
import type { ClipRunner } from "../playback/clips.js";
import { segmentFilePath } from "../retention/pass.js";

export const MIN_FRAMES = 4;
export const MAX_FRAMES = 6;
/** One more frame per this much event time, between MIN_FRAMES and MAX_FRAMES. */
export const MS_PER_FRAME = 5000;
export const FRAME_LONG_SIDE = 448;
export const CROP_GROW = 0.3;
/** ...and at least this fraction of the frame on each axis. */
export const CROP_MIN_SIZE = 0.15;
export const FRAME_TIMEOUT_MS = 15_000;

/** Evenly spaced times inside [startMs, endMs] (centres of n equal parts). */
export function frameTimes(startMs: number, endMs: number): number[] {
  const span = Math.max(0, endMs - startMs);
  const n = Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, Math.round(span / MS_PER_FRAME)));
  return Array.from({ length: n }, (_, i) => Math.round(startMs + ((i + 0.5) / n) * span));
}

/** The union of the boxes grown by CROP_GROW (at least CROP_MIN_SIZE), inside the frame. */
export function unionCrop(boxes: readonly Box[]): Box | null {
  if (boxes.length === 0) return null;
  let x0 = 1;
  let y0 = 1;
  let x1 = 0;
  let y1 = 0;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x);
    y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w);
    y1 = Math.max(y1, b.y + b.h);
  }
  const axis = (lo: number, hi: number) => {
    const size = Math.max(0, hi - lo);
    const grown = Math.min(1, Math.max(CROP_MIN_SIZE, size * (1 + CROP_GROW)));
    const start = Math.min(Math.max(0, lo + size / 2 - grown / 2), 1 - grown);
    return [start, grown] as const;
  };
  const [x, w] = axis(x0, x1);
  const [y, h] = axis(y0, y1);
  return { x, y, w, h };
}

/** The crop for a track: the union of its sample boxes (its best box without samples). */
export function trackCrop(db: Db, trackId: number): Box | null {
  const boxes = db
    .select({ x: trackSamples.x, y: trackSamples.y, w: trackSamples.w, h: trackSamples.h })
    .from(trackSamples)
    .where(eq(trackSamples.trackId, trackId))
    .all();
  if (boxes.length > 0) return unionCrop(boxes);
  const best = db
    .select({ x: tracks.bestX, y: tracks.bestY, w: tracks.bestW, h: tracks.bestH })
    .from(tracks)
    .where(eq(tracks.id, trackId))
    .get();
  return best ? unionCrop([best]) : null;
}

const fixed = (n: number) => n.toFixed(4);

/** ffmpeg arguments that write one JPEG at `offsetMs` into `input`, cropped and scaled. */
export function frameArgs(
  input: string,
  offsetMs: number,
  crop: Box | null,
  output: string,
): string[] {
  const filters: string[] = [];
  if (crop) {
    filters.push(
      `crop=w=trunc(iw*${fixed(crop.w)}/2)*2:h=trunc(ih*${fixed(crop.h)}/2)*2` +
        `:x=trunc(iw*${fixed(crop.x)}):y=trunc(ih*${fixed(crop.y)})`,
    );
  }
  const L = FRAME_LONG_SIDE;
  filters.push(`scale=w='if(gte(iw,ih),${L},-2)':h='if(gte(iw,ih),-2,${L})'`);
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-ss",
    (Math.max(0, offsetMs) / 1000).toFixed(3),
    "-i",
    input,
    "-map",
    "0:v:0",
    "-frames:v",
    "1",
    "-vf",
    filters.join(","),
    "-c:v",
    "mjpeg",
    "-q:v",
    "4",
    "-f",
    "image2",
    "-update",
    "1",
    "-y",
    output,
  ];
}

export interface FrameSource {
  db: Db;
  recordingsDir: string;
  tmpDir: string;
  ffmpeg: string;
  run: ClipRunner;
  signal: AbortSignal;
}

export interface FrameResult {
  frames: Buffer[];
  /** Times with no closed segment covering them (yet). */
  missing: number;
}

/**
 * Cut the frames of one event. Times no closed segment covers are counted as missing (the
 * caller waits for them or gives up); a failing ffmpeg throws.
 */
export async function extractFrames(
  src: FrameSource,
  job: { id: number; cameraId: string; startMs: number; endMs: number },
  crop: Box | null,
): Promise<FrameResult> {
  await mkdir(src.tmpDir, { recursive: true, mode: 0o700 });
  const frames: Buffer[] = [];
  let missing = 0;
  const times = frameTimes(job.startMs, job.endMs);
  for (const [i, ts] of times.entries()) {
    const segment = coveringSegment(src.db, job.cameraId, ts);
    const input = segment ? segmentFilePath(src.recordingsDir, segment.path) : null;
    if (!segment || input === null) {
      missing += 1;
      continue;
    }
    const maxOffset = Math.max(
      0,
      Math.min(segment.endMs - segment.startMs, segment.durationMs) - SEEK_END_MARGIN_MS,
    );
    const offsetMs = Math.min(Math.max(0, ts - segment.startMs), maxOffset);
    const output = join(src.tmpDir, `job-${job.id}-${i}.jpg`);
    try {
      await src.run(
        src.ffmpeg,
        frameArgs(input, offsetMs, crop, output),
        AbortSignal.any([src.signal, AbortSignal.timeout(FRAME_TIMEOUT_MS)]),
      );
      frames.push(await readFile(output));
    } finally {
      await unlink(output).catch(() => undefined);
    }
  }
  return { frames, missing };
}

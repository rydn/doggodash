// HLS VOD over the recorded fMP4 files, without remuxing: every file is ftyp + moov (the init
// section) followed by moof/mdat fragments, so a playlist can address the init section and the
// media of each file with byte ranges of the same URL.
import { open, stat } from "node:fs/promises";

/** Where one recorded file's init section ends, and its size. */
export interface FragmentedLayout {
  /** Byte offset of the end of the moov box (= length of the init section). */
  initEnd: number;
  /** File size in bytes. */
  size: number;
}

const HEADER_BYTES = 16;

/**
 * Walk the top-level ISO BMFF boxes from the start of the file until the end of moov. Throws
 * when the file does not start with ftyp, a box header is invalid, or moov is missing or not
 * followed by media data.
 */
export async function scanFragmentedMp4(file: string): Promise<FragmentedLayout> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const header = Buffer.alloc(HEADER_BYTES);
    let offset = 0;
    let first = true;
    while (offset + 8 <= size) {
      const { bytesRead } = await handle.read(header, 0, HEADER_BYTES, offset);
      if (bytesRead < 8) break;
      let boxSize = header.readUInt32BE(0);
      const type = header.toString("latin1", 4, 8);
      if (boxSize === 1) {
        if (bytesRead < 16) throw new Error("truncated box header");
        boxSize = Number(header.readBigUInt64BE(8));
      } else if (boxSize === 0) {
        boxSize = size - offset;
      }
      if (boxSize < 8 || offset + boxSize > size || !Number.isSafeInteger(boxSize)) {
        throw new Error(`invalid ${JSON.stringify(type)} box at ${offset}`);
      }
      if (first && type !== "ftyp") throw new Error("not an MP4 file (no ftyp)");
      first = false;
      if (type === "moof" || type === "mdat") throw new Error("media data before moov");
      offset += boxSize;
      if (type === "moov") {
        if (offset >= size) throw new Error("no media after moov");
        return { initEnd: offset, size };
      }
    }
    throw new Error("no moov box");
  } finally {
    await handle.close();
  }
}

/**
 * Memoises the layout per segment id: indexed files are immutable, so one header scan per file
 * is enough. A hit is confirmed with a stat (same size), so a file deleted by retention or on
 * a volume that went away drops out of the playlist. Failures are not cached.
 */
export class LayoutCache {
  readonly #entries = new Map<number, FragmentedLayout>();
  readonly #max: number;
  readonly #scan: (file: string) => Promise<FragmentedLayout>;
  readonly #size: (file: string) => Promise<number>;

  constructor(
    options: {
      max?: number;
      scan?: (file: string) => Promise<FragmentedLayout>;
      size?: (file: string) => Promise<number>;
    } = {},
  ) {
    this.#max = options.max ?? 20_000;
    this.#scan = options.scan ?? scanFragmentedMp4;
    this.#size = options.size ?? (async (file) => (await stat(file)).size);
  }

  async get(id: number, file: string): Promise<FragmentedLayout> {
    const hit = this.#entries.get(id);
    if (hit) {
      this.#entries.delete(id);
      const size = await this.#size(file).catch(() => null);
      if (size === hit.size) {
        // Re-insert to refresh recency: Map iteration order is insertion order.
        this.#entries.set(id, hit);
        return hit;
      }
    }
    const layout = await this.#scan(file);
    this.#entries.set(id, layout);
    if (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    return layout;
  }

  get size(): number {
    return this.#entries.size;
  }
}

export interface VodEntry {
  /** URL of the whole file (served with Range support). */
  url: string;
  startMs: number;
  durationMs: number;
  layout: FragmentedLayout;
}

/** Design-3: segments are 60 s +/- one keyframe interval. */
export const VOD_TARGET_DURATION_S = 63;

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

/**
 * The VOD playlist. Every file gets EXT-X-DISCONTINUITY (its timestamps restart at zero),
 * EXT-X-MAP with its own init section, EXT-X-PROGRAM-DATE-TIME of its start (so gaps between
 * files show as date jumps) and one media segment covering the rest of the file.
 */
export function buildVodPlaylist(entries: readonly VodEntry[]): string {
  const longest = entries.reduce((max, e) => Math.max(max, Math.ceil(e.durationMs / 1000)), 0);
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-TARGETDURATION:${Math.max(VOD_TARGET_DURATION_S, longest)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-INDEPENDENT-SEGMENTS",
  ];
  entries.forEach((entry, index) => {
    const { initEnd, size } = entry.layout;
    if (index > 0) lines.push("#EXT-X-DISCONTINUITY");
    lines.push(
      `#EXT-X-MAP:URI="${entry.url}",BYTERANGE="${initEnd}@0"`,
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(entry.startMs).toISOString()}`,
      `#EXTINF:${seconds(entry.durationMs)},`,
      `#EXT-X-BYTERANGE:${size - initEnd}@${initEnd}`,
      entry.url,
    );
  });
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";

/** What the indexer needs from ffprobe for one segment. */
export interface SegmentProbe {
  /** Duration of the video stream (the container's only when the stream has none). */
  durationMs: number;
  /**
   * The container's duration when it disagrees with the video stream's by more than
   * DURATION_MISMATCH_MS: an audio timestamp jump (a resumed RTSP session) stretches the
   * container to hours while the video holds seconds. Diagnostics only.
   */
  containerDurationMs?: number;
  bytes: number;
  videoCodec: string | null;
  audioCodec: string | null;
  audioRate: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
}

/** null when the file is unreadable (no video stream or no duration). */
export type ProbeFile = (absPath: string) => Promise<SegmentProbe | null>;

/** True when the stream can be opened and read. */
export type ProbeStream = (url: string) => Promise<boolean>;

/** Container and video durations further apart than this mean the timestamps jumped. */
export const DURATION_MISMATCH_MS = 2000;

function num(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function rate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const [a, b] = value.split("/").map(Number);
  if (a === undefined || b === undefined || !(a > 0) || !(b > 0)) return null;
  return a / b;
}

/**
 * Parse `ffprobe -show_format -show_streams -of json`. The duration is the video stream's: the
 * container's is the longest stream's, and one bad audio timestamp makes it 14 h. Fragmented MP4
 * has no nb_frames, so fps falls back to avg_frame_rate.
 */
export function parseFfprobeJson(json: unknown, fileBytes: number): SegmentProbe | null {
  if (typeof json !== "object" || json === null) return null;
  const root = json as { format?: Record<string, unknown>; streams?: Record<string, unknown>[] };
  const streams = Array.isArray(root.streams) ? root.streams : [];
  const video = streams.find((s) => s["codec_type"] === "video");
  const audio = streams.find((s) => s["codec_type"] === "audio");
  const positive = (v: unknown) => {
    const n = num(v);
    return n !== null && n > 0 ? n : null;
  };
  const formatDuration = positive(root.format?.["duration"]);
  const duration = positive(video?.["duration"]) ?? formatDuration;
  if (!video || duration === null) return null;
  const mismatch =
    formatDuration !== null && Math.abs(formatDuration - duration) * 1000 > DURATION_MISMATCH_MS;
  const frames = num(video["nb_frames"]);
  const fpsRaw =
    frames !== null && frames > 0
      ? frames / duration
      : (rate(video["avg_frame_rate"]) ?? rate(video["r_frame_rate"]));
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  const int = (v: unknown) => {
    const n = num(v);
    return n !== null && n > 0 ? Math.round(n) : null;
  };
  return {
    durationMs: Math.round(duration * 1000),
    ...(mismatch ? { containerDurationMs: Math.round(formatDuration * 1000) } : {}),
    bytes: int(root.format?.["size"]) ?? fileBytes,
    videoCodec: str(video["codec_name"]),
    audioCodec: audio ? str(audio["codec_name"]) : null,
    audioRate: audio ? int(audio["sample_rate"]) : null,
    width: int(video["width"]),
    height: int(video["height"]),
    fps: fpsRaw === null ? null : Math.round(fpsRaw * 100) / 100,
  };
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

export function ffprobeFile(ffprobe: string, timeoutMs = 20_000): ProbeFile {
  return async (absPath) => {
    let bytes: number;
    try {
      bytes = (await stat(absPath)).size;
    } catch {
      return null;
    }
    const out = await run(
      ffprobe,
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", absPath],
      timeoutMs,
    );
    if (out === null) return null;
    try {
      return parseFfprobeJson(JSON.parse(out), bytes);
    } catch {
      return null;
    }
  };
}

/**
 * Probe an RTSP stream (the main stream while degraded): 5 s socket timeout, 15 s overall.
 * Reading one video packet proves media flows, not only that RTSP answered.
 */
export function ffprobeStream(ffprobe: string, timeoutMs = 15_000): ProbeStream {
  return async (url) => {
    const out = await run(
      ffprobe,
      [
        "-v",
        "error",
        "-rtsp_transport",
        "tcp",
        "-timeout",
        "5000000",
        "-select_streams",
        "v:0",
        "-read_intervals",
        "%+#1",
        "-show_entries",
        "packet=pts",
        "-of",
        "csv=p=0",
        url,
      ],
      timeoutMs,
    );
    return out !== null && out.trim() !== "";
  };
}

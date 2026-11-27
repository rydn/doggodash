// Pure helpers around ffprobe: argument lists and parsing of `-show_streams -show_format -of json`.

export interface VideoStreamInfo {
  index: number;
  codec: string;
  profile: string | null;
  width: number | null;
  height: number | null;
  /** From avg_frame_rate, falling back to r_frame_rate. */
  fps: number | null;
  pix_fmt: string | null;
  level: number | null;
}

export interface AudioStreamInfo {
  index: number;
  codec: string;
  profile: string | null;
  sample_rate: number | null;
  channels: number | null;
  channel_layout: string | null;
}

export interface ProbeInfo {
  format: string | null;
  video: VideoStreamInfo[];
  audio: AudioStreamInfo[];
  /** Streams that are neither video nor audio (data, subtitles), by codec_type. */
  other: string[];
}

/** RTSP socket timeout given to ffmpeg/ffprobe, in seconds. */
export const DEFAULT_IO_TIMEOUT_S = 10;

/** Input options for an RTSP or file input. RTSP always uses TCP transport. */
export function inputArgs(input: string, ioTimeoutS = DEFAULT_IO_TIMEOUT_S): string[] {
  if (!/^rtsps?:\/\//i.test(input)) return ["-i", input];
  return ["-rtsp_transport", "tcp", "-timeout", String(ioTimeoutS * 1_000_000), "-i", input];
}

export function ffprobeStreamsArgs(input: string, ioTimeoutS = DEFAULT_IO_TIMEOUT_S): string[] {
  return [
    "-v",
    "error",
    "-hide_banner",
    "-show_streams",
    "-show_format",
    "-of",
    "json",
    ...inputArgs(input, ioTimeoutS),
  ];
}

/** "15/1" -> 15, "30000/1001" -> 29.97, "0/0" -> null. */
export function parseRate(rate: unknown): number | null {
  if (typeof rate !== "string") return null;
  const [num, den] = rate.split("/").map(Number);
  if (num === undefined || !Number.isFinite(num)) return null;
  if (den === undefined) return num > 0 ? num : null;
  if (!Number.isFinite(den) || den === 0 || num === 0) return null;
  return Math.round((num / den) * 1000) / 1000;
}

function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" && value !== "unknown" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class FfprobeParseError extends Error {
  override name = "FfprobeParseError";
}

/** Parse ffprobe JSON output (text or already-parsed) into the fields the probe records. */
export function parseFfprobe(output: string | unknown): ProbeInfo {
  let data: unknown = output;
  if (typeof output === "string") {
    try {
      data = JSON.parse(output);
    } catch {
      throw new FfprobeParseError("ffprobe output is not valid JSON");
    }
  }
  if (!isRecord(data) || !Array.isArray(data["streams"])) {
    throw new FfprobeParseError("ffprobe output has no streams array");
  }
  const info: ProbeInfo = { format: null, video: [], audio: [], other: [] };
  const format = data["format"];
  if (isRecord(format)) info.format = str(format["format_name"]);

  for (const s of data["streams"] as unknown[]) {
    if (!isRecord(s)) continue;
    const index = num(s["index"]) ?? -1;
    const codec = str(s["codec_name"]) ?? "unknown";
    switch (s["codec_type"]) {
      case "video":
        info.video.push({
          index,
          codec,
          profile: str(s["profile"]),
          width: num(s["width"]),
          height: num(s["height"]),
          fps: parseRate(s["avg_frame_rate"]) ?? parseRate(s["r_frame_rate"]),
          pix_fmt: str(s["pix_fmt"]),
          level: num(s["level"]),
        });
        break;
      case "audio":
        info.audio.push({
          index,
          codec,
          profile: str(s["profile"]),
          sample_rate: num(s["sample_rate"]),
          channels: num(s["channels"]),
          channel_layout: str(s["channel_layout"]),
        });
        break;
      default:
        info.other.push(`${String(s["codec_type"] ?? "unknown")}:${codec}`);
    }
  }
  return info;
}

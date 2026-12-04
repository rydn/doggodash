import { join } from "node:path";

export interface RecorderArgsInput {
  /** go2rtc loopback restream (rtsp://127.0.0.1:<port>/<id>_main, or _sub when degraded). */
  inputUrl: string;
  /** <recordings>/<cameraId>: segments go to <cameraDir>/<YYYY-MM-DD>/<HH-MM-SS>.mp4 (UTC). */
  cameraDir: string;
  segmentSeconds: number;
  audioBitrateKbps: number;
  audioSampleRate: number;
}

/**
 * RTSP socket I/O timeout: ffmpeg 8's rtsp demuxer takes `-timeout` in microseconds. Shorter than
 * a typical Wi-Fi blip (5-20 s) so the "Failed reading RTSP data" line comes before go2rtc
 * resumes the session; the recorder restarts ffmpeg on it (see stderr.ts).
 */
export const RTSP_IO_TIMEOUT_US = 5_000_000;

/**
 * Child env on top of the supervisor's minimal env. TZ=UTC makes the strftime file names UTC:
 * local names would repeat (and overwrite each other) in the DST fall-back hour.
 */
export const RECORDER_ENV: Readonly<Record<string, string>> = { TZ: "UTC" };

/**
 * Options of the mp4 muxer inside the segment muxer. `flush_packets=1` writes each fragment to the
 * file as soon as the muxer emits it (one write per keyframe, since fMP4 buffers the fragment
 * itself). Without it ffmpeg 8 holds the output in a 256 KiB AVIO buffer: a quiet scene at a low
 * bitrate (20 KB/s) then grows the file only every 13 s, which trips the recorder's 12 s growth
 * watchdog (task #108). A top-level `-flush_packets 1` does not reach the segment's inner muxer.
 */
export const SEGMENT_FORMAT_OPTIONS =
  "movflags=+frag_keyframe+empty_moov+default_base_moof:flush_packets=1";

/**
 * ffmpeg arguments of one recorder: video copied, audio (camera G.711) to AAC because fMP4 cannot
 * carry pcm_alaw, fragmented MP4 segments cut on keyframes at the clock boundary and flushed to
 * the file per fragment, and one csv line "<basename>,<start>,<end>" on stdout per closed segment.
 */
export function buildRecorderArgs(input: RecorderArgsInput): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "warning",
    "-nostats",
    "-rtsp_transport",
    "tcp",
    "-timeout",
    String(RTSP_IO_TIMEOUT_US),
    "-fflags",
    "+genpts",
    "-i",
    input.inputUrl,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    `${input.audioBitrateKbps}k`,
    "-ar",
    String(input.audioSampleRate),
    "-ac",
    "1",
    "-f",
    "segment",
    "-segment_time",
    String(input.segmentSeconds),
    "-segment_atclocktime",
    "1",
    "-reset_timestamps",
    "1",
    "-segment_format",
    "mp4",
    "-segment_format_options",
    SEGMENT_FORMAT_OPTIONS,
    "-strftime",
    "1",
    "-segment_list",
    "pipe:1",
    "-segment_list_type",
    "csv",
    join(input.cameraDir, "%Y-%m-%d", "%H-%M-%S.mp4"),
  ];
}

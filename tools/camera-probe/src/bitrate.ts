// Pure bitrate maths over the packet stream that ffprobe prints with
// `-show_entries packet=stream_index,pts_time,dts_time,size,flags -of compact=p=0`.

import { inputArgs } from "./ffprobe.js";

export interface Packet {
  stream: number;
  /** Presentation time in seconds (dts when pts is missing); null when neither is known. */
  time: number | null;
  size: number;
  keyframe: boolean;
}

/** ffprobe args that stream one line per packet until killed or the duration is read. */
export function ffprobePacketsArgs(input: string, durationS: number): string[] {
  return [
    "-v",
    "error",
    "-hide_banner",
    "-read_intervals",
    `%+${durationS}`,
    "-show_entries",
    "packet=stream_index,pts_time,dts_time,size,flags",
    "-of",
    "compact=p=0:nk=0",
    ...inputArgs(input),
  ];
}

/** Parse one compact line like `stream_index=0|pts_time=1.200000|dts_time=N/A|size=4123|flags=K__`. */
export function parsePacketLine(line: string): Packet | null {
  const fields = new Map<string, string>();
  for (const part of line.trim().split("|")) {
    const eq = part.indexOf("=");
    if (eq > 0) fields.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const stream = Number(fields.get("stream_index"));
  const size = Number(fields.get("size"));
  if (!Number.isInteger(stream) || !Number.isFinite(size) || fields.get("size") === undefined) {
    return null;
  }
  const toTime = (v: string | undefined) => {
    if (v === undefined || v === "N/A" || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const time = toTime(fields.get("pts_time")) ?? toTime(fields.get("dts_time"));
  return { stream, time, size, keyframe: (fields.get("flags") ?? "").startsWith("K") };
}

export interface StreamBitrate {
  stream: number;
  packets: number;
  bytes: number;
  /** Media seconds covered: last time - first time. */
  span_s: number;
  avg_kbps: number | null;
  /** Highest bitrate over any whole window of windowS seconds. */
  peak_kbps: number | null;
  /** Lowest bitrate over any whole window (shows stalls or very static scenes). */
  min_kbps: number | null;
  /** Packets per second; for video with one frame per packet this is the frame rate. */
  packet_rate: number | null;
  keyframes: number;
  /** Mean seconds between keyframes (GOP length); null when every packet is a keyframe. */
  avg_keyframe_interval_s: number | null;
}

export interface BitrateSummary {
  window_s: number;
  streams: StreamBitrate[];
  total_avg_kbps: number | null;
}

const round = (n: number, digits = 1) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

export function kbps(bytes: number, seconds: number): number | null {
  if (!(seconds > 0)) return null;
  return round((bytes * 8) / seconds / 1000);
}

interface StreamAcc {
  packets: number;
  bytes: number;
  first: number | null;
  last: number | null;
  keyTimes: number[];
  /** Bytes per window index, measured from this stream's first timestamp. */
  windows: Map<number, number>;
}

/** Accumulates packets incrementally (a 10 minute run is ~10k packets, so memory is tiny). */
export class BitrateAccumulator {
  readonly windowS: number;
  private readonly streams = new Map<number, StreamAcc>();

  constructor(windowS = 10) {
    if (!(windowS > 0)) throw new RangeError("windowS must be > 0");
    this.windowS = windowS;
  }

  add(p: Packet): void {
    let acc = this.streams.get(p.stream);
    if (!acc) {
      acc = { packets: 0, bytes: 0, first: null, last: null, keyTimes: [], windows: new Map() };
      this.streams.set(p.stream, acc);
    }
    acc.packets += 1;
    acc.bytes += p.size;
    if (p.time === null) return;
    // Windows are measured from the first timestamp seen; B-frame reordering can put a later
    // packet slightly before it, which is clamped into window 0.
    acc.first ??= p.time;
    acc.last = acc.last === null ? p.time : Math.max(acc.last, p.time);
    if (p.keyframe) acc.keyTimes.push(p.time);
    const w = Math.max(0, Math.floor((p.time - acc.first) / this.windowS));
    acc.windows.set(w, (acc.windows.get(w) ?? 0) + p.size);
  }

  /** Packets seen so far, over all streams. */
  get packetCount(): number {
    let n = 0;
    for (const acc of this.streams.values()) n += acc.packets;
    return n;
  }

  summary(): BitrateSummary {
    const streams: StreamBitrate[] = [];
    for (const [stream, acc] of [...this.streams].sort((a, b) => a[0] - b[0])) {
      const span = acc.first !== null && acc.last !== null ? acc.last - acc.first : 0;
      // Only whole windows count for peak/min; the last one is usually partial.
      const whole = Math.floor(span / this.windowS);
      const windowRates: number[] = [];
      for (let w = 0; w < whole; w++) {
        windowRates.push(kbps(acc.windows.get(w) ?? 0, this.windowS) ?? 0);
      }
      const gaps: number[] = [];
      for (let i = 1; i < acc.keyTimes.length; i++) {
        const a = acc.keyTimes[i - 1];
        const b = acc.keyTimes[i];
        if (a !== undefined && b !== undefined) gaps.push(b - a);
      }
      streams.push({
        stream,
        packets: acc.packets,
        bytes: acc.bytes,
        span_s: round(span, 3),
        avg_kbps: kbps(acc.bytes, span),
        peak_kbps: windowRates.length > 0 ? Math.max(...windowRates) : null,
        min_kbps: windowRates.length > 0 ? Math.min(...windowRates) : null,
        packet_rate: span > 0 ? round((acc.packets - 1) / span, 2) : null,
        keyframes: acc.keyTimes.length,
        // Audio packets are all "keyframes"; a GOP only means something when some are not.
        avg_keyframe_interval_s:
          gaps.length > 0 && acc.keyTimes.length < acc.packets
            ? round(gaps.reduce((s, g) => s + g, 0) / gaps.length, 2)
            : null,
      });
    }
    const rates = streams.map((s) => s.avg_kbps);
    const total = rates.every((r) => r !== null) && rates.length > 0;
    return {
      window_s: this.windowS,
      streams,
      total_avg_kbps: total ? round(rates.reduce<number>((s, r) => s + (r ?? 0), 0)) : null,
    };
  }
}

/** Storage estimate for a stream recorded around the clock. */
export function gibPerDay(kbpsValue: number): number {
  return round((kbpsValue * 1000 * 86_400) / 8 / 1024 ** 3, 2);
}

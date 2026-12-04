// go2rtc GET /api/streams, reduced to the numbers health needs. go2rtc masks the userinfo of the
// source URLs it reports (`rtsp://***@host/path`), but they still name camera hosts and paths:
// the raw answer is never logged or stored.
//
// Shape (v1.10.0): { "<stream>": { producers: [...], consumers: [...] | null } }. A producer
// that is not connected is just { url }; a connected one carries format_name, protocol,
// remote_addr, receivers and bytes_recv (omitted while 0).
import type { RecorderState, StreamHealthState } from "@doggodash/shared";

export interface Go2rtcStreamInfo {
  /** At least one producer holds a connection to the camera. */
  connected: boolean;
  /** bytes_recv summed over the connected producers (go2rtc's counter, per connection). */
  bytesRecv: number;
  consumers: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseGo2rtcStreams(json: unknown): Map<string, Go2rtcStreamInfo> {
  const out = new Map<string, Go2rtcStreamInfo>();
  if (!isRecord(json)) return out;
  for (const [name, stream] of Object.entries(json)) {
    if (!isRecord(stream)) continue;
    let connected = false;
    let bytesRecv = 0;
    const producers = Array.isArray(stream["producers"]) ? stream["producers"] : [];
    for (const producer of producers) {
      if (!isRecord(producer)) continue;
      const bytes = producer["bytes_recv"];
      const live =
        typeof producer["format_name"] === "string" ||
        typeof producer["remote_addr"] === "string" ||
        typeof bytes === "number";
      if (!live) continue;
      connected = true;
      if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) bytesRecv += bytes;
    }
    const consumers = Array.isArray(stream["consumers"]) ? stream["consumers"].length : 0;
    out.set(name, { connected, bytesRecv, consumers });
  }
  return out;
}

/**
 * Bytes received since the previous sample (`previous` null: the producer was not connected
 * then). A smaller counter means go2rtc reconnected to the camera (new connection, new
 * counter): everything it has now is new.
 */
export function bytesDelta(previous: number | null, current: number): number {
  if (previous === null) return current;
  return current >= previous ? current - previous : current;
}

/**
 * Per-stream state for one poll:
 * - online: video arrived since the last poll;
 * - degraded: main while the recorder has fallen back to sub;
 * - idle: nobody consumes it, which is normal for _sub (and for main when the recorder is
 *   stopped): go2rtc then holds no camera session;
 * - offline: it should be delivering and is not (consumer waiting, frozen producer, recorder
 *   retrying, or the stream missing from go2rtc).
 */
export function streamHealthState(input: {
  kind: "main" | "sub";
  info: Go2rtcStreamInfo | undefined;
  receiving: boolean;
  recorder: RecorderState;
}): StreamHealthState {
  const { kind, info, receiving, recorder } = input;
  if (receiving) return "online";
  if (kind === "main" && recorder.state === "degraded") return "degraded";
  const recorderWantsIt = recorder.state !== "stopped" && (recorder.stream ?? "main") === kind;
  if (info === undefined) return "offline";
  if (info.consumers === 0 && !info.connected && !recorderWantsIt) return "idle";
  return "offline";
}

const STATE_RANK: Record<StreamHealthState, number> = {
  idle: 0,
  online: 1,
  degraded: 2,
  offline: 3,
};

/** The state a heartbeat minute reports: the worst one seen in it. */
export function worseState(a: StreamHealthState, b: StreamHealthState): StreamHealthState {
  return STATE_RANK[b] > STATE_RANK[a] ? b : a;
}

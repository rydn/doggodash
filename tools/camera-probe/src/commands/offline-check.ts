// offline-check: a repeatable connectivity check for the 0.6 WAN-block test. Per camera: RTSP
// answers an OPTIONS request, ONVIF answers GetSystemDateAndTime, and the camera clock vs the host.
// It needs no credentials (both requests are unauthenticated), so nothing secret goes on the wire.

import { Socket } from "node:net";
import {
  type CameraClock,
  clockDriftSeconds,
  GET_SYSTEM_DATE_AND_TIME_BODY,
  parseSystemDateAndTime,
} from "../clock.js";
import { type Context, hostInfo, SCHEMA_VERSION, timestamp } from "../context.js";
import { sleep } from "../proc.js";

export interface OfflineCheckOptions {
  repeat: number;
  intervalS: number;
  timeoutMs: number;
  /** Fail the check when |camera - host| exceeds this many seconds. */
  maxDriftS: number;
}

export interface RtspCheck {
  ok: boolean;
  status: string | null;
  ms: number;
  error?: string;
}

/** First line of an RTSP response, e.g. "RTSP/1.0 200 OK"; null if it is not RTSP. */
export function parseRtspStatusLine(response: string): string | null {
  const line = response.split("\r\n")[0] ?? "";
  return /^RTSP\/1\.0 \d{3}/.test(line) ? line.trim() : null;
}

/** Send an unauthenticated OPTIONS; any RTSP status (200, 401, ...) means the server is up. */
export function rtspOptions(host: string, port: number, timeoutMs: number): Promise<RtspCheck> {
  const start = Date.now();
  return new Promise((resolve) => {
    const socket = new Socket();
    let buf = "";
    let settled = false;
    const done = (r: Omit<RtspCheck, "ms">) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ...r, ms: Date.now() - start });
    };
    socket.setTimeout(timeoutMs, () => done({ ok: false, status: null, error: "timeout" }));
    socket.on("error", (err) => done({ ok: false, status: null, error: err.message }));
    socket.connect(port, host, () => {
      socket.write(
        `OPTIONS rtsp://${host}:${port}/ RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: doggodash-camera-probe\r\n\r\n`,
      );
    });
    // A peer that closes (FIN) without a full reply line, e.g. at a session limit.
    socket.on("close", () =>
      done({
        ok: false,
        status: null,
        error: buf
          ? "not an RTSP reply (closed after a partial line)"
          : "closed without RTSP reply",
      }),
    );
    socket.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      if (buf.includes("\r\n")) {
        const status = parseRtspStatusLine(buf);
        done(
          status ? { ok: true, status } : { ok: false, status: null, error: "not an RTSP reply" },
        );
      }
    });
  });
}

export interface ClockCheck {
  ok: boolean;
  ms: number;
  camera_utc?: string;
  drift_s?: number;
  date_time_type?: string | null;
  timezone?: string | null;
  error?: string;
}

export async function onvifClock(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<ClockCheck> {
  const sentAt = Date.now();
  try {
    const res = await fetch(`http://${host}:${port}/onvif/device_service`, {
      method: "POST",
      headers: { "Content-Type": "application/soap+xml; charset=utf-8" },
      body: GET_SYSTEM_DATE_AND_TIME_BODY,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const receivedAt = Date.now();
    if (!res.ok) return { ok: false, ms: receivedAt - sentAt, error: `HTTP ${res.status}` };
    const clock: CameraClock = parseSystemDateAndTime(text);
    return {
      ok: true,
      ms: receivedAt - sentAt,
      camera_utc: clock.utc.toISOString(),
      drift_s: clockDriftSeconds(clock.utc, sentAt, receivedAt),
      date_time_type: clock.dateTimeType,
      timezone: clock.timezone,
    };
  } catch (err) {
    return { ok: false, ms: Date.now() - sentAt, error: (err as Error).message };
  }
}

export async function offlineCheckCommand(ctx: Context, o: OfflineCheckOptions) {
  const cams = ctx.targets.flatMap((t) => (t.camera ? [t.camera] : []));
  if (ctx.dryRun) {
    for (const c of cams) {
      ctx.log(
        `${c.id}: RTSP OPTIONS to port ${c.rtsp.port}; ONVIF GetSystemDateAndTime on port ${c.onvif.port}`,
      );
    }
    return 0;
  }
  const rounds: unknown[] = [];
  let failures = 0;
  for (let i = 0; i < o.repeat; i++) {
    if (i > 0) await sleep(o.intervalS * 1000);
    const at = new Date().toISOString();
    const results = await Promise.all(
      cams.map(async (c) => {
        const [rtsp, clock] = await Promise.all([
          rtspOptions(c.host, c.rtsp.port, o.timeoutMs),
          onvifClock(c.host, c.onvif.port, o.timeoutMs),
        ]);
        const driftOk = clock.drift_s !== undefined && Math.abs(clock.drift_s) <= o.maxDriftS;
        const ok = rtsp.ok && clock.ok && driftOk;
        if (!ok) failures += 1;
        ctx.log(
          `${at} ${c.id}: ${ok ? "OK  " : "FAIL"} rtsp ${rtsp.ok ? `${rtsp.status} (${rtsp.ms} ms)` : `down: ${rtsp.error}`}; ` +
            `onvif ${clock.ok ? `up (${clock.ms} ms), clock drift ${clock.drift_s} s, ${clock.date_time_type ?? "?"}` : `down: ${clock.error}`}` +
            (clock.ok && !driftOk ? ` (exceeds ${o.maxDriftS} s)` : ""),
        );
        return { camera: c.id, ok, rtsp, onvif: clock };
      }),
    );
    rounds.push({ at, results });
  }
  const file = ctx.writeOut(`${timestamp()}-offline-check.json`, {
    schema_version: SCHEMA_VERSION,
    kind: "offline-check",
    measured_at: new Date().toISOString(),
    host: hostInfo({}),
    params: o,
    rounds,
  });
  ctx.log(
    `wrote ${file} (${failures === 0 ? "all checks passed" : `${failures} failed check(s)`})`,
  );
  return failures === 0 ? 0 : 1;
}

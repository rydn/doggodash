import { type RawData, WebSocket } from "ws";
import type { Logger } from "../log.js";

/** Pause the upstream while this much is waiting to reach the browser. */
export const PROXY_HIGH_WATER_BYTES = 4 * 1024 * 1024;
/** Client messages kept while the upstream is still connecting. */
const MAX_PENDING_MESSAGES = 64;

export interface ProxyOptions {
  /** Close both sides after this long (the player reconnects). */
  maxMs: number;
  log: Logger;
  highWaterBytes?: number;
  /** Upstream handshake timeout (default 5 s). */
  connectTimeoutMs?: number;
  /** Extra upstream handshake headers (go2rtc's Authorization; never put credentials in the URL). */
  headers?: Record<string, string>;
  /**
   * Hold the upstream connection back until this settles (a rejection counts as settled). The
   * client's messages queue meanwhile. Used to open a camera session only after another closed.
   */
  ready?: Promise<unknown>;
}

export interface ProxySession {
  /** Close both sides. */
  close(code: number, reason: string): void;
  /** Resolves once both sides are closed, with why it ended. */
  readonly done: Promise<string>;
}

/** Codes an endpoint may send in a close frame (1004-1006 and 1015 are reserved). */
function sendableCode(code: number, fallback: number): number {
  const valid =
    (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999);
  return valid ? code : fallback;
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.CLOSED) return;
  if (socket.readyState === WebSocket.CONNECTING) {
    socket.terminate();
    return;
  }
  try {
    socket.close(sendableCode(code, 1000), reason.slice(0, 120));
  } catch {
    socket.terminate();
  }
}

/**
 * Pipe a browser WebSocket to a go2rtc WebSocket: every message both ways unmodified (text =
 * JSON signalling, binary = MSE fragments), upstream paused while the browser lags by more than
 * the high-water mark, both closed when either closes, errors, or the session reaches maxMs.
 */
export function proxyWebSocket(
  client: WebSocket,
  upstreamUrl: string,
  options: ProxyOptions,
): ProxySession {
  const highWater = options.highWaterBytes ?? PROXY_HIGH_WATER_BYTES;
  // null until options.ready settles; counts as "connecting" meanwhile.
  let upstream: WebSocket | null = null;
  const pending: [RawData, boolean][] = [];
  let paused = false;
  let ended: string | null = null;
  let resolveDone!: (reason: string) => void;
  const done = new Promise<string>((resolve) => {
    resolveDone = resolve;
  });

  const maxTimer = setTimeout(() => end(1000, "session time limit"), options.maxMs);

  function end(code: number, reason: string): void {
    if (ended === null) ended = reason;
    clearTimeout(maxTimer);
    closeSocket(client, code, reason);
    if (upstream) closeSocket(upstream, code, reason);
    maybeDone();
  }

  function maybeDone(): void {
    if (
      ended !== null &&
      client.readyState === WebSocket.CLOSED &&
      (upstream === null || upstream.readyState === WebSocket.CLOSED)
    ) {
      resolveDone(ended);
    }
  }

  client.on("message", (data, isBinary) => {
    if (upstream?.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary: isBinary });
    } else if (upstream === null || upstream.readyState === WebSocket.CONNECTING) {
      if (pending.length >= MAX_PENDING_MESSAGES) end(1008, "too many messages");
      else pending.push([data, isBinary]);
    }
  });

  client.on("close", (code) => {
    end(code, "client closed");
    maybeDone();
  });
  client.on("error", (err) => {
    options.log.debug({ err: err.message }, "live client socket error");
    end(1011, "client error");
  });

  function connectUpstream(): void {
    if (ended !== null) return;
    const ws = new WebSocket(upstreamUrl, {
      perMessageDeflate: false,
      handshakeTimeout: options.connectTimeoutMs ?? 5000,
      maxPayload: 64 * 1024 * 1024,
      ...(options.headers ? { headers: options.headers } : {}),
    });
    upstream = ws;
    ws.on("open", () => {
      for (const [data, isBinary] of pending.splice(0)) ws.send(data, { binary: isBinary });
    });
    ws.on("message", (data, isBinary) => {
      if (client.readyState !== WebSocket.OPEN) return;
      client.send(data, { binary: isBinary }, () => {
        if (paused && client.bufferedAmount <= highWater / 2) {
          paused = false;
          ws.resume();
        }
      });
      if (!paused && client.bufferedAmount > highWater) {
        paused = true;
        ws.pause();
      }
    });
    ws.on("close", (code) => {
      end(code === 1000 ? 1000 : 1011, "upstream closed");
      maybeDone();
    });
    ws.on("error", (err) => {
      options.log.warn({ err: err.message }, "go2rtc websocket error");
      end(1011, "upstream error");
    });
    ws.on("unexpected-response", (_req, res) => {
      options.log.warn({ status: res.statusCode }, "go2rtc refused the websocket");
      res.resume();
      end(1011, "upstream refused");
    });
  }
  if (options.ready) void options.ready.then(connectUpstream, connectUpstream);
  else connectUpstream();

  return { close: (code, reason) => end(code, reason), done };
}

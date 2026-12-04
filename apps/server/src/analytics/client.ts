// Node's side of the daemon WebSocket (design-3 s10/s11): one connection to
// ws://127.0.0.1:<port>/v1/ws with the per-start bearer token, reconnecting with backoff
// (0.5 s -> 10 s), a ping every 15 s (no pong for 30 s: reconnect), every frame validated with the
// @doggodash/shared/daemon zod schemas, and acks coalesced every 250 ms. The daemon sends hello
// first on every connection, then replays what Node has not acked, then live messages.
import {
  type DaemonEnvelope,
  daemonEnvelopeSchema,
  type Hello,
  type NodeMessage,
  nodeMessageSchema,
  PROTOCOL_VERSION,
} from "@doggodash/shared/daemon";
import { WebSocket } from "ws";
import type { Logger } from "../log.js";

export const CLIENT_BACKOFF = { initialMs: 500, maxMs: 10_000 } as const;
export const PING_INTERVAL_MS = 15_000;
export const PONG_TIMEOUT_MS = 30_000;
export const ACK_INTERVAL_MS = 250;
/** Largest frame Node accepts (a replay batches envelopes; keep frames well below this). */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** Close code: the daemon speaks another protocol version (Node stays away until it restarts). */
export const CLOSE_PROTOCOL_MISMATCH = 4000;
/** Close code: the daemon broke the wire rules (e.g. no hello first). */
export const CLOSE_PROTOCOL_ERROR = 1002;
/** Close code: a frame could not be stored; it is replayed after the reconnect. */
export const CLOSE_INGEST_FAILED = 1011;

export interface FrameResult {
  /** false: nothing of the frame was stored; the connection is closed (the daemon replays). */
  ok: boolean;
  /** Highest seq now stored, to ack. */
  upToSeq: number | null;
}

export interface DaemonClientHandlers {
  /** A hello with this server's protocol version: the connection is usable (send() works). */
  onReady(hello: Hello, envelope: DaemonEnvelope): void;
  /** The valid envelopes after the hello, in order (synchronously, one frame at a time). */
  onEnvelopes(envelopes: DaemonEnvelope[]): FrameResult;
  /** The connection closed (wasReady: it had a hello). */
  onDisconnect(info: { wasReady: boolean; code: number }): void;
  /** hello.protocolVersion is not PROTOCOL_VERSION: no reconnect until reconnectNow(). */
  onMismatch(hello: Hello): void;
}

export interface DaemonClientOptions {
  /** ws://127.0.0.1:<port>/v1/ws */
  url: string;
  token: string;
  log: Logger;
  handlers: DaemonClientHandlers;
  backoff?: Partial<{ initialMs: number; maxMs: number }>;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  ackIntervalMs?: number;
}

export type DaemonClientState = "idle" | "connecting" | "open" | "ready" | "mismatch" | "stopped";

export interface DaemonClientStats {
  connects: number;
  frames: number;
  /** Envelopes (or whole frames) that failed validation and were dropped. */
  invalid: number;
}

/** Delay before reconnect attempt `attempt` (0-based). */
export function reconnectDelay(attempt: number, initialMs: number, maxMs: number): number {
  return Math.min(maxMs, initialMs * 2 ** Math.min(attempt, 30));
}

/** "path: message" of the first zod issues, never the offending values. */
function issueSummary(issues: readonly { path: PropertyKey[]; message: string }[]): string {
  return issues
    .slice(0, 3)
    .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}

export class DaemonClient {
  readonly #url: string;
  readonly #token: string;
  readonly #log: Logger;
  readonly #handlers: DaemonClientHandlers;
  readonly #initialMs: number;
  readonly #maxMs: number;
  readonly #pingIntervalMs: number;
  readonly #pongTimeoutMs: number;
  readonly #ackIntervalMs: number;

  #state: DaemonClientState = "idle";
  #ws: WebSocket | null = null;
  #attempt = 0;
  /** The connection whose last frame was not stored; its close does not reset the backoff. */
  #failedConn: WebSocket | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #ackTimer: ReturnType<typeof setInterval> | null = null;
  #lastPongMs = 0;
  #pendingAck: number | null = null;
  #sentAck: number | null = null;
  #lastError: string | null = null;
  readonly #stats: DaemonClientStats = { connects: 0, frames: 0, invalid: 0 };

  constructor(options: DaemonClientOptions) {
    this.#url = options.url;
    this.#token = options.token;
    this.#log = options.log;
    this.#handlers = options.handlers;
    this.#initialMs = options.backoff?.initialMs ?? CLIENT_BACKOFF.initialMs;
    this.#maxMs = options.backoff?.maxMs ?? CLIENT_BACKOFF.maxMs;
    this.#pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
    this.#pongTimeoutMs = options.pongTimeoutMs ?? PONG_TIMEOUT_MS;
    this.#ackIntervalMs = options.ackIntervalMs ?? ACK_INTERVAL_MS;
  }

  get state(): DaemonClientState {
    return this.#state;
  }

  /** Connected and the hello was accepted. */
  get ready(): boolean {
    return this.#state === "ready";
  }

  get stats(): Readonly<DaemonClientStats> {
    return this.#stats;
  }

  /** The last acked seq of this connection (null: none yet). */
  get ackedSeq(): number | null {
    return this.#sentAck;
  }

  /** Connect, and keep reconnecting until stop(). */
  start(): void {
    if (this.#state !== "idle") return;
    this.#connect();
  }

  /** Reconnect now with a fresh backoff (the daemon was just (re)spawned), unless stopped. */
  reconnectNow(): void {
    if (this.#state === "stopped") return;
    this.#attempt = 0;
    if (this.#state === "mismatch") this.#state = "idle";
    if (this.#ws) return; // connecting or connected: nothing to do
    this.#clearReconnect();
    this.#connect();
  }

  /** Send a message to a ready daemon; false when not connected. */
  send(message: NodeMessage): boolean {
    const ws = this.#ws;
    if (this.#state !== "ready" || !ws || ws.readyState !== WebSocket.OPEN) return false;
    const parsed = nodeMessageSchema.safeParse(message);
    if (!parsed.success) {
      this.#log.error(
        { type: message.type, issues: issueSummary(parsed.error.issues) },
        "refusing to send an invalid message to dd-daemon",
      );
      return false;
    }
    ws.send(JSON.stringify(message));
    return true;
  }

  /** Every spooled message up to `upToSeq` is stored: ack it within ACK_INTERVAL_MS. */
  ack(upToSeq: number): void {
    if (this.#pendingAck === null || upToSeq > this.#pendingAck) this.#pendingAck = upToSeq;
  }

  /** Close for good: the pending ack goes out first. Resolves once the socket is closed. */
  async stop(): Promise<void> {
    if (this.#state === "stopped") return;
    this.#flushAck();
    this.#state = "stopped";
    this.#clearReconnect();
    this.#stopTimers();
    const ws = this.#ws;
    if (!ws) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        ws.terminate();
        resolve();
      }, 1000);
      ws.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else ws.close(1000, "server stopping");
    });
  }

  #connect(): void {
    this.#state = "connecting";
    this.#stats.connects++;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.#url, {
        headers: { authorization: `Bearer ${this.#token}` },
        perMessageDeflate: false,
        handshakeTimeout: 5000,
        maxPayload: MAX_FRAME_BYTES,
      });
    } catch (err) {
      this.#log.error({ err }, "could not create the dd-daemon WebSocket");
      this.#state = "idle";
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    let wasReady = false;

    ws.on("open", () => {
      if (this.#ws !== ws) return;
      this.#state = "open";
      this.#lastError = null;
      this.#lastPongMs = Date.now();
      this.#pendingAck = null;
      this.#sentAck = null;
      this.#startTimers(ws);
      this.#log.debug("connected to dd-daemon; waiting for hello");
    });
    ws.on("pong", () => {
      this.#lastPongMs = Date.now();
    });
    ws.on("message", (data, isBinary) => {
      if (this.#ws !== ws) return;
      if (isBinary) {
        this.#stats.invalid++;
        this.#log.warn("dd-daemon sent a binary frame; ignored");
        return;
      }
      const buffer = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
      this.#onText(ws, buffer.toString("utf8"));
      if (this.#state === "ready") wasReady = true;
    });
    ws.on("error", (err) => {
      // Refused connections are normal while the daemon starts: log each new reason once.
      const message = err.message;
      if (message !== this.#lastError) {
        this.#lastError = message;
        const level = /ECONNREFUSED/.test(message) ? "debug" : "warn";
        this.#log[level]({ err: message }, "dd-daemon connection error");
      }
    });
    ws.on("close", (code) => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#stopTimers();
      const stopped = this.#state === "stopped";
      const mismatch = this.#state === "mismatch";
      if (!stopped && !mismatch) this.#state = "idle";
      if (wasReady) this.#log.info({ code }, "dd-daemon connection closed");
      try {
        this.#handlers.onDisconnect({ wasReady, code });
      } catch (err) {
        this.#log.error({ err }, "dd-daemon disconnect handler failed");
      }
      // A connection that got ready and never failed an ingest was healthy: start over.
      if (wasReady && this.#failedConn !== ws) this.#attempt = 0;
      if (!stopped && !mismatch) this.#scheduleReconnect();
    });
  }

  #onText(ws: WebSocket, text: string): void {
    this.#stats.frames++;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.#stats.invalid++;
      this.#log.warn("dd-daemon sent a frame that is not JSON; ignored");
      return;
    }
    if (!Array.isArray(json) || json.length === 0) {
      this.#stats.invalid++;
      this.#log.warn("dd-daemon sent a frame that is not a non-empty array; ignored");
      return;
    }
    const envelopes: DaemonEnvelope[] = [];
    for (const item of json) {
      const parsed = daemonEnvelopeSchema.safeParse(item);
      if (parsed.success) {
        envelopes.push(parsed.data);
      } else {
        this.#stats.invalid++;
        this.#log.warn(
          { issues: issueSummary(parsed.error.issues) },
          "dd-daemon sent an invalid message; dropped",
        );
      }
    }
    let rest = envelopes;
    if (this.#state !== "ready") {
      const [first, ...others] = envelopes;
      if (!first) return;
      if (first.body.type !== "hello") {
        this.#log.warn(
          { type: first.body.type },
          "dd-daemon did not send hello first; reconnecting",
        );
        ws.close(CLOSE_PROTOCOL_ERROR, "hello expected");
        return;
      }
      const { type: _type, ...hello } = first.body;
      if (hello.protocolVersion !== PROTOCOL_VERSION) {
        this.#state = "mismatch";
        this.#log.error(
          { daemon: hello.protocolVersion, server: PROTOCOL_VERSION },
          "dd-daemon speaks another protocol version; not ingesting",
        );
        try {
          this.#handlers.onMismatch(hello);
        } finally {
          ws.close(CLOSE_PROTOCOL_MISMATCH, "protocol version mismatch");
        }
        return;
      }
      this.#state = "ready";
      this.#handlers.onReady(hello, first);
      rest = others;
    }
    if (this.#state !== "ready" || this.#ws !== ws) return;
    const later = rest.filter((e) => e.body.type !== "hello");
    if (later.length < rest.length) this.#log.warn("dd-daemon sent a second hello; ignored");
    if (later.length === 0) return;
    let result: FrameResult;
    try {
      result = this.#handlers.onEnvelopes(later);
    } catch (err) {
      this.#log.error({ err }, "dd-daemon frame handler failed");
      result = { ok: false, upToSeq: null };
    }
    if (!result.ok) {
      // The backoff keeps growing: a persistent failure (disk full) must not become a tight
      // reconnect-and-replay loop.
      this.#failedConn = ws;
      ws.close(CLOSE_INGEST_FAILED, "frame not stored");
      return;
    }
    this.#attempt = 0;
    if (result.upToSeq !== null) this.ack(result.upToSeq);
  }

  #flushAck(): void {
    if (this.#pendingAck === null || this.#pendingAck === this.#sentAck) return;
    const upToSeq = this.#pendingAck;
    if (this.send({ type: "ack", upToSeq })) this.#sentAck = upToSeq;
  }

  #startTimers(ws: WebSocket): void {
    this.#stopTimers();
    this.#ackTimer = setInterval(() => this.#flushAck(), this.#ackIntervalMs);
    this.#ackTimer.unref?.();
    this.#pingTimer = setInterval(() => {
      if (this.#ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.#lastPongMs > this.#pongTimeoutMs) {
        this.#log.warn("dd-daemon stopped answering pings; reconnecting");
        ws.terminate();
        return;
      }
      ws.ping();
    }, this.#pingIntervalMs);
    this.#pingTimer.unref?.();
  }

  #stopTimers(): void {
    if (this.#ackTimer) clearInterval(this.#ackTimer);
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    this.#ackTimer = null;
    this.#pingTimer = null;
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer || this.#state === "stopped" || this.#state === "mismatch") return;
    const delay = reconnectDelay(this.#attempt, this.#initialMs, this.#maxMs);
    this.#attempt++;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#state === "idle" && !this.#ws) this.#connect();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  #clearReconnect(): void {
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
  }
}

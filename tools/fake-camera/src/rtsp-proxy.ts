// The RTSP face of the fake cameras: a TCP proxy in front of go2rtc's loopback RTSP listener.
// go2rtc alone cannot act like a misbehaving camera (it never challenges loopback clients and
// has no way to cut one consumer), so the proxy adds what the tests need:
// - Digest/Basic auth like the camera (go2rtc skips auth for 127.0.0.1 clients),
// - an optional per-camera session limit (the Tapo C530WS allows about 2),
// - faults: drop (cut sessions, refuse connections), refuse (503 for new sessions while the
//   existing ones keep playing) and freeze (sessions stay open but no media flows), for a whole
//   camera or one of its streams.

import { createHash, randomBytes } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";

export type Admission = "allow" | "drop" | "refuse";

export interface RtspProxyOptions {
  host?: string;
  port: number;
  upstreamPort: number;
  /** Camera id for a stream name (first path segment), undefined when it is not ours. */
  cameraOf: (stream: string) => string | undefined;
  /** What to do with a new session for this camera and stream (faults). */
  admission: (camera: string, stream: string) => Admission;
  /** True while the stream's media is frozen: RTP is discarded, RTSP replies still flow. */
  isFrozen: (camera: string, stream: string) => boolean;
  /** null disables auth. */
  credentials?: { username: string; password: string } | null;
  /** Concurrent sessions per camera; 0 = unlimited. */
  maxSessionsPerCamera?: number;
  log?: (line: string) => void;
}

const HEADER_END = Buffer.from("\r\n\r\n");
const MAX_HEADER = 64 * 1024;
const REALM = "FakeCam";

function md5(s: string): string {
  return createHash("md5").update(s).digest("hex");
}

export interface RtspRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** Bytes of header plus body. */
  length: number;
}

/** Parses one complete RTSP request at the start of `buf`, or returns undefined if incomplete. */
export function parseRequest(buf: Buffer): RtspRequest | undefined {
  const end = buf.indexOf(HEADER_END);
  if (end < 0) return undefined;
  const lines = buf.subarray(0, end).toString("latin1").split("\r\n");
  const [method = "", url = ""] = (lines[0] ?? "").split(" ");
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const bodyLength = Number.parseInt(headers["content-length"] ?? "0", 10) || 0;
  const length = end + HEADER_END.length + bodyLength;
  if (buf.length < length) return undefined;
  return { method, url, headers, length };
}

/** First path segment of an RTSP URL (the go2rtc stream name), or undefined. */
export function streamOfUrl(url: string): string | undefined {
  try {
    const seg = new URL(url).pathname.split("/")[1];
    return seg ? decodeURIComponent(seg) : undefined;
  } catch {
    return undefined;
  }
}

/** Parses `Digest a="b", c=d` into a map. */
export function parseAuthParams(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of value.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) {
    const key = m[1];
    if (key) out[key] = m[2] ?? m[3] ?? "";
  }
  return out;
}

/** Checks an Authorization header against the credentials (Digest without qop, or Basic). */
export function checkAuthorization(
  header: string | undefined,
  method: string,
  nonce: string,
  creds: { username: string; password: string },
): boolean {
  if (!header) return false;
  if (header.startsWith("Basic ")) {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    return decoded === `${creds.username}:${creds.password}`;
  }
  if (!header.startsWith("Digest ")) return false;
  const p = parseAuthParams(header.slice(7));
  if (p["username"] !== creds.username || p["nonce"] !== nonce || !p["uri"]) return false;
  const ha1 = md5(`${creds.username}:${p["realm"] ?? REALM}:${creds.password}`);
  const ha2 = md5(`${method}:${p["uri"]}`);
  const expected =
    p["qop"] && p["nc"] && p["cnonce"]
      ? md5(`${ha1}:${nonce}:${p["nc"]}:${p["cnonce"]}:${p["qop"]}:${ha2}`)
      : md5(`${ha1}:${nonce}:${ha2}`);
  return p["response"] === expected;
}

export type ServerUnit = { kind: "media" | "message"; data: Buffer };

/**
 * Splits the server-to-client byte stream into RTSP messages and interleaved `$` frames, so
 * media can be discarded without breaking the framing. Falls back to pass-through when the
 * stream does not look like RTSP.
 */
export class ServerStreamSplitter {
  private pending: Buffer = Buffer.alloc(0);
  private raw = false;

  push(chunk: Buffer): ServerUnit[] {
    if (this.raw) return [{ kind: "message", data: chunk }];
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const out: ServerUnit[] = [];
    let off = 0;
    const buf = this.pending;
    while (off < buf.length) {
      if (buf[off] === 0x24) {
        if (buf.length - off < 4) break;
        const len = 4 + buf.readUInt16BE(off + 2);
        if (buf.length - off < len) break;
        out.push({ kind: "media", data: buf.subarray(off, off + len) });
        off += len;
        continue;
      }
      const end = buf.indexOf(HEADER_END, off);
      if (end < 0) {
        if (buf.length - off > MAX_HEADER) {
          this.raw = true;
          out.push({ kind: "message", data: buf.subarray(off) });
          off = buf.length;
        }
        break;
      }
      const head = buf.subarray(off, end).toString("latin1");
      const cl = /\r\ncontent-length:\s*(\d+)/i.exec(head);
      const len = end + HEADER_END.length - off + (cl ? Number(cl[1]) : 0);
      if (buf.length - off < len) break;
      out.push({ kind: "message", data: buf.subarray(off, off + len) });
      off += len;
    }
    this.pending = off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0);
    return out;
  }
}

interface Session {
  client: Socket;
  upstream?: Socket;
  camera?: string;
  /** The stream (go2rtc stream name) the session named, set with `camera`. */
  stream?: string;
}

export class RtspProxy {
  private server: Server | undefined;
  private readonly sessions = new Set<Session>();
  private readonly opts: RtspProxyOptions;

  constructor(opts: RtspProxyOptions) {
    this.opts = opts;
  }

  /** Open sessions per camera (connections that named one of its streams). */
  sessionCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const s of this.sessions) if (s.camera) out[s.camera] = (out[s.camera] ?? 0) + 1;
    return out;
  }

  /**
   * Cuts every open session of the camera, as if it dropped off the network, or only the
   * sessions of one of its streams (`stream`: the go2rtc stream name).
   */
  dropCamera(camera: string, stream?: string): number {
    let n = 0;
    for (const s of this.sessions) {
      if (s.camera !== camera) continue;
      if (stream !== undefined && s.stream !== stream) continue;
      s.client.destroy();
      s.upstream?.destroy();
      n++;
    }
    return n;
  }

  async start(): Promise<number> {
    const server = createServer((client) => this.handle(client));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.opts.port, this.opts.host ?? "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    return typeof addr === "object" && addr ? addr.port : this.opts.port;
  }

  async stop(): Promise<void> {
    for (const s of this.sessions) {
      s.client.destroy();
      s.upstream?.destroy();
    }
    this.sessions.clear();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private handle(client: Socket): void {
    const session: Session = { client };
    this.sessions.add(session);
    const nonce = randomBytes(16).toString("hex");
    let authed = !this.opts.credentials;
    let buffered: Buffer = Buffer.alloc(0);
    let piping = false;
    const log = this.opts.log ?? (() => {});

    const close = () => {
      this.sessions.delete(session);
      client.destroy();
      session.upstream?.destroy();
    };
    client.on("error", close);
    client.on("close", close);

    const reply = (status: string, cseq: string | undefined, extra: string[] = []) => {
      const lines = [`RTSP/1.0 ${status}`, `CSeq: ${cseq ?? "0"}`, ...extra, "", ""];
      client.write(lines.join("\r\n"));
    };

    const upstream = (): Socket => {
      if (session.upstream) return session.upstream;
      const up = createConnection({ host: "127.0.0.1", port: this.opts.upstreamPort });
      session.upstream = up;
      const splitter = new ServerStreamSplitter();
      up.on("data", (chunk: Buffer) => {
        const camera = session.camera;
        const frozen = camera !== undefined && this.opts.isFrozen(camera, session.stream ?? "");
        const keep = splitter
          .push(chunk)
          .filter((u) => !(frozen && u.kind === "media"))
          .map((u) => u.data);
        if (keep.length > 0) client.write(Buffer.concat(keep));
      });
      up.on("error", close);
      up.on("close", close);
      return up;
    };

    /** Admits the session for a camera's stream; false when it was refused or dropped. */
    const admit = (camera: string, stream: string, cseq: string | undefined): boolean => {
      const decision = this.opts.admission(camera, stream);
      if (decision === "drop") {
        log(`rtsp: ${camera} is dropped, closing a new connection`);
        close();
        return false;
      }
      if (decision === "refuse") {
        log(`rtsp: ${camera} refuses new sessions (fault)`);
        reply("503 Service Unavailable", cseq);
        client.end();
        this.sessions.delete(session);
        return false;
      }
      const limit = this.opts.maxSessionsPerCamera ?? 0;
      const open = this.sessionCounts()[camera] ?? 0;
      if (limit > 0 && open >= limit) {
        log(`rtsp: ${camera} is at its session limit (${limit})`);
        reply("453 Not Enough Bandwidth", cseq);
        client.end();
        this.sessions.delete(session);
        return false;
      }
      session.camera = camera;
      session.stream = stream;
      return true;
    };

    client.on("data", (chunk: Buffer) => {
      if (piping) {
        upstream().write(chunk);
        return;
      }
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      for (;;) {
        const req = parseRequest(buffered);
        if (!req) {
          if (buffered.length > MAX_HEADER) close();
          return;
        }
        const raw = buffered.subarray(0, req.length);
        buffered = buffered.subarray(req.length);
        const cseq = req.headers["cseq"];
        if (session.camera === undefined) {
          const stream = streamOfUrl(req.url);
          const camera = stream === undefined ? undefined : this.opts.cameraOf(stream);
          if (camera !== undefined && stream !== undefined && !admit(camera, stream, cseq)) return;
        }
        const creds = this.opts.credentials;
        if (!authed && creds && req.method !== "OPTIONS") {
          if (!checkAuthorization(req.headers["authorization"], req.method, nonce, creds)) {
            reply("401 Unauthorized", cseq, [
              `WWW-Authenticate: Digest realm="${REALM}", nonce="${nonce}"`,
              `WWW-Authenticate: Basic realm="${REALM}"`,
            ]);
            continue;
          }
          authed = true;
        }
        upstream().write(raw);
        if (authed && session.camera !== undefined) {
          // Authenticated and classified: from here on the client side is a plain pipe.
          piping = true;
          if (buffered.length > 0) upstream().write(buffered);
          buffered = Buffer.alloc(0);
          return;
        }
      }
    });
  }
}

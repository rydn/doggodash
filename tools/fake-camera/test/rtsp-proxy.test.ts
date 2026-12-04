import { createHash } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Admission,
  checkAuthorization,
  parseRequest,
  RtspProxy,
  ServerStreamSplitter,
  streamOfUrl,
} from "../src/rtsp-proxy.js";

const md5 = (s: string) => createHash("md5").update(s).digest("hex");
const creds = { username: "dev", password: "dev" };
const frame = (ch: number, payload: string) => {
  const p = Buffer.from(payload);
  const h = Buffer.from([0x24, ch, 0, 0]);
  h.writeUInt16BE(p.length, 2);
  return Buffer.concat([h, p]);
};

describe("RTSP parsing", () => {
  it("parses a complete request and waits for an incomplete one", () => {
    const text = "DESCRIBE rtsp://127.0.0.1:18554/fake-1-main RTSP/1.0\r\nCSeq: 2\r\n\r\n";
    expect(parseRequest(Buffer.from(text.slice(0, 20)))).toBeUndefined();
    const req = parseRequest(Buffer.from(`${text}OPTIONS`));
    expect(req).toMatchObject({ method: "DESCRIBE", headers: { cseq: "2" }, length: text.length });
    expect(streamOfUrl("rtsp://h:1/fake-2-sub/trackID=0?x=1")).toBe("fake-2-sub");
    expect(streamOfUrl("*")).toBeUndefined();
  });

  it("checks Digest and Basic authorization", () => {
    const nonce = "abc";
    const uri = "rtsp://127.0.0.1:18554/fake-1-main";
    const ha1 = md5("dev:FakeCam:dev");
    const response = md5(`${ha1}:${nonce}:${md5(`DESCRIBE:${uri}`)}`);
    const digest = `Digest username="dev", realm="FakeCam", nonce="abc", uri="${uri}", response="${response}"`;
    expect(checkAuthorization(digest, "DESCRIBE", nonce, creds)).toBe(true);
    expect(checkAuthorization(digest, "SETUP", nonce, creds)).toBe(false);
    expect(checkAuthorization(digest, "DESCRIBE", "other", creds)).toBe(false);
    const basic = `Basic ${Buffer.from("dev:dev").toString("base64")}`;
    expect(checkAuthorization(basic, "DESCRIBE", nonce, creds)).toBe(true);
    expect(checkAuthorization(undefined, "DESCRIBE", nonce, creds)).toBe(false);
  });

  it("splits interleaved frames and replies across chunk boundaries", () => {
    const s = new ServerStreamSplitter();
    const reply = "RTSP/1.0 200 OK\r\nCSeq: 5\r\nContent-Length: 3\r\n\r\nabc";
    const all = Buffer.concat([frame(0, "hello"), Buffer.from(reply), frame(1, "rtcp")]);
    const units = [...all].flatMap((b) => s.push(Buffer.from([b])));
    expect(units.map((u) => [u.kind, u.data.length])).toEqual([
      ["media", 9],
      ["message", reply.length],
      ["media", 8],
    ]);
  });
});

/** A stand-in for go2rtc: answers every request with 200 and streams `$` frames after PLAY. */
class FakeUpstream {
  server: Server;
  port = 0;
  timers: ReturnType<typeof setInterval>[] = [];
  constructor() {
    this.server = createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on("error", () => {});
      sock.on("data", (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
        for (let req = parseRequest(buf); req; req = parseRequest(buf)) {
          buf = buf.subarray(req.length);
          sock.write(`RTSP/1.0 200 OK\r\nCSeq: ${req.headers["cseq"]}\r\n\r\n`);
          if (req.method === "PLAY") {
            const t = setInterval(() => sock.writable && sock.write(frame(0, "media")), 20);
            this.timers.push(t);
            sock.on("close", () => clearInterval(t));
          }
        }
      });
    });
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    const a = this.server.address();
    this.port = typeof a === "object" && a ? a.port : 0;
  }
  async stop() {
    for (const t of this.timers) clearInterval(t);
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

/** Minimal RTSP client over a raw socket. */
class Client {
  sock: Socket;
  data = Buffer.alloc(0);
  closed = false;
  cseq = 0;
  constructor(port: number) {
    this.sock = createConnection({ host: "127.0.0.1", port });
    this.sock.on("data", (c: Buffer) => {
      this.data = Buffer.concat([this.data, c]);
    });
    this.sock.on("close", () => {
      this.closed = true;
    });
    this.sock.on("error", () => {});
  }
  send(method: string, path: string, auth = true) {
    const headers = [`${method} rtsp://127.0.0.1/${path} RTSP/1.0`, `CSeq: ${++this.cseq}`];
    if (auth) headers.push(`Authorization: Basic ${Buffer.from("dev:dev").toString("base64")}`);
    this.sock.write(`${headers.join("\r\n")}\r\n\r\n`);
  }
  text() {
    return this.data.toString("latin1");
  }
  mediaFrames() {
    return this.data.toString("latin1").split("$").length - 1;
  }
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("RtspProxy", () => {
  let upstream: FakeUpstream;
  let proxy: RtspProxy;
  let port: number;
  const state: {
    admission: Admission;
    frozen: boolean;
    /** Per-stream admission (stream faults); falls back to `admission`. */
    byStream: Record<string, Admission>;
    frozenStreams: Set<string>;
  } = { admission: "allow", frozen: false, byStream: {}, frozenStreams: new Set() };
  const clients: Client[] = [];
  const client = () => {
    const c = new Client(port);
    clients.push(c);
    return c;
  };

  beforeEach(async () => {
    state.admission = "allow";
    state.frozen = false;
    state.byStream = {};
    state.frozenStreams = new Set();
    upstream = new FakeUpstream();
    await upstream.start();
    proxy = new RtspProxy({
      port: 0,
      upstreamPort: upstream.port,
      cameraOf: (s) => (s.startsWith("fake-1-") ? "fake-1" : undefined),
      admission: (_camera, stream) => state.byStream[stream] ?? state.admission,
      isFrozen: (_camera, stream) => state.frozen || state.frozenStreams.has(stream),
      credentials: creds,
      maxSessionsPerCamera: 2,
    });
    port = await proxy.start();
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.sock.destroy();
    await proxy.stop();
    await upstream.stop();
  });

  it("demands auth for DESCRIBE but not OPTIONS, then pipes media", async () => {
    const c = client();
    c.send("OPTIONS", "fake-1-main", false);
    await until(() => c.text().includes("CSeq: 1"));
    c.send("DESCRIBE", "fake-1-main", false);
    await until(() => c.text().includes("401 Unauthorized"));
    expect(c.text()).toContain('WWW-Authenticate: Digest realm="FakeCam"');
    c.send("DESCRIBE", "fake-1-main");
    await until(() => /CSeq: 3/.test(c.text()));
    c.send("PLAY", "fake-1-main");
    await until(() => c.mediaFrames() >= 3);
    expect(proxy.sessionCounts()).toEqual({ "fake-1": 1 });
  });

  it("freezes media but keeps answering requests", async () => {
    const c = client();
    c.send("DESCRIBE", "fake-1-main");
    c.send("PLAY", "fake-1-main");
    await until(() => c.mediaFrames() >= 2);
    state.frozen = true;
    await sleep(50);
    const frozenAt = c.mediaFrames();
    c.send("GET_PARAMETER", "fake-1-main");
    await until(() => c.text().includes("CSeq: 3"));
    await sleep(150);
    expect(c.mediaFrames()).toBe(frozenAt);
    state.frozen = false;
    await until(() => c.mediaFrames() > frozenAt + 2);
    expect(c.closed).toBe(false);
  });

  it("refuses new sessions with 503 and enforces the session limit", async () => {
    const a = client();
    a.send("DESCRIBE", "fake-1-main");
    const b = client();
    b.send("DESCRIBE", "fake-1-sub");
    await until(() => proxy.sessionCounts()["fake-1"] === 2);
    const third = client();
    third.send("DESCRIBE", "fake-1-main");
    await until(() => third.text().includes("453 Not Enough Bandwidth") && third.closed);
    state.admission = "refuse";
    a.sock.destroy();
    await until(() => proxy.sessionCounts()["fake-1"] === 1);
    const refused = client();
    refused.send("DESCRIBE", "fake-1-main");
    await until(() => refused.text().includes("503 Service Unavailable") && refused.closed);
    // Streams that are not a fake camera's are passed through untouched.
    const other = client();
    other.send("DESCRIBE", "unknown");
    await until(() => other.text().includes("200 OK"));
  });

  it("faults one stream: cuts and refuses only its sessions, freezes only its media", async () => {
    const main = client();
    main.send("DESCRIBE", "fake-1-main");
    main.send("PLAY", "fake-1-main");
    const sub = client();
    sub.send("DESCRIBE", "fake-1-sub");
    sub.send("PLAY", "fake-1-sub");
    await until(() => main.mediaFrames() >= 2 && sub.mediaFrames() >= 2);
    state.frozenStreams.add("fake-1-sub");
    await sleep(50);
    const subFrozenAt = sub.mediaFrames();
    const mainAt = main.mediaFrames();
    await sleep(150);
    expect(sub.mediaFrames()).toBe(subFrozenAt);
    expect(main.mediaFrames()).toBeGreaterThan(mainAt + 2);
    state.frozenStreams.clear();

    expect(proxy.dropCamera("fake-1", "fake-1-main")).toBe(1);
    await until(() => main.closed);
    expect(sub.closed).toBe(false);
    expect(proxy.sessionCounts()).toEqual({ "fake-1": 1 });
    state.byStream["fake-1-main"] = "drop";
    const again = client();
    again.send("DESCRIBE", "fake-1-main");
    await until(() => again.closed);
    expect(again.text()).toBe("");
    state.byStream["fake-1-main"] = "refuse";
    const refused = client();
    refused.send("DESCRIBE", "fake-1-main");
    await until(() => refused.text().includes("503 Service Unavailable") && refused.closed);
    // The sub stream is still admitted.
    const sub2 = client();
    sub2.send("DESCRIBE", "fake-1-sub");
    await until(() => proxy.sessionCounts()["fake-1"] === 2);
    expect(sub2.text()).toContain("200 OK");
  });

  it("drops: cuts open sessions and closes new ones without a reply", async () => {
    const a = client();
    a.send("DESCRIBE", "fake-1-main");
    await until(() => proxy.sessionCounts()["fake-1"] === 1);
    expect(proxy.dropCamera("fake-1")).toBe(1);
    await until(() => a.closed);
    state.admission = "drop";
    const b = client();
    b.send("DESCRIBE", "fake-1-main");
    await until(() => b.closed);
    expect(b.text()).toBe("");
  });
});

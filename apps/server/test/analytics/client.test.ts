import { randomUUID } from "node:crypto";
import { type DaemonEnvelope, type Hello, PROTOCOL_VERSION } from "@doggodash/shared/daemon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLOSE_PROTOCOL_MISMATCH,
  DaemonClient,
  type DaemonClientHandlers,
  type FrameResult,
  reconnectDelay,
} from "../../src/analytics/client.js";
import { silentLogger } from "../helpers.js";
import {
  cameraState,
  FakeDaemon,
  health,
  sample,
  sleep,
  trackStart,
  trackUpdate,
  waitFor,
} from "./fake-daemon.js";

const TOKEN = "test-token-0123456789abcdef";

interface Recorder extends DaemonClientHandlers {
  hellos: Hello[];
  frames: DaemonEnvelope[][];
  disconnects: { wasReady: boolean; code: number }[];
  mismatches: Hello[];
  /** What onEnvelopes answers (default: ok, ack the highest seq). */
  result: ((envelopes: DaemonEnvelope[]) => FrameResult) | null;
}

function recorder(): Recorder {
  const r: Recorder = {
    hellos: [],
    frames: [],
    disconnects: [],
    mismatches: [],
    result: null,
    onReady: (hello) => r.hellos.push(hello),
    onEnvelopes(envelopes) {
      r.frames.push(envelopes);
      if (r.result) return r.result(envelopes);
      const seqs = envelopes.flatMap((e) => (e.seq === null ? [] : [e.seq]));
      return { ok: true, upToSeq: seqs.length > 0 ? Math.max(...seqs) : null };
    },
    onDisconnect: (info) => r.disconnects.push(info),
    onMismatch: (hello) => r.mismatches.push(hello),
  };
  return r;
}

describe("reconnectDelay", () => {
  it("doubles from 0.5 s up to 10 s", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((n) => reconnectDelay(n, 500, 10_000))).toEqual([
      500, 1000, 2000, 4000, 8000, 10_000, 10_000,
    ]);
  });
});

describe("DaemonClient", () => {
  let daemon: FakeDaemon;
  let client: DaemonClient | null;
  let handlers: Recorder;

  beforeEach(async () => {
    daemon = await FakeDaemon.start({
      token: TOKEN,
      cameras: [{ cameraId: "fake-1", state: "analysing" }],
    });
    handlers = recorder();
    client = null;
  });
  afterEach(async () => {
    await client?.stop();
    await daemon.close();
  });

  function connect(
    token = TOKEN,
    extra: Partial<ConstructorParameters<typeof DaemonClient>[0]> = {},
  ) {
    client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/v1/ws`,
      token,
      log: silentLogger(),
      handlers,
      backoff: { initialMs: 20, maxMs: 100 },
      ackIntervalMs: 20,
      ...extra,
    });
    client.start();
    return client;
  }

  it("connects with the bearer token and no Origin, and is ready after hello", async () => {
    const c = connect();
    await waitFor(() => c.ready, 3000, "ready");
    expect(handlers.hellos).toHaveLength(1);
    expect(handlers.hellos[0]).toMatchObject({
      bootId: daemon.bootId,
      protocolVersion: PROTOCOL_VERSION,
    });
    const headers = daemon.upgrades[0];
    expect(headers?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers?.origin).toBeUndefined();
    expect(headers?.host).toBe(`127.0.0.1:${daemon.port}`);
    expect(c.send({ type: "resume", cameraId: "fake-1" })).toBe(true);
    await waitFor(() => daemon.messages("resume").length === 1, 3000, "resume");
  });

  it("keeps retrying with backoff while the token is refused", async () => {
    const c = connect("wrong-token");
    await waitFor(() => c.stats.connects >= 3, 3000, "retries");
    expect(c.ready).toBe(false);
    expect(handlers.hellos).toEqual([]);
    expect(daemon.refused.every((r) => r.status === 401)).toBe(true);
    expect(c.send({ type: "resume", cameraId: "fake-1" })).toBe(false);
  });

  it("delivers envelopes after the hello and coalesces the acks", async () => {
    const c = connect(TOKEN, { ackIntervalMs: 150 });
    await waitFor(() => c.ready, 3000, "ready");
    const id = randomUUID();
    daemon.send(trackStart(id, "fake-1", Date.now()));
    daemon.send(trackUpdate(id, [sample(Date.now())]), health([]));
    for (let i = 0; i < 4; i++) daemon.send(cameraState("fake-1", "analysing"));
    await waitFor(() => daemon.ackedSeq === 6, 3000, "ack of seq 6");
    expect(handlers.frames.map((f) => f.map((e) => e.body.type))).toEqual([
      ["track.start"],
      ["track.update", "health"],
      ["camera.state"],
      ["camera.state"],
      ["camera.state"],
      ["camera.state"],
    ]);
    // Acks go out per interval, not per frame, and drain the spool.
    await sleep(200);
    expect(daemon.messages("ack").length).toBeLessThanOrEqual(2);
    expect(daemon.unacked).toEqual([]);
    expect(c.ackedSeq).toBe(6);
  });

  it("drops invalid messages and frames but keeps the valid ones", async () => {
    const c = connect();
    await waitFor(() => c.ready, 3000, "ready");
    daemon.sendRaw("not json");
    daemon.sendRaw("[]");
    daemon.sendRaw(JSON.stringify({ seq: 1 }));
    const valid = {
      seq: 9,
      id: randomUUID(),
      tsMs: Date.now(),
      body: cameraState("fake-1", "error"),
    };
    const badBox = {
      seq: 10,
      id: randomUUID(),
      tsMs: Date.now(),
      body: trackUpdate(randomUUID(), [sample(Date.now(), { box: [0.5, 0.5, 2, 0.1] })]),
    };
    const seqOnLive = { seq: 11, id: randomUUID(), tsMs: Date.now(), body: health([]) };
    daemon.sendRaw(JSON.stringify([badBox, valid, seqOnLive]));
    await waitFor(() => handlers.frames.length === 1, 3000, "the valid envelope");
    expect(handlers.frames[0]?.map((e) => e.seq)).toEqual([9]);
    expect(c.stats.invalid).toBe(5);
    expect(c.ready).toBe(true);
  });

  it("reconnects when the first message is not a hello", async () => {
    // A daemon that "forgets" the hello: the client closes and reconnects.
    daemon.sendHello = false;
    const c = connect();
    await waitFor(() => c.stats.connects >= 1 && daemon.upgrades.length >= 1, 3000, "upgrade");
    daemon.sendRaw(
      JSON.stringify([
        { seq: 1, id: randomUUID(), tsMs: Date.now(), body: cameraState("fake-1", "analysing") },
      ]),
    );
    await waitFor(() => c.stats.connects >= 2, 3000, "reconnect");
    expect(handlers.frames).toEqual([]);
  });

  it("stays away from a daemon with another protocol version until reconnectNow", async () => {
    daemon.protocolVersion = PROTOCOL_VERSION + 1;
    const c = connect();
    await waitFor(() => handlers.mismatches.length === 1, 3000, "mismatch");
    await waitFor(() => handlers.disconnects.length === 1, 3000, "close");
    expect(c.state).toBe("mismatch");
    expect(c.ready).toBe(false);
    await sleep(150); // several backoff periods
    expect(c.stats.connects).toBe(1);
    daemon.protocolVersion = PROTOCOL_VERSION;
    c.reconnectNow();
    await waitFor(() => c.ready, 3000, "ready after the fix");
  });

  it("reconnects after the daemon drops the connection and gets the unacked replay", async () => {
    const c = connect();
    await waitFor(() => c.ready, 3000, "ready");
    // Not acked: the handler fails, the client closes, the daemon replays on the next connection.
    let failures = 1;
    handlers.result = (envelopes) => {
      if (failures-- > 0) return { ok: false, upToSeq: null };
      const seqs = envelopes.flatMap((e) => (e.seq === null ? [] : [e.seq]));
      return { ok: true, upToSeq: Math.max(...seqs) };
    };
    const [sent] = daemon.send(cameraState("fake-1", "stream_error"));
    await waitFor(() => handlers.disconnects.length === 1, 3000, "close after the failure");
    expect(handlers.disconnects[0]).toEqual({ wasReady: true, code: 1011 });
    await waitFor(() => daemon.ackedSeq === sent?.seq, 3000, "replayed and acked");
    expect(handlers.hellos).toHaveLength(2);
    expect(handlers.frames.map((f) => f.map((e) => e.id))).toEqual([[sent?.id], [sent?.id]]);

    // The daemon side closes: the client comes back by itself.
    daemon.disconnect();
    await waitFor(() => handlers.hellos.length === 3, 3000, "third hello");
  });

  it("keeps growing the backoff while every frame fails to store", async () => {
    handlers.result = () => ({ ok: false, upToSeq: null });
    daemon.send(cameraState("fake-1", "stream_error"));
    const at: number[] = [];
    const orig = handlers.onReady;
    handlers.onReady = (hello, first) => {
      at.push(Date.now());
      orig(hello, first);
    };
    connect(TOKEN, { backoff: { initialMs: 50, maxMs: 400 } });
    await waitFor(() => at.length >= 5, 5000, "five connects");
    const gaps = at.slice(1).map((t, i) => t - (at[i] ?? 0));
    // 50 ms, 100, 200, 400: never the initial delay again after the first failure.
    expect(gaps[3]).toBeGreaterThanOrEqual(300);
    expect(gaps[2]).toBeGreaterThanOrEqual(150);
    expect(gaps[3] ?? 0).toBeGreaterThan(gaps[0] ?? 0);
  });

  it("reconnects when the daemon stops answering pings", async () => {
    await daemon.close();
    daemon = await FakeDaemon.start({ token: TOKEN, autoPong: false });
    const c = connect(TOKEN, { pingIntervalMs: 30, pongTimeoutMs: 100 });
    await waitFor(() => c.ready, 3000, "ready");
    await waitFor(() => handlers.disconnects.length >= 1, 3000, "ping timeout");
    await waitFor(() => handlers.hellos.length >= 2, 3000, "reconnected");
  });

  it("sends the pending ack before it stops", async () => {
    const c = connect(TOKEN, { ackIntervalMs: 60_000 });
    await waitFor(() => c.ready, 3000, "ready");
    const [sent] = daemon.send(cameraState("fake-1", "analysing"));
    await waitFor(() => handlers.frames.length === 1, 3000, "frame");
    expect(daemon.ackedSeq).toBe(0);
    await c.stop();
    await waitFor(() => daemon.ackedSeq === sent?.seq, 3000, "ack on stop");
    expect(c.state).toBe("stopped");
    c.reconnectNow();
    expect(c.state).toBe("stopped");
  });

  it("closes the mismatch connection with its own close code", async () => {
    daemon.protocolVersion = 99;
    connect();
    await waitFor(() => handlers.disconnects.length === 1, 3000, "close");
    expect(handlers.disconnects[0]?.code).toBe(CLOSE_PROTOCOL_MISMATCH);
  });
});

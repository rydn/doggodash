import { cameras as camerasTable } from "@doggodash/db";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { CLOSE_TALKBACK } from "../../src/live/index.js";
import {
  closed,
  connect,
  JPEG,
  type LiveHarness,
  nextMessage,
  startLiveHarness,
  until,
} from "./fixtures.js";

const COOKIE = "dd_session=good";

describe("live WebSocket proxy", () => {
  let h: LiveHarness;
  afterEach(async () => {
    await h.close();
  });

  const headers = () => ({ origin: h.origin, cookie: COOKIE });

  it("refuses a missing session, a bad Origin, unknown cameras and client-supplied src", async () => {
    h = await startLiveHarness();
    const url = `${h.base}/api/live/fake-1/main/ws`;
    expect((await connect(url, { origin: h.origin })).status).toBe(401);
    expect((await connect(url, { origin: "http://evil.example", cookie: COOKIE })).status).toBe(
      403,
    );
    expect((await connect(url, { cookie: COOKIE })).status).toBe(403);
    expect((await connect(`${h.base}/api/live/nope-9/main/ws`, headers())).status).toBe(404);
    expect((await connect(`${h.base}/api/live/fake-1/talk/ws`, headers())).status).toBe(400);
    expect((await connect(`${url}?src=rtsp://elsewhere/x`, headers())).status).toBe(400);
    expect((await connect(`${url}?dst=x`, headers())).status).toBe(400);

    h.services.db.db
      .update(camerasTable)
      .set({ enabled: false })
      .where(eq(camerasTable.id, "fake-2"))
      .run();
    expect((await connect(`${h.base}/api/live/fake-2/sub/ws`, headers())).status).toBe(404);
    expect(h.fake.wsUrls).toEqual([]);
  });

  it("pipes text and binary both ways to the known stream only", async () => {
    h = await startLiveHarness();
    const { ws } = await connect(`${h.base}/api/live/fake-1/sub/ws`, headers());
    if (!ws) throw new Error("not connected");
    // Sent before the upstream is open: queued, not lost.
    ws.send(JSON.stringify({ type: "mse", value: "" }));
    const text = await nextMessage(ws);
    expect(text.isBinary).toBe(false);
    expect(text.data.toString()).toBe('echo:{"type":"mse","value":""}');
    expect(h.fake.wsUrls).toEqual(["/api/ws?src=fake-1_sub"]);
    // The upgrade carried go2rtc's Basic auth (in a header, not the URL).
    expect(h.fake.auth).toMatch(/^Basic /);
    expect(h.fake.unauthorized).toBe(0);
    expect(h.services.live.activeSessions()).toBe(1);
    expect(h.services.live.activeSessions("fake-1")).toBe(1);
    expect(h.services.live.activeSessions("fake-2")).toBe(0);

    const payload = Buffer.from([0, 1, 2, 250, 255]);
    ws.send(payload);
    const bin = await nextMessage(ws);
    expect(bin.isBinary).toBe(true);
    expect(Buffer.compare(bin.data, payload)).toBe(0);

    // Closing the browser side closes go2rtc's side.
    const upstream = h.fake.sockets[0];
    if (!upstream) throw new Error("no upstream");
    const upstreamClosed = closed(upstream);
    ws.close();
    await upstreamClosed;
    await until(() => h.services.live.activeSessions() === 0);
  });

  it("closes the browser side when go2rtc closes", async () => {
    h = await startLiveHarness();
    const { ws } = await connect(`${h.base}/api/live/fake-2/main/ws`, headers());
    if (!ws) throw new Error("not connected");
    await until(() => h.fake.sockets.length === 1);
    const done = closed(ws);
    h.fake.sockets[0]?.close(1000, "bye");
    expect((await done).code).toBe(1000);
    await until(() => h.services.live.activeSessions() === 0);
  });

  it("closes sub viewers for talkback and ends sessions at the time limit", async () => {
    h = await startLiveHarness({ live: { maxSessionMs: 400 } });
    const main = (await connect(`${h.base}/api/live/fake-1/main/ws`, headers())).ws;
    const sub = (await connect(`${h.base}/api/live/fake-1/sub/ws`, headers())).ws;
    if (!main || !sub) throw new Error("not connected");
    const subClosed = closed(sub);
    h.services.live.closeSubViewers("fake-1");
    expect((await subClosed).code).toBe(CLOSE_TALKBACK);
    expect(main.readyState).toBe(main.OPEN);
    const limit = await closed(main);
    expect(limit).toEqual({ code: 1000, reason: "session time limit" });
    await until(() => h.services.live.activeSessions() === 0);
  });

  it("closes every viewer on stop", async () => {
    h = await startLiveHarness();
    const { ws } = await connect(`${h.base}/api/live/fake-1/main/ws`, headers());
    if (!ws) throw new Error("not connected");
    const done = closed(ws);
    await h.services.live.stop();
    expect((await done).code).toBe(1001);
    expect(h.services.live.activeSessions()).toBe(0);
  });
});

describe("live snapshot", () => {
  let h: LiveHarness;
  afterEach(async () => {
    await h.close();
  });

  it("serves the sub-stream frame, cached for 5 s", async () => {
    h = await startLiveHarness();
    const get = (id: string) =>
      h.app.inject({
        method: "GET",
        url: `/api/live/${id}/snapshot.jpg`,
        cookies: { dd_session: "good" },
      });
    const first = await get("fake-1");
    expect(first.statusCode).toBe(200);
    expect(first.headers["content-type"]).toBe("image/jpeg");
    expect(Buffer.compare(first.rawPayload, JPEG)).toBe(0);
    expect((await get("fake-1")).statusCode).toBe(200);
    expect(h.fake.frameHits).toBe(1);
    expect(h.fake.unauthorized).toBe(0);
    expect((await get("nope-9")).statusCode).toBe(404);
    expect(
      (await h.app.inject({ method: "GET", url: "/api/live/fake-1/snapshot.jpg" })).statusCode,
    ).toBe(401);
  });

  it("answers 502 when go2rtc has no frame", async () => {
    h = await startLiveHarness();
    h.fake.frameStatus = 500;
    const res = await h.app.inject({
      method: "GET",
      url: "/api/live/fake-2/snapshot.jpg",
      cookies: { dd_session: "good" },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("snapshot_failed");
  });
});

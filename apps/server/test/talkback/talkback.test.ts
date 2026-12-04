import { auditLog } from "@doggodash/db";
import type { RecorderState } from "@doggodash/shared";
import { asc } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOSE_TALKBACK, liveBusyReason } from "../../src/live/index.js";
import {
  closed,
  connect,
  JPEG,
  type LiveHarness,
  nextMessage,
  startLiveHarness,
  until,
} from "../live/fixtures.js";

const COOKIE = "dd_session=good";

describe("talkback", () => {
  let h: LiveHarness;
  afterEach(async () => {
    await h.close();
  });
  const headers = () => ({ origin: h.origin, cookie: COOKIE });
  const auditRows = () => h.services.db.db.select().from(auditLog).orderBy(asc(auditLog.id)).all();

  it("is only available where talkback is configured", async () => {
    h = await startLiveHarness();
    expect(h.services.talkback.available("fake-1")).toBe(true);
    expect(h.services.talkback.available("fake-2")).toBe(false);
    expect((await connect(`${h.base}/api/talk/fake-2/ws`, headers())).status).toBe(404);
    expect((await connect(`${h.base}/api/talk/nope-9/ws`, headers())).status).toBe(404);
    expect((await connect(`${h.base}/api/talk/fake-1/ws`, { origin: h.origin })).status).toBe(401);
    expect(
      (
        await connect(`${h.base}/api/talk/fake-1/ws`, {
          origin: "http://evil.example",
          cookie: COOKIE,
        })
      ).status,
    ).toBe(403);
    expect((await connect(`${h.base}/api/talk/fake-1/ws?src=x`, headers())).status).toBe(400);
    expect(h.fake.wsUrls).toEqual([]);
  });

  it("allows one session per camera, frees the sub viewers and audits start and stop", async () => {
    h = await startLiveHarness();
    const sub = (await connect(`${h.base}/api/live/fake-1/sub/ws`, headers())).ws;
    if (!sub) throw new Error("not connected");
    const subClosed = closed(sub);

    const { ws } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    if (!ws) throw new Error("not connected");
    expect((await subClosed).code).toBe(CLOSE_TALKBACK);
    expect(h.services.talkback.isActive("fake-1")).toBe(true);
    ws.send('{"type":"webrtc/offer","value":"v=0"}');
    expect((await nextMessage(ws)).data.toString()).toBe(
      'echo:{"type":"webrtc/offer","value":"v=0"}',
    );
    expect(h.fake.wsUrls).toContain("/api/ws?src=fake-1_talk");

    expect((await connect(`${h.base}/api/talk/fake-1/ws`, headers())).status).toBe(409);

    ws.close();
    await until(() => !h.services.talkback.isActive("fake-1"));
    await until(() => auditRows().length === 2);
    const [start, stop] = auditRows();
    expect(start).toMatchObject({
      action: "talkback.start",
      actor: "user",
      userId: 1,
      cameraId: "fake-1",
      ip: "127.0.0.1",
    });
    expect(stop).toMatchObject({ action: "talkback.stop", userId: 1, cameraId: "fake-1" });
    const detail = JSON.parse(stop?.detail ?? "{}") as { durationMs: number; reason: string };
    expect(detail.durationMs).toBeGreaterThanOrEqual(0);
    expect(detail.reason).toBe("client closed");

    // Free again.
    const again = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    expect(again.ws).toBeDefined();
    again.ws?.close();
  });

  it("refuses a racing second socket and caps the session length", async () => {
    h = await startLiveHarness({ talkback: { maxSessionMs: 300 } });
    const { ws } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    if (!ws) throw new Error("not connected");
    const fakeSocket = { close: (code: number) => codes.push(code) };
    const codes: number[] = [];
    expect(h.services.talkback.open(fakeSocket as never, "fake-1", { userId: 1, ip: null })).toBe(
      false,
    );
    expect(codes).toEqual([4409]);

    expect(await closed(ws)).toEqual({ code: 1000, reason: "session time limit" });
    await until(() => !h.services.talkback.isActive("fake-1"));
  });

  it("keeps the camera at two sessions: no new sub viewer or snapshot fetch while talking", async () => {
    h = await startLiveHarness();
    const snapshot = (id: string) =>
      h.app.inject({
        method: "GET",
        url: `/api/live/${id}/snapshot.jpg`,
        cookies: { dd_session: "good" },
      });

    const { ws } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    if (!ws) throw new Error("not connected");
    await until(() => h.services.talkback.isActive("fake-1"));

    // No cached frame yet: refused without asking go2rtc.
    const busy = await snapshot("fake-1");
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ error: { code: "camera_busy" } });
    expect(h.fake.frameHits).toBe(0);

    expect((await connect(`${h.base}/api/live/fake-1/sub/ws`, headers())).status).toBe(409);
    // Browsers cannot read a refused upgrade; the web app re-asks with a plain GET to learn why.
    const probe = await h.app.inject({
      method: "GET",
      url: "/api/live/fake-1/sub/ws",
      cookies: { dd_session: "good" },
    });
    expect(probe.statusCode).toBe(409);
    expect(probe.json()).toMatchObject({ error: { code: "camera_busy" } });
    // main (recorder on main) and other cameras are unaffected.
    const main = (await connect(`${h.base}/api/live/fake-1/main/ws`, headers())).ws;
    expect(main).toBeDefined();
    main?.close();
    const other = (await connect(`${h.base}/api/live/fake-2/sub/ws`, headers())).ws;
    expect(other).toBeDefined();
    other?.close();
    expect((await snapshot("fake-2")).statusCode).toBe(200);
    expect(h.fake.frameHits).toBe(1);
    expect(h.fake.wsUrls.filter((url) => url.includes("fake-1_sub"))).toEqual([]);

    ws.close();
    await until(() => !h.services.talkback.isActive("fake-1"));
    expect((await snapshot("fake-1")).statusCode).toBe(200);
    expect(h.fake.frameHits).toBe(2);
  });

  it("serves the cached snapshot while talking instead of fetching a new one", async () => {
    h = await startLiveHarness();
    const snapshot = () =>
      h.app.inject({
        method: "GET",
        url: "/api/live/fake-1/snapshot.jpg",
        cookies: { dd_session: "good" },
      });
    expect((await snapshot()).statusCode).toBe(200);
    expect(h.fake.frameHits).toBe(1);

    const { ws } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    if (!ws) throw new Error("not connected");
    await until(() => h.services.talkback.isActive("fake-1"));
    // Older than the 5 s cache, still served from memory.
    vi.spyOn(h.services.clock, "now").mockReturnValue(Date.now() + 60_000);
    const cached = await snapshot();
    expect(cached.statusCode).toBe(200);
    expect(Buffer.compare(cached.rawPayload, JPEG)).toBe(0);
    expect(h.fake.frameHits).toBe(1);
    ws.close();
  });

  it("refuses talk-back while the recorder is on the sub stream, and main viewers during talk", async () => {
    h = await startLiveHarness();
    const degraded: RecorderState = {
      state: "degraded",
      stream: "sub",
      runId: "r1",
      lastSegmentEndMs: null,
      restarts24h: 0,
      lastError: null,
    };
    const state = vi.spyOn(h.services.recorder, "state").mockReturnValue(degraded);
    const refused = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    expect(refused.status).toBe(409);
    expect(h.fake.wsUrls).toEqual([]);
    expect(h.services.talkback.isActive("fake-1")).toBe(false);

    // Recorder back on main: talk opens. If it then falls back to sub, main viewers are refused.
    state.mockReturnValue({ ...degraded, state: "recording", stream: "main" });
    const { ws } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    if (!ws) throw new Error("not connected");
    await until(() => h.services.talkback.isActive("fake-1"));
    expect((await connect(`${h.base}/api/live/fake-1/main/ws`, headers())).ws).toBeDefined();
    state.mockReturnValue(degraded);
    expect((await connect(`${h.base}/api/live/fake-1/main/ws`, headers())).status).toBe(409);
    ws.close();
  });

  it("liveBusyReason: only a talk session blocks, sub always, main when the recorder is on sub", async () => {
    h = await startLiveHarness();
    const recorder = (state: RecorderState["state"], stream: RecorderState["stream"]) => ({
      state: () => ({
        state,
        stream,
        runId: null,
        lastSegmentEndMs: null,
        restarts24h: 0,
        lastError: null,
      }),
    });
    const talking = (active: boolean) => ({ isActive: () => active });
    const svc = (active: boolean, rec: ReturnType<typeof recorder>) =>
      ({ talkback: talking(active), recorder: rec }) as never;
    expect(liveBusyReason(svc(false, recorder("degraded", "sub")), "fake-1", "sub")).toBeNull();
    expect(liveBusyReason(svc(true, recorder("recording", "main")), "fake-1", "sub")).toMatch(
      /talkback/,
    );
    expect(liveBusyReason(svc(true, recorder("recording", "main")), "fake-1", "main")).toBeNull();
    expect(liveBusyReason(svc(true, recorder("stopped", null)), "fake-1", "main")).toBeNull();
    expect(liveBusyReason(svc(true, recorder("degraded", "sub")), "fake-1", "main")).toMatch(
      /sub stream/,
    );
    expect(liveBusyReason(svc(true, recorder("backoff", "sub")), "fake-1", "main")).not.toBeNull();
  });
});

describe("talkback camera session budget (race)", () => {
  let h: LiveHarness;
  afterEach(async () => {
    h.fake.releaseFrames();
    await h.close();
  });
  const headers = () => ({ origin: h.origin, cookie: COOKIE });

  /** The recorder's main session, as go2rtc sees it. */
  async function recorderMain(): Promise<void> {
    const main = (await connect(`${h.base}/api/live/fake-1/main/ws`, headers())).ws;
    if (!main) throw new Error("not connected");
    await until(() => (h.fake.concurrent.get("fake-1") ?? 0) === 1);
  }

  it("aborts the in-flight snapshot and waits for the sub teardown before opening talk", async () => {
    h = await startLiveHarness();
    h.fake.teardownDelayMs = 200;
    h.fake.holdFrames = true;
    await recorderMain();
    const sub = (await connect(`${h.base}/api/live/fake-1/sub/ws`, headers())).ws;
    if (!sub) throw new Error("not connected");
    const snapshot = h.app.inject({
      method: "GET",
      url: "/api/live/fake-1/snapshot.jpg",
      cookies: { dd_session: "good" },
    });
    await until(() => h.fake.frameHits === 1);
    expect(h.fake.concurrent.get("fake-1")).toBe(2);

    const subGone = closed(sub);
    const talkOpened = Date.now();
    const { ws } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    if (!ws) throw new Error("not connected");
    expect((await subGone).code).toBe(CLOSE_TALKBACK);
    expect((await snapshot).statusCode).toBe(502);

    await until(() => h.fake.wsUrls.includes("/api/ws?src=fake-1_talk"));
    // The talk upstream waited out go2rtc's sub teardown (200 ms).
    expect(Date.now() - talkOpened).toBeGreaterThanOrEqual(150);
    ws.send("hi");
    expect((await nextMessage(ws)).data.toString()).toBe("echo:hi");
    expect(h.fake.peak.get("fake-1")).toBeLessThanOrEqual(2);
    expect(h.fake.concurrent.get("fake-1")).toBe(2); // main + talk
  });

  it("never exceeds 2 camera sessions across repeated snapshot and talk races", async () => {
    h = await startLiveHarness();
    h.fake.teardownDelayMs = 60;
    await recorderMain();
    for (let round = 0; round < 3; round++) {
      h.fake.holdFrames = true;
      const frames = h.fake.frameHits;
      const snapshot = h.app.inject({
        method: "GET",
        url: "/api/live/fake-1/snapshot.jpg",
        cookies: { dd_session: "good" },
      });
      await until(() => h.fake.frameHits === frames + 1);
      const { ws } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
      if (!ws) throw new Error("not connected");
      await snapshot;
      await until(() => h.fake.wsUrls.filter((u) => u.endsWith("_talk")).length === round + 1);
      ws.close();
      await until(() => !h.services.talkback.isActive("fake-1"));
      await until(() => (h.fake.concurrent.get("fake-1") ?? 0) === 1);
      h.fake.holdFrames = false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(h.fake.peak.get("fake-1")).toBeLessThanOrEqual(2);
  });

  it("does not stall talk when go2rtc keeps listing sub consumers (cap)", async () => {
    h = await startLiveHarness({ live: { releaseMaxMs: 300 } });
    h.fake.teardownDelayMs = 5000;
    const sub = (await connect(`${h.base}/api/live/fake-1/sub/ws`, headers())).ws;
    if (!sub) throw new Error("not connected");
    const { ws } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    if (!ws) throw new Error("not connected");
    await until(() => h.fake.wsUrls.includes("/api/ws?src=fake-1_talk"), 3000);
  });
});

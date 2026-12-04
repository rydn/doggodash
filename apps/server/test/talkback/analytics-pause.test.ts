// Talk-back pauses analytics on its camera before freeing the sub stream (design-3 s13): ready =
// analytics.pauseForTalk, then live.releaseSub, each capped; analytics.resume on every end.
import type { RecorderState } from "@doggodash/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AnalyticsService } from "../../src/analytics/index.js";
import { CLOSE_TALKBACK } from "../../src/live/index.js";
import type { TalkbackDeps } from "../../src/talkback/index.js";
import { closed, connect, type LiveHarness, startLiveHarness, until } from "../live/fixtures.js";

const COOKIE = "dd_session=good";
const TALK_URL = "/api/ws?src=fake-1_talk";

/** Records calls in order; pauseForTalk settles when the test says so (or at once). */
function recordingAnalytics(options: { hold?: boolean } = {}) {
  const calls: string[] = [];
  const holds: (() => void)[] = [];
  const analytics: TalkbackDeps["analytics"] & {
    calls: string[];
    releasePause(): void;
    resumes(): number;
  } = {
    calls,
    pauseForTalk(cameraId) {
      calls.push(`pause:${cameraId}`);
      if (!options.hold) return Promise.resolve();
      return new Promise<void>((resolve) => holds.push(resolve));
    },
    resume(cameraId) {
      calls.push(`resume:${cameraId}`);
    },
    releasePause() {
      for (const resolve of holds.splice(0)) resolve();
    },
    resumes: () => calls.filter((call) => call.startsWith("resume:")).length,
  };
  return analytics;
}

describe("talkback pauses analytics", () => {
  let h: LiveHarness;
  afterEach(async () => {
    vi.restoreAllMocks();
    await h.close();
  });
  const headers = () => ({ origin: h.origin, cookie: COOKIE });

  /** Wrap live.releaseSub so the order shows next to the analytics calls. */
  function traceReleaseSub(calls: string[]) {
    const real = h.services.live.releaseSub.bind(h.services.live);
    return vi.spyOn(h.services.live, "releaseSub").mockImplementation(async (cameraId) => {
      calls.push(`releaseSub:${cameraId}`);
      await real(cameraId);
      calls.push(`released:${cameraId}`);
    });
  }

  async function openTalk() {
    const { ws, status } = await connect(`${h.base}/api/talk/fake-1/ws`, headers());
    if (!ws) throw new Error(`not connected (${status})`);
    await until(() => h.services.talkback.isActive("fake-1"));
    return ws;
  }

  it("pauses analytics first, then frees the sub stream, then connects the talk upstream", async () => {
    const analytics = recordingAnalytics({ hold: true });
    h = await startLiveHarness({ analytics });
    const releaseSub = traceReleaseSub(analytics.calls);
    const sub = (await connect(`${h.base}/api/live/fake-1/sub/ws`, headers())).ws;
    if (!sub) throw new Error("not connected");
    const subClosed = closed(sub);

    const ws = await openTalk();
    await until(() => analytics.calls.includes("pause:fake-1"));
    // While the daemon has not confirmed: the sub viewer stays, no talk upstream yet.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(releaseSub).not.toHaveBeenCalled();
    expect(sub.readyState).toBe(sub.OPEN);
    expect(h.fake.wsUrls).not.toContain(TALK_URL);

    analytics.releasePause();
    expect((await subClosed).code).toBe(CLOSE_TALKBACK);
    await until(() => h.fake.wsUrls.includes(TALK_URL));
    expect(analytics.calls).toEqual(["pause:fake-1", "releaseSub:fake-1", "released:fake-1"]);
    expect(h.fake.peak.get("fake-1")).toBeLessThanOrEqual(2);

    ws.close();
    await until(() => !h.services.talkback.isActive("fake-1"));
    expect(analytics.calls).toEqual([
      "pause:fake-1",
      "releaseSub:fake-1",
      "released:fake-1",
      "resume:fake-1",
    ]);
  });

  it("caps the wait for a pause that never confirms, then still frees the sub stream", async () => {
    const analytics = recordingAnalytics({ hold: true });
    h = await startLiveHarness({ analytics, talkback: { pauseMaxMs: 250 } });
    const releaseSub = traceReleaseSub(analytics.calls);
    const started = Date.now();
    const ws = await openTalk();
    await until(() => h.fake.wsUrls.includes(TALK_URL), 3000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(releaseSub).toHaveBeenCalledWith("fake-1");
    expect(analytics.calls.slice(0, 3)).toEqual([
      "pause:fake-1",
      "releaseSub:fake-1",
      "released:fake-1",
    ]);
    ws.close();
    await until(() => analytics.resumes() === 1);
  });

  it("does not stall talk when go2rtc keeps a sub consumer after the pause (releaseSub cap)", async () => {
    const analytics = recordingAnalytics();
    h = await startLiveHarness({ analytics, live: { releaseMaxMs: 300 } });
    h.fake.teardownDelayMs = 5000;
    const sub = (await connect(`${h.base}/api/live/fake-1/sub/ws`, headers())).ws;
    if (!sub) throw new Error("not connected");
    const ws = await openTalk();
    await until(() => h.fake.wsUrls.includes(TALK_URL), 3000);
    expect(analytics.calls).toEqual(["pause:fake-1"]);
    ws.close();
    await until(() => analytics.resumes() === 1);
  });

  it("talks at once when analytics is not connected, and resumes it afterwards", async () => {
    let real: AnalyticsService | null = null;
    h = await startLiveHarness({
      analytics: {
        pauseForTalk: (cameraId) => (real ? real.pauseForTalk(cameraId) : Promise.resolve()),
        resume: (cameraId) => real?.resume(cameraId),
      },
    });
    // The harness's real analytics area, never started: no daemon connection.
    real = h.services.analytics;
    const started = Date.now();
    const ws = await openTalk();
    await until(() => h.fake.wsUrls.includes(TALK_URL));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(real.isPaused("fake-1")).toBe(true);
    expect(real.isPaused("fake-2")).toBe(false);
    ws.close();
    await until(() => !h.services.talkback.isActive("fake-1"));
    expect(real.isPaused("fake-1")).toBe(false);
  });

  it("talks even when pauseForTalk throws or rejects", async () => {
    const calls: string[] = [];
    let mode: "throw" | "reject" = "throw";
    h = await startLiveHarness({
      analytics: {
        pauseForTalk() {
          if (mode === "throw") throw new Error("boom");
          return Promise.reject(new Error("boom"));
        },
        resume: (cameraId) => {
          calls.push(`resume:${cameraId}`);
          throw new Error("resume boom");
        },
      },
    });
    for (const next of ["throw", "reject"] as const) {
      mode = next;
      const urls = h.fake.wsUrls.length;
      const ws = await openTalk();
      await until(() => h.fake.wsUrls.length === urls + 1);
      ws.close();
      await until(() => !h.services.talkback.isActive("fake-1"));
    }
    expect(calls).toEqual(["resume:fake-1", "resume:fake-1"]);
  });

  describe("resumes analytics on every end of the session", () => {
    it("client close", async () => {
      const analytics = recordingAnalytics();
      h = await startLiveHarness({ analytics });
      const ws = await openTalk();
      expect(analytics.resumes()).toBe(0);
      ws.close();
      await until(() => analytics.resumes() === 1);
      expect(analytics.calls).toEqual(["pause:fake-1", "resume:fake-1"]);
    });

    it("session time limit", async () => {
      const analytics = recordingAnalytics();
      h = await startLiveHarness({ analytics, talkback: { maxSessionMs: 300 } });
      const ws = await openTalk();
      expect(await closed(ws)).toEqual({ code: 1000, reason: "session time limit" });
      await until(() => analytics.resumes() === 1);
      expect(analytics.calls).toEqual(["pause:fake-1", "resume:fake-1"]);
    });

    it("upstream error (go2rtc drops the talk socket)", async () => {
      const analytics = recordingAnalytics();
      h = await startLiveHarness({ analytics });
      const ws = await openTalk();
      await until(() => h.fake.wsUrls.includes(TALK_URL));
      const wsClosed = closed(ws);
      h.fake.sockets.at(-1)?.terminate();
      expect((await wsClosed).code).toBe(1011);
      await until(() => analytics.resumes() === 1);
      expect(h.services.talkback.isActive("fake-1")).toBe(false);
    });

    it("upstream refusal after the browser upgrade", async () => {
      const analytics = recordingAnalytics();
      h = await startLiveHarness({ analytics });
      h.fake.auth = "Bearer wrong";
      const ws = await openTalk();
      expect(await closed(ws)).toEqual({ code: 1011, reason: "upstream refused" });
      await until(() => analytics.resumes() === 1);
      expect(analytics.calls).toEqual(["pause:fake-1", "resume:fake-1"]);
    });

    it("client leaves while the pause is still pending: resume, no sub release, no upstream", async () => {
      const analytics = recordingAnalytics({ hold: true });
      h = await startLiveHarness({ analytics });
      const releaseSub = traceReleaseSub(analytics.calls);
      const ws = await openTalk();
      ws.close();
      await until(() => analytics.resumes() === 1);
      analytics.releasePause();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(releaseSub).not.toHaveBeenCalled();
      expect(h.fake.wsUrls).not.toContain(TALK_URL);
      expect(analytics.calls).toEqual(["pause:fake-1", "resume:fake-1"]);
    });

    it("server shutdown", async () => {
      const analytics = recordingAnalytics();
      h = await startLiveHarness({ analytics });
      const ws = await openTalk();
      const wsClosed = closed(ws);
      await h.services.talkback.stop();
      // Resumed before stop() returns (talkback stops before analytics).
      expect(analytics.calls).toEqual(["pause:fake-1", "resume:fake-1"]);
      expect((await wsClosed).code).toBe(1001);
    });
  });

  it("refusals never pause, and never resume another session's pause", async () => {
    const analytics = recordingAnalytics();
    h = await startLiveHarness({ analytics });
    // Refused before the upgrade (talk busy) and by the racing second socket.
    const ws = await openTalk();
    expect((await connect(`${h.base}/api/talk/fake-1/ws`, headers())).status).toBe(409);
    const codes: number[] = [];
    const racing = { close: (code: number) => codes.push(code) };
    expect(h.services.talkback.open(racing as never, "fake-1", { userId: 1, ip: null })).toBe(
      false,
    );
    expect(codes).toEqual([4409]);
    expect(analytics.calls).toEqual(["pause:fake-1"]);
    ws.close();
    await until(() => analytics.resumes() === 1);

    // Refused after the upgrade: the recorder fell back to sub.
    const degraded: RecorderState = {
      state: "degraded",
      stream: "sub",
      runId: "r1",
      lastSegmentEndMs: null,
      restarts24h: 0,
      lastError: null,
    };
    const state = vi.spyOn(h.services.recorder, "state").mockReturnValue(degraded);
    expect((await connect(`${h.base}/api/talk/fake-1/ws`, headers())).status).toBe(409);
    state.mockReturnValueOnce({ ...degraded, state: "recording", stream: "main" });
    const late = (await connect(`${h.base}/api/talk/fake-1/ws`, headers())).ws;
    if (!late) throw new Error("not connected");
    expect((await closed(late)).code).toBe(4409);
    expect(h.services.talkback.isActive("fake-1")).toBe(false);
    expect(analytics.calls).toEqual(["pause:fake-1", "resume:fake-1"]);
  });
});

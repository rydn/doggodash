// Camera busy handling (talk-back holds the camera session): close codes 4001/4409, refused
// upgrades probed with a plain GET, poster snapshots retried, and the talk button's message.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUSY_RETRY_MS,
  busyFromClose,
  CLOSE_TALK_BUSY,
  CLOSE_TALKBACK,
  loadPoster,
  probeBusy,
  probeUrl,
} from "../src/components/live/busy.js";
import {
  createDdLive,
  LIVE_STATUS_EVENT,
  type LiveStatus,
} from "../src/components/live/dd-live.js";
import { statusText } from "../src/components/live/LivePlayer.js";
import { TalkButton } from "../src/components/live/TalkButton.js";
import { talkBusyText } from "../src/components/live/talk.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const busyBody = (code = "camera_busy", message = "camera busy with talkback") => ({
  error: { code, message },
});

describe("busy helpers", () => {
  it("maps the talk-back close codes to a busy reason and nothing else", () => {
    expect(busyFromClose(CLOSE_TALKBACK, "camera busy with talkback")).toBe(
      "camera busy with talkback",
    );
    expect(busyFromClose(CLOSE_TALK_BUSY, "")).toBe("camera busy with talkback");
    expect(busyFromClose(1006, "")).toBeNull();
    expect(busyFromClose(1000, "session time limit")).toBeNull();
  });

  it("probes the same path over http(s)", () => {
    expect(probeUrl("ws://nvr.test:8080/api/live/fake-1/sub/ws")).toBe(
      "http://nvr.test:8080/api/live/fake-1/sub/ws",
    );
    expect(probeUrl("wss://nvr.test/api/talk/fake-1/ws")).toBe(
      "https://nvr.test/api/talk/fake-1/ws",
    );
  });

  it("reports busy only for 409 camera_busy or talk_busy", async () => {
    const answer = (res: Response) => vi.fn(async () => res) as unknown as typeof fetch;
    expect(await probeBusy("ws://x.test/a", answer(jsonResponse(409, busyBody())))).toBe(
      "camera busy with talkback",
    );
    expect(
      await probeBusy(
        "ws://x.test/a",
        answer(jsonResponse(409, busyBody("talk_busy", "another talk session is open"))),
      ),
    ).toBe("another talk session is open");
    expect(await probeBusy("ws://x.test/a", answer(jsonResponse(404, {})))).toBeNull();
    expect(
      await probeBusy("ws://x.test/a", answer(jsonResponse(409, busyBody("conflict", "x")))),
    ).toBeNull();
    const failing = vi.fn(async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    expect(await probeBusy("ws://x.test/a", failing)).toBeNull();
  });

  it("shows the busy state on tiles and a clear message on the talk button", () => {
    expect(statusText({ state: "busy", message: "camera busy with talkback" })).toBe(
      "Busy (talk-back), retrying…",
    );
    expect(talkBusyText("camera busy with talkback while recording the sub stream")).toBe(
      "Camera busy (camera busy with talkback while recording the sub stream). Try again in a few seconds.",
    );
  });
});

describe("loadPoster", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:poster" }));
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retries a busy snapshot every BUSY_RETRY_MS, then sets the poster", async () => {
    const responses = [
      jsonResponse(409, busyBody()),
      jsonResponse(409, busyBody()),
      new Response(new Blob([new Uint8Array([0xff, 0xd8])]), { status: 200 }),
    ];
    const fetchImpl = vi.fn(async () => responses.shift() as Response);
    const posters: string[] = [];
    const busy: boolean[] = [];
    const loader = loadPoster(
      "/api/live/fake-1/snapshot.jpg",
      (url) => posters.push(url),
      (b) => busy.push(b),
      fetchImpl as unknown as typeof fetch,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(busy).toEqual([true]);
    await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS - 1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(busy).toEqual([true, true, false]);
    expect(posters).toEqual(["blob:poster"]);
    loader.cancel();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:poster");
  });

  it("stops retrying when cancelled", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(409, busyBody()));
    const loader = loadPoster(
      "/s.jpg",
      () => {},
      () => {},
      fetchImpl as unknown as typeof fetch,
    );
    await vi.advanceTimersByTimeAsync(0);
    loader.cancel();
    await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS * 3);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

/** Minimal browser WebSocket: the test opens and closes it. */
class FakeWs extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeWs[] = [];
  readyState = FakeWs.CONNECTING;
  binaryType = "blob";
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeWs.all.push(this);
  }
  send(): void {}
  close(): void {
    this.readyState = FakeWs.CLOSED;
  }
  serverClose(code: number, reason = ""): void {
    this.readyState = FakeWs.CLOSED;
    const ev = new Event("close") as Event & { code: number; reason: string };
    Object.assign(ev, { code, reason });
    this.dispatchEvent(ev);
  }
}

describe("<dd-live> busy handling", () => {
  let statuses: LiveStatus[];
  let fetchImpl: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWs.all = [];
    vi.stubGlobal("WebSocket", FakeWs);
    fetchImpl = vi.fn(async () => jsonResponse(404, {}));
    vi.stubGlobal("fetch", fetchImpl);
    statuses = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  function mount() {
    const el = createDdLive();
    el.mode = "mse";
    el.media = "video";
    el.addEventListener(LIVE_STATUS_EVENT, (ev) =>
      statuses.push((ev as CustomEvent<LiveStatus>).detail),
    );
    document.body.appendChild(el);
    el.src = "/api/live/fake-1/sub/ws";
    return el;
  }

  it("shows busy on close code 4001 and retries after BUSY_RETRY_MS", async () => {
    const el = mount();
    expect(FakeWs.all).toHaveLength(1);
    FakeWs.all[0]?.serverClose(CLOSE_TALKBACK, "camera busy with talkback");
    expect(el.status).toEqual({ state: "busy", message: "camera busy with talkback" });
    await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS - 1);
    expect(FakeWs.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWs.all).toHaveLength(2);
    // Still busy while the retry connects (no flicker back to "Connecting…").
    expect(el.status.state).toBe("busy");
    expect(fetchImpl).not.toHaveBeenCalled();
    el.destroy();
  });

  it("asks why a refused upgrade failed and shows busy on 409 camera_busy", async () => {
    fetchImpl.mockResolvedValue(jsonResponse(409, busyBody()));
    const el = mount();
    FakeWs.all[0]?.serverClose(1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledWith(
      `${location.origin}/api/live/fake-1/sub/ws`,
      expect.objectContaining({ credentials: "same-origin" }),
    );
    expect(el.status).toEqual({ state: "busy", message: "camera busy with talkback" });
    await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS);
    expect(FakeWs.all).toHaveLength(2);
    // The camera is free again but the stream fails for another reason: no longer "busy".
    fetchImpl.mockResolvedValue(jsonResponse(404, {}));
    FakeWs.all[1]?.serverClose(1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(el.status.state).toBe("loading");
    el.destroy();
  });

  it("treats other failures as a normal reconnect", async () => {
    const el = mount();
    FakeWs.all[0]?.serverClose(1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(el.status.state).toBe("loading");
    expect(statuses.some((s) => s.state === "busy")).toBe(false);
    el.destroy();
  });

  it("does not retry after destroy", async () => {
    fetchImpl.mockResolvedValue(jsonResponse(409, busyBody()));
    const el = mount();
    FakeWs.all[0]?.serverClose(1006);
    el.destroy();
    await vi.advanceTimersByTimeAsync(BUSY_RETRY_MS * 4);
    expect(FakeWs.all).toHaveLength(1);
    expect(el.status.state).toBe("idle");
  });
});

describe("TalkButton while the camera is busy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWs.all = [];
    vi.stubGlobal("WebSocket", FakeWs);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(404, {})),
    );
    vi.stubGlobal("isSecureContext", true);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "mediaDevices");
    document.body.innerHTML = "";
  });

  it("gives up the press, says why and does not keep retrying", async () => {
    render(createElement(TalkButton, { cameraId: "fake-1", configured: true }));
    const button = screen.getByRole("button", { name: "Hold to talk" });
    fireEvent.keyDown(button, { key: "Enter" });
    expect(FakeWs.all).toHaveLength(1);
    expect(FakeWs.all[0]?.url).toBe(`ws${location.origin.slice(4)}/api/talk/fake-1/ws`);
    act(() =>
      FakeWs.all[0]?.serverClose(
        CLOSE_TALK_BUSY,
        "camera busy with talkback while recording the sub stream",
      ),
    );
    expect(screen.getByRole("alert").textContent).toBe(
      talkBusyText("camera busy with talkback while recording the sub stream"),
    );
    expect(screen.getByRole("button", { name: "Hold to talk" })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(BUSY_RETRY_MS * 3));
    expect(FakeWs.all).toHaveLength(1);
    // The next press clears the message and tries again.
    fireEvent.keyUp(button, { key: "Enter" });
    fireEvent.keyDown(button, { key: "Enter" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(FakeWs.all).toHaveLength(2);
  });
});

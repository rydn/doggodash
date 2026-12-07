import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  audioFocus,
  releaseAudioFocus,
  setAudioFocus,
  useAudioFocus,
} from "../src/components/live/audio-focus.js";
import type { LivePlayerProps } from "../src/components/live/LivePlayer.js";
import { videoHasAudio } from "../src/components/live/LivePlayer.js";
import { LiveTile } from "../src/components/live/LiveTile.js";
import { clearToasts, ToastHost } from "../src/components/ui/index.js";
import { cameraFixture } from "./fixtures.js";

// No WebSockets in unit tests: the player is a marker that exposes its props.
const players = new Map<string, LivePlayerProps>();
vi.mock("../src/components/live/LivePlayer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/live/LivePlayer.js")>();
  return {
    ...actual,
    LivePlayer: (props: LivePlayerProps) => {
      players.set(props.cameraId, props);
      return (
        <div
          data-testid="player"
          data-muted={String(props.muted)}
          data-visible={String(props.visible ?? true)}
        />
      );
    },
  };
});

window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  players.clear();
  clearToasts();
  setAudioFocus(null);
});

function renderTiles(node: ReactNode) {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => (
      <>
        {node}
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router as never} />);
}

describe("audio focus", () => {
  it("holds at most one camera and releases on unmount", () => {
    const a = renderHook(() => useAudioFocus("cam-a"));
    const b = renderHook(() => useAudioFocus("cam-b"));
    act(() => a.result.current[1](true));
    expect(a.result.current[0]).toBe(true);
    expect(b.result.current[0]).toBe(false);
    act(() => b.result.current[1](true));
    expect(a.result.current[0]).toBe(false);
    expect(b.result.current[0]).toBe(true);
    // Muting a camera that does not hold the focus changes nothing.
    act(() => a.result.current[1](false));
    expect(audioFocus()).toBe("cam-b");
    b.unmount();
    expect(audioFocus()).toBeNull();
    a.unmount();
  });

  it("release only clears the owner", () => {
    setAudioFocus("cam-a");
    releaseAudioFocus("cam-b");
    expect(audioFocus()).toBe("cam-a");
    releaseAudioFocus("cam-a");
    expect(audioFocus()).toBeNull();
  });
});

describe("videoHasAudio", () => {
  it("reads audio tracks where the browser exposes them, else unknown", () => {
    const video = document.createElement("video");
    // jsdom has an (always empty) audioTracks list; hide it to model Chrome, which has none.
    Object.defineProperty(video, "audioTracks", { value: undefined, configurable: true });
    expect(videoHasAudio(video)).toBeNull();
    Object.defineProperty(video, "audioTracks", { value: { length: 0 }, configurable: true });
    expect(videoHasAudio(video)).toBe(false);
    Object.defineProperty(video, "audioTracks", { value: { length: 1 }, configurable: true });
    expect(videoHasAudio(video)).toBe(true);
    const moz = document.createElement("video");
    Object.defineProperty(moz, "audioTracks", { value: undefined });
    Object.defineProperty(moz, "mozHasAudio", { value: false });
    expect(videoHasAudio(moz)).toBe(false);
  });
});

describe("LiveTile", () => {
  const camera = cameraFixture({ id: "fake-1", name: "Front garden" });

  it("disables unmute when the camera sends no sound", async () => {
    renderTiles(<LiveTile camera={camera} />);
    const button = await screen.findByRole("button", { name: "Unmute Front garden" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    act(() => players.get("fake-1")?.onAudioAvailable?.(false));
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute("title")).toBe("No audio from this camera");
  });

  it("mutes again and asks for another tap when the browser refuses sound", async () => {
    renderTiles(<LiveTile camera={camera} />);
    fireEvent.click(await screen.findByRole("button", { name: "Unmute Front garden" }));
    expect(screen.getByTestId("player").dataset["muted"]).toBe("false");
    act(() => players.get("fake-1")?.onUnmuteRefused?.());
    expect(screen.getByTestId("player").dataset["muted"]).toBe("true");
    expect(screen.getByRole("button", { name: "Unmute Front garden" })).toBeTruthy();
    expect(await screen.findByText("Tap again to play sound")).toBeTruthy();
  });

  it("streams only while on screen, and an off-screen tile gives up the sound", async () => {
    const observers: { cb: IntersectionObserverCallback; options?: IntersectionObserverInit }[] =
      [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          observers.push({ cb, ...(options ? { options } : {}) });
        }
        observe() {}
        disconnect() {}
      },
    );
    renderTiles(<LiveTile camera={camera} />);
    const player = await screen.findByTestId("player");
    expect(observers[0]?.options?.rootMargin).toBe("100px");
    fireEvent.click(screen.getByRole("button", { name: "Unmute Front garden" }));
    expect(audioFocus()).toBe("fake-1");
    act(() =>
      observers[0]?.cb(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      ),
    );
    expect(player.dataset["visible"]).toBe("false");
    expect(audioFocus()).toBeNull();
    act(() =>
      observers[0]?.cb(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      ),
    );
    expect(player.dataset["visible"]).toBe("true");
  });

  it("has no controls for a disabled camera", async () => {
    renderTiles(<LiveTile camera={cameraFixture({ name: "Shed", enabled: false })} />);
    expect(await screen.findByText("Camera disabled")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

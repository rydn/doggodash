import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackPlayer, type PlaybackPlayerProps } from "../src/pages/timeline/PlaybackPlayer.js";
import {
  PLAYBACK_AUDIO_KEY,
  readPlaybackAudio,
  usePlaybackAudio,
} from "../src/pages/timeline/PlayerControls.js";
import type { PlaybackListener } from "../src/pages/timeline/playback-source.js";
import { fetchStub } from "./fixtures.js";

// The player's source is replaced by a fake that exposes the listener it was given; the real
// source is tested further down through vi.importActual.
const source: { video: HTMLVideoElement | null; listener: PlaybackListener | null } = {
  video: null,
  listener: null,
};
vi.mock("../src/pages/timeline/playback-source.js", () => ({
  PlaybackSource: class {
    constructor(video: HTMLVideoElement, _cameraId: string, listener: PlaybackListener) {
      source.video = video;
      source.listener = listener;
    }
    seek() {
      return Promise.resolve();
    }
    destroy() {}
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  source.video = null;
  source.listener = null;
  localStorage.clear();
});

const bounds = { startMs: 0, endMs: 86_400_000 };

function props(overrides: Partial<PlaybackPlayerProps> = {}): PlaybackPlayerProps {
  return {
    cameraId: "fake-1",
    segments: [],
    bounds,
    seek: { ms: 1000, seq: 1 },
    rate: 1,
    paused: false,
    onTime: () => undefined,
    onStatus: () => undefined,
    onEnded: () => undefined,
    ...overrides,
  };
}

describe("PlaybackPlayer without controls", () => {
  it("renders a bare video and keeps the stay-paused autoplay behaviour", () => {
    render(<PlaybackPlayer {...props()} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(source.video?.muted).toBe(false);
    expect(source.listener?.mutedByPolicy).toBeUndefined();
  });
});

describe("PlaybackPlayer with controls", () => {
  it("drives play/pause, steps, mute, volume and speed through the props", () => {
    const onTogglePause = vi.fn();
    const onStep = vi.fn();
    const onMutedChange = vi.fn();
    const onVolumeChange = vi.fn();
    const onRateChange = vi.fn();
    render(
      <PlaybackPlayer
        {...props({
          controls: true,
          paused: true,
          wallMs: Date.UTC(2026, 11, 3, 12, 0, 0),
          volume: 0.5,
          onTogglePause,
          onStep,
          onMutedChange,
          onVolumeChange,
          onRateChange,
          rates: [0.5, 1, 2],
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(onTogglePause).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Forward 10 s" }));
    fireEvent.click(screen.getByRole("button", { name: "Back 10 s" }));
    expect(onStep.mock.calls).toEqual([[10_000], [-10_000]]);
    expect(source.video?.volume).toBe(0.5);
    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(onMutedChange).toHaveBeenCalledWith(true);
    fireEvent.change(screen.getByRole("slider", { name: "Volume" }), { target: { value: "0.8" } });
    expect(onVolumeChange).toHaveBeenCalledWith(0.8);
    fireEvent.change(screen.getByRole("combobox", { name: "Playback speed" }), {
      target: { value: "2" },
    });
    expect(onRateChange).toHaveBeenCalledWith(2);
  });

  it("disables the transport and hides the centre button until a time is picked", () => {
    render(<PlaybackPlayer {...props({ controls: true, seek: null, paused: true })} />);
    expect(screen.queryByRole("button", { name: "Play" })).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Forward 10 s" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText("--:--:--")).toBeTruthy();
  });

  it("offers Tap for sound when the browser forced playback muted", () => {
    const onMutedChange = vi.fn();
    render(<PlaybackPlayer {...props({ controls: true, onMutedChange })} />);
    expect(screen.queryByRole("button", { name: /Tap for sound/ })).toBeNull();
    const video = source.video as HTMLVideoElement;
    act(() => {
      video.muted = true;
      source.listener?.mutedByPolicy?.();
    });
    expect(video.muted).toBe(true);
    expect(screen.getByRole("button", { name: "Unmute" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Tap for sound/ }));
    expect(video.muted).toBe(false);
    expect(onMutedChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("button", { name: /Tap for sound/ })).toBeNull();
  });
});

describe("usePlaybackAudio", () => {
  it("remembers mute and volume in localStorage", () => {
    const first = renderHook(() => usePlaybackAudio());
    expect(first.result.current.muted).toBe(false);
    expect(first.result.current.volume).toBe(1);
    act(() => first.result.current.setVolume(0.3));
    act(() => first.result.current.setMuted(true));
    expect(JSON.parse(localStorage.getItem(PLAYBACK_AUDIO_KEY) ?? "null")).toEqual({
      muted: true,
      volume: 0.3,
    });
    first.unmount();
    const second = renderHook(() => usePlaybackAudio());
    expect(second.result.current).toMatchObject({ muted: true, volume: 0.3 });
  });

  it("falls back to defaults on bad stored data", () => {
    localStorage.setItem(PLAYBACK_AUDIO_KEY, "{not json");
    expect(readPlaybackAudio()).toEqual({ muted: false, volume: 1 });
    localStorage.setItem(PLAYBACK_AUDIO_KEY, JSON.stringify({ muted: "yes", volume: 7 }));
    expect(readPlaybackAudio()).toEqual({ muted: false, volume: 1 });
  });
});

describe("PlaybackSource autoplay policy", () => {
  function notAllowed(): Error {
    const e = new Error("play() needs a user gesture");
    e.name = "NotAllowedError";
    return e;
  }

  async function startPlayback(listener: PlaybackListener, play: () => Promise<void>) {
    const { PlaybackSource } = await vi.importActual<
      typeof import("../src/pages/timeline/playback-source.js")
    >("../src/pages/timeline/playback-source.js");
    vi.stubGlobal(
      "fetch",
      fetchStub({ "GET /api/recordings/fake-1/at": { body: { segmentId: 7, offsetMs: 1000 } } })
        .fetch,
    );
    const video = document.createElement("video");
    video.canPlayType = () => "";
    video.load = () => undefined;
    video.play = play;
    const src = new PlaybackSource(video, "fake-1", listener);
    await src.seek(1000, [], bounds);
    video.dispatchEvent(new Event("loadedmetadata"));
    await new Promise((r) => setTimeout(r, 0));
    return { video, src };
  }

  it("retries muted and reports it when unmuted autoplay is refused", async () => {
    const status = vi.fn();
    const mutedByPolicy = vi.fn();
    const play = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(notAllowed())
      .mockResolvedValue(undefined);
    const { video, src } = await startPlayback(
      { time: () => undefined, status, ended: () => undefined, mutedByPolicy },
      play,
    );
    expect(play).toHaveBeenCalledTimes(2);
    expect(video.muted).toBe(true);
    expect(mutedByPolicy).toHaveBeenCalledOnce();
    expect(status).not.toHaveBeenCalledWith({ kind: "paused" });
    src.destroy();
  });

  it("stays paused when the listener does not opt in, or on other errors", async () => {
    const status = vi.fn();
    const play = vi.fn<() => Promise<void>>().mockRejectedValue(notAllowed());
    const { video, src } = await startPlayback(
      { time: () => undefined, status, ended: () => undefined },
      play,
    );
    expect(play).toHaveBeenCalledOnce();
    expect(video.muted).toBe(false);
    expect(status).toHaveBeenCalledWith({ kind: "paused" });
    src.destroy();

    const status2 = vi.fn();
    const mutedByPolicy = vi.fn();
    const play2 = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("decode failed"));
    const second = await startPlayback(
      { time: () => undefined, status: status2, ended: () => undefined, mutedByPolicy },
      play2,
    );
    expect(play2).toHaveBeenCalledOnce();
    expect(mutedByPolicy).not.toHaveBeenCalled();
    expect(status2).toHaveBeenCalledWith({ kind: "paused" });
    second.src.destroy();
  });
});

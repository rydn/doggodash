// PlaybackSource drives one <video> for recorded footage. Preferred path: hls.js (MSE) on the
// VOD playlist of a window around the requested time; Safari without MSE plays the same
// playlist natively; anything else falls back to one recorded file at a time.
// Wall time <-> media time comes from the media map (timeline segments first, replaced by the
// playlist's PROGRAM-DATE-TIME fragments once hls.js has parsed it).
import { apiPath, apiRoutes, type TimelineSegment, VOD_MAX_SPAN_MS } from "@doggodash/shared/api";
import type Hls from "hls.js";
import { ApiError, apiRequest, errorMessage } from "../../api/client.js";
import {
  buildMediaMap,
  type MediaEntry,
  mediaToWall,
  type Span,
  segmentsIn,
  vodWindow,
  wallToMedia,
} from "./timeline-math.js";

export type PlaybackMode = "hls.js" | "native" | "file";

export function choosePlaybackMode(hlsJsSupported: boolean, nativeHls: boolean): PlaybackMode {
  if (hlsJsSupported) return "hls.js";
  if (nativeHls) return "native";
  return "file";
}

export type PlaybackStatus =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "playing" }
  | { kind: "paused" }
  | { kind: "nothing"; message: string }
  | { kind: "error"; message: string };

export interface PlaybackListener {
  time(wallMs: number): void;
  status(status: PlaybackStatus): void;
  /** Reached the end of the loaded window at this wall time. */
  ended(wallMs: number): void;
  /**
   * Opt-in: when unmuted autoplay is refused, play muted and call this (the UI offers "Tap for
   * sound"). Without it a refusal leaves the video paused.
   */
  mutedByPolicy?(): void;
}

/** Fragment fields hls.js exposes after parsing a playlist. */
interface FragmentLike {
  programDateTime: number | null;
  start: number;
  duration: number;
}

/** Media map from parsed playlist fragments (one fragment per recorded file). */
export function mediaMapFromFragments(fragments: readonly FragmentLike[]): MediaEntry[] {
  return fragments.flatMap((f) =>
    f.programDateTime === null
      ? []
      : [{ startMs: f.programDateTime, durationMs: f.duration * 1000, mediaStart: f.start }],
  );
}

export class PlaybackSource {
  readonly #video: HTMLVideoElement;
  readonly #cameraId: string;
  readonly #listener: PlaybackListener;
  #mode: PlaybackMode | null = null;
  #hls: Hls | null = null;
  #window: Span | null = null;
  #map: MediaEntry[] = [];
  #loadSeq = 0;
  #destroyed = false;
  readonly #cleanup: (() => void)[] = [];

  constructor(video: HTMLVideoElement, cameraId: string, listener: PlaybackListener) {
    this.#video = video;
    this.#cameraId = cameraId;
    this.#listener = listener;
    const on = <K extends keyof HTMLMediaElementEventMap>(type: K, fn: () => void) => {
      video.addEventListener(type, fn);
      this.#cleanup.push(() => video.removeEventListener(type, fn));
    };
    on("timeupdate", () => {
      const wall = mediaToWall(this.#map, video.currentTime);
      if (wall !== null) listener.time(wall);
    });
    on("playing", () => listener.status({ kind: "playing" }));
    on("pause", () => {
      if (!video.ended) listener.status({ kind: "paused" });
    });
    on("waiting", () => listener.status({ kind: "loading" }));
    on("ended", () => {
      const last = this.#map[this.#map.length - 1];
      listener.ended(last ? last.startMs + last.durationMs : (this.#window?.endMs ?? 0));
    });
  }

  /**
   * Play from wall time t. Seeks inside the loaded playlist when t is in it, otherwise loads a
   * new window. `segments` are the timeline segments of `bounds` (the day on screen).
   */
  async seek(t: number, segments: readonly TimelineSegment[], bounds: Span): Promise<void> {
    if (this.#destroyed) return;
    if (
      this.#mode !== "file" &&
      this.#window &&
      t >= this.#window.startMs &&
      t < this.#window.endMs
    ) {
      const pos = wallToMedia(this.#map, t);
      if (pos) {
        this.#video.currentTime = pos.mediaS;
        this.#play();
        return;
      }
    }
    await this.#load(t, segments, bounds);
  }

  async #load(t: number, segments: readonly TimelineSegment[], bounds: Span): Promise<void> {
    const seq = ++this.#loadSeq;
    this.#mode ??= await detectMode(this.#video);
    if (seq !== this.#loadSeq || this.#destroyed) return;
    this.#listener.status({ kind: "loading" });
    this.#teardownHls();

    if (this.#mode === "file") {
      await this.#loadFile(t, segments, seq);
      return;
    }

    const window = vodWindow(t, bounds, VOD_MAX_SPAN_MS);
    const inWindow = segmentsIn(segments, window);
    const map = buildMediaMap(
      inWindow.map((s) => ({ startMs: s.startMs, durationMs: s.endMs - s.startMs })),
    );
    const pos = wallToMedia(map, t);
    if (!pos) {
      this.#window = null;
      this.#map = [];
      this.#listener.status({ kind: "nothing", message: "Nothing recorded after this time." });
      return;
    }
    this.#window = window;
    this.#map = map;
    const url = apiPath(
      apiRoutes.recordings.vod.path,
      { cameraId: this.#cameraId },
      { from: window.startMs, to: window.endMs },
    );

    if (this.#mode === "native") {
      this.#video.src = url;
      this.#video.addEventListener(
        "loadedmetadata",
        () => {
          if (seq !== this.#loadSeq) return;
          this.#video.currentTime = pos.mediaS;
          this.#play();
        },
        { once: true },
      );
      return;
    }

    const { default: HlsCtor } = await import("hls.js");
    if (seq !== this.#loadSeq || this.#destroyed) return;
    const hls = new HlsCtor({ startPosition: pos.mediaS, maxBufferLength: 30, enableWorker: true });
    this.#hls = hls;
    let mapped = false;
    hls.on(HlsCtor.Events.LEVEL_LOADED, (_event, data) => {
      const fromPlaylist = mediaMapFromFragments(data.details.fragments);
      if (fromPlaylist.length === 0) return;
      this.#map = fromPlaylist;
      if (mapped) return;
      mapped = true;
      // The playlist leaves out files it could not read; re-aim if that moved t.
      const exact = wallToMedia(fromPlaylist, pos.wallMs);
      if (exact && Math.abs(exact.mediaS - pos.mediaS) > 0.5)
        this.#video.currentTime = exact.mediaS;
    });
    hls.on(HlsCtor.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;
      if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
        return;
      }
      this.#listener.status({ kind: "error", message: `Playback failed (${data.details}).` });
    });
    hls.loadSource(url);
    hls.attachMedia(this.#video);
    this.#play();
  }

  /** Fallback: one recorded file, located with the at-time lookup. */
  async #loadFile(t: number, segments: readonly TimelineSegment[], seq: number): Promise<void> {
    try {
      const at = await apiRequest(apiRoutes.recordings.at, {
        params: { cameraId: this.#cameraId },
        query: { t },
      });
      if (seq !== this.#loadSeq) return;
      const seg = segments.find((s) => s.id === at.segmentId);
      const startMs = seg ? seg.startMs : t - at.offsetMs;
      const durationMs = seg ? seg.endMs - seg.startMs : 60_000;
      this.#map = [{ startMs, durationMs, mediaStart: 0 }];
      this.#window = { startMs, endMs: startMs + durationMs };
      this.#video.src = apiPath(apiRoutes.recordings.segmentFile.path, { segmentId: at.segmentId });
      this.#video.addEventListener(
        "loadedmetadata",
        () => {
          if (seq !== this.#loadSeq) return;
          this.#video.currentTime = at.offsetMs / 1000;
          this.#play();
        },
        { once: true },
      );
    } catch (error) {
      if (seq !== this.#loadSeq) return;
      if (error instanceof ApiError && error.status === 404) {
        const next = (error.body as { nextStartMs?: number } | null)?.nextStartMs;
        if (next !== undefined) {
          await this.#loadFile(next, segments, seq);
          return;
        }
        this.#listener.status({ kind: "nothing", message: "Nothing recorded after this time." });
        return;
      }
      this.#listener.status({ kind: "error", message: errorMessage(error) });
    }
  }

  #play(): void {
    const video = this.#video;
    video.play().catch((error: unknown) => {
      if (this.#destroyed) return;
      const onMuted = this.#listener.mutedByPolicy;
      if (onMuted && isNotAllowed(error) && !video.muted) {
        // Sound without a user gesture refused (typical on phones): play muted instead.
        video.muted = true;
        video.play().then(
          () => onMuted.call(this.#listener),
          () => this.#listener.status({ kind: "paused" }),
        );
        return;
      }
      // Any other refusal: stay paused, the play button works.
      this.#listener.status({ kind: "paused" });
    });
  }

  #teardownHls(): void {
    this.#hls?.destroy();
    this.#hls = null;
  }

  destroy(): void {
    this.#destroyed = true;
    this.#loadSeq++;
    this.#teardownHls();
    for (const fn of this.#cleanup) fn();
    this.#video.removeAttribute("src");
    this.#video.load();
  }
}

function isNotAllowed(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "NotAllowedError"
  );
}

async function detectMode(video: HTMLVideoElement): Promise<PlaybackMode> {
  const { default: HlsCtor } = await import("hls.js");
  const native = video.canPlayType("application/vnd.apple.mpegurl") !== "";
  return choosePlaybackMode(HlsCtor.isSupported(), native);
}

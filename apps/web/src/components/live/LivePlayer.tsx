import { apiPath, apiRoutes } from "@doggodash/shared/api";
import { useEffect, useRef, useState } from "react";
import { loadPoster } from "./busy.js";
import { createDdLive, type DdLive, LIVE_STATUS_EVENT, type LiveStatus } from "./dd-live.js";
import styles from "./LivePlayer.module.css";

export interface LivePlayerProps {
  cameraId: string;
  kind: "main" | "sub";
  muted: boolean;
  /** Show the cached sub-stream snapshot until video plays. */
  poster?: boolean;
  className?: string;
  onStatus?: (status: LiveStatus) => void;
  /**
   * False tears the stream down and shows only the poster (off-screen tiles). Default true.
   */
  visible?: boolean;
  /** Whether the stream carries sound, once known (unknown counts as true). */
  onAudioAvailable?: (has: boolean) => void;
  /** play() was refused after unmuting (autoplay policy); the video has been muted again. */
  onUnmuteRefused?: () => void;
}

/** Media element fields some browsers expose; all optional. */
interface AudioHints {
  audioTracks?: { length: number };
  mozHasAudio?: boolean;
}

/** Does this video carry sound? null when the browser cannot tell. */
export function videoHasAudio(video: HTMLVideoElement): boolean | null {
  const stream = video.srcObject;
  if (typeof MediaStream !== "undefined" && stream instanceof MediaStream) {
    return stream.getAudioTracks().length > 0;
  }
  const hints = video as HTMLVideoElement & AudioHints;
  if (hints.audioTracks && typeof hints.audioTracks.length === "number") {
    return hints.audioTracks.length > 0;
  }
  if (typeof hints.mozHasAudio === "boolean") return hints.mozHasAudio;
  return null;
}

/** Live view of one camera stream: WebRTC first, MSE as the automatic fallback. */
export function LivePlayer({
  cameraId,
  kind,
  muted,
  poster,
  className,
  onStatus,
  visible = true,
  onAudioAvailable,
  onUnmuteRefused,
}: LivePlayerProps) {
  const host = useRef<HTMLDivElement>(null);
  const player = useRef<DdLive | null>(null);
  const [status, setStatus] = useState<LiveStatus>({ state: "idle" });
  /** The poster snapshot was refused with 409 camera_busy (no cached frame while talking). */
  const [posterBusy, setPosterBusy] = useState(false);
  /** Poster shown while the stream is off (visible = false). */
  const [stillUrl, setStillUrl] = useState<string | null>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const onAudioRef = useRef(onAudioAvailable);
  onAudioRef.current = onAudioAvailable;
  const onRefusedRef = useRef(onUnmuteRefused);
  onRefusedRef.current = onUnmuteRefused;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  // Off screen: poster only, no stream.
  useEffect(() => {
    if (visible || !poster) return;
    const loader = loadPoster(
      apiPath(apiRoutes.live.snapshot.path, { cameraId }),
      setStillUrl,
      () => undefined,
    );
    return () => {
      loader.cancel();
      setStillUrl(null);
    };
  }, [cameraId, poster, visible]);

  useEffect(() => {
    const container = host.current;
    if (!container || !visible) return;
    const el = createDdLive();
    el.mode = "webrtc,mse";
    el.media = "video,audio";
    el.className = styles["player"] ?? "";
    const listener = (ev: Event) => {
      const next = (ev as CustomEvent<LiveStatus>).detail;
      setStatus(next);
      onStatusRef.current?.(next);
    };
    el.addEventListener(LIVE_STATUS_EVENT, listener);
    container.appendChild(el);
    const video = el.video;
    if (video) video.muted = mutedRef.current;
    const reportAudio = () => {
      const current = el.video;
      if (current) onAudioRef.current?.(videoHasAudio(current) ?? true);
    };
    video?.addEventListener("loadedmetadata", reportAudio);
    video?.addEventListener("playing", reportAudio);
    const posterLoader = poster
      ? loadPoster(
          apiPath(apiRoutes.live.snapshot.path, { cameraId }),
          (url) => {
            if (el.video) el.video.poster = url;
          },
          setPosterBusy,
        )
      : null;
    el.src = apiPath(apiRoutes.live.ws.path, { cameraId, kind });
    player.current = el;
    return () => {
      video?.removeEventListener("loadedmetadata", reportAudio);
      video?.removeEventListener("playing", reportAudio);
      player.current = null;
      posterLoader?.cancel();
      setPosterBusy(false);
      el.destroy();
      el.removeEventListener(LIVE_STATUS_EVENT, listener);
    };
  }, [cameraId, kind, poster, visible]);

  useEffect(() => {
    const video = player.current?.video;
    if (!video) return;
    video.muted = muted;
    if (muted) return;
    video.play().catch((error: unknown) => {
      if (!(error instanceof Error) || error.name !== "NotAllowedError") return;
      // Sound needs a user gesture this browser has not granted yet: keep the picture going.
      video.muted = true;
      video.play().catch(() => undefined);
      onRefusedRef.current?.();
    });
  }, [muted]);

  if (!visible) {
    return (
      <div className={[styles["root"], className].filter(Boolean).join(" ")}>
        {stillUrl && <img className={styles["still"]} src={stillUrl} alt="" />}
      </div>
    );
  }

  return (
    <div className={[styles["root"], className].filter(Boolean).join(" ")}>
      <div ref={host} className={styles["host"]} />
      {status.state !== "playing" && (
        <div className={styles["overlay"]} role="status">
          {statusText(posterBusy && status.state === "loading" ? BUSY_STATUS : status)}
        </div>
      )}
      {status.state === "playing" && (
        <span className={styles["via"]} title="Transport">
          {status.via === "webrtc" ? "WebRTC" : "MSE"}
        </span>
      )}
    </div>
  );
}

const BUSY_STATUS: LiveStatus = { state: "busy", message: "camera busy" };

export function statusText(status: LiveStatus): string {
  switch (status.state) {
    case "idle":
      return "";
    case "loading":
      return "Connecting…";
    case "playing":
      return "";
    case "talking":
      return "Talking";
    case "busy":
      return "Busy (talk-back), retrying…";
    case "error":
      return `No video: ${status.message}`;
  }
}

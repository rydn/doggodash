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
}

/** Live view of one camera stream: WebRTC first, MSE as the automatic fallback. */
export function LivePlayer({
  cameraId,
  kind,
  muted,
  poster,
  className,
  onStatus,
}: LivePlayerProps) {
  const host = useRef<HTMLDivElement>(null);
  const player = useRef<DdLive | null>(null);
  const [status, setStatus] = useState<LiveStatus>({ state: "idle" });
  /** The poster snapshot was refused with 409 camera_busy (no cached frame while talking). */
  const [posterBusy, setPosterBusy] = useState(false);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  useEffect(() => {
    const container = host.current;
    if (!container) return;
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
    if (el.video) el.video.muted = mutedRef.current;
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
      player.current = null;
      posterLoader?.cancel();
      setPosterBusy(false);
      el.destroy();
      el.removeEventListener(LIVE_STATUS_EVENT, listener);
    };
  }, [cameraId, kind, poster]);

  useEffect(() => {
    const video = player.current?.video;
    if (!video) return;
    video.muted = muted;
    if (!muted) video.play().catch(() => undefined);
  }, [muted]);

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

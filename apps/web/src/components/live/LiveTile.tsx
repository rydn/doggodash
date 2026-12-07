// One camera's live tile (Live page and Home): header, the sub stream (the video area links to the
// camera page), and a control bar beside the link with unmute and full screen. Only tiles on
// screen stream; at most one tile in the app plays sound (audio-focus.ts).
import type { CameraSummary } from "@doggodash/shared/api";
import { Link } from "@tanstack/react-router";
import { type RefObject, useEffect, useRef, useState } from "react";
import { StatusBadge } from "../StatusBadge.js";
import { cx, IconButton, useToast } from "../ui/index.js";
import { useAudioFocus } from "./audio-focus.js";
import { LivePlayer } from "./LivePlayer.js";
import styles from "./LiveTile.module.css";

export interface LiveTileProps {
  camera: CameraSummary;
  className?: string;
}

/** Margin around the viewport inside which a tile counts as on screen. */
export const TILE_ROOT_MARGIN = "100px";

/** True while the element is on screen; always true without IntersectionObserver. */
export function useOnScreen(ref: RefObject<Element | null>): boolean {
  const [onScreen, setOnScreen] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setOnScreen(entry.isIntersecting);
      },
      { rootMargin: TILE_ROOT_MARGIN },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return onScreen;
}

function canFullscreen(): boolean {
  return typeof document !== "undefined" && document.fullscreenEnabled === true;
}

export function LiveTile({ camera, className }: LiveTileProps) {
  const stage = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(stage);
  const [unmuted, setUnmuted] = useAudioFocus(camera.id);
  const [hasAudio, setHasAudio] = useState(true);
  const toast = useToast();

  useEffect(() => {
    if (!onScreen) setUnmuted(false);
  }, [onScreen, setUnmuted]);

  const fullscreen = () => {
    const el = stage.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void el.requestFullscreen().catch(() => undefined);
  };

  return (
    <article className={cx(styles["tile"], className)} aria-label={camera.name}>
      <header className={styles["header"]}>
        <Link to="/camera/$cameraId" params={{ cameraId: camera.id }} className={styles["name"]}>
          {camera.name}
        </Link>
        <StatusBadge camera={camera} />
      </header>
      {camera.enabled ? (
        <div ref={stage} className={styles["stage"]}>
          <Link
            to="/camera/$cameraId"
            params={{ cameraId: camera.id }}
            aria-label={`Open ${camera.name}`}
            className={styles["video"]}
          >
            <LivePlayer
              cameraId={camera.id}
              kind="sub"
              muted={!unmuted}
              poster
              visible={onScreen}
              onAudioAvailable={setHasAudio}
              onUnmuteRefused={() => {
                setUnmuted(false);
                toast.show({ message: "Tap again to play sound" });
              }}
            />
          </Link>
          <div className={styles["controls"]}>
            <IconButton
              icon={unmuted ? "volume" : "volume-off"}
              label={unmuted ? `Mute ${camera.name}` : `Unmute ${camera.name}`}
              pressed={unmuted}
              disabled={!hasAudio}
              {...(hasAudio ? {} : { title: "No audio from this camera" })}
              className={styles["control"]}
              onClick={() => setUnmuted(!unmuted)}
            />
            {canFullscreen() && (
              <IconButton
                icon="fullscreen"
                label={`Full screen ${camera.name}`}
                className={styles["control"]}
                onClick={fullscreen}
              />
            )}
          </div>
        </div>
      ) : (
        <div className={styles["disabled"]}>Camera disabled</div>
      )}
    </article>
  );
}

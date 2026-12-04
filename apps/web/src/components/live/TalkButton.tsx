import { apiPath, apiRoutes, TALK_SESSION_MAX_MS } from "@doggodash/shared/api";
import { useEffect, useRef, useState } from "react";
import { createDdLive, type DdLive, LIVE_STATUS_EVENT, type LiveStatus } from "./dd-live.js";
import styles from "./Talk.module.css";
import { currentTalkAvailability, talkBusyText } from "./talk.js";

/**
 * Hold to talk: opens a microphone-only WebRTC session to the camera speaker through the server's
 * talk proxy, closed on release (and after TALK_SESSION_MAX_MS at the latest).
 */
export function TalkButton({ cameraId, configured }: { cameraId: string; configured: boolean }) {
  const availability = currentTalkAvailability(configured);
  const session = useRef<DdLive | null>(null);
  const limit = useRef<number | null>(null);
  const [status, setStatus] = useState<LiveStatus>({ state: "idle" });
  /** Why the last attempt was refused (camera busy); cleared on the next press. */
  const [busy, setBusy] = useState<string | null>(null);

  const stop = () => {
    if (limit.current !== null) window.clearTimeout(limit.current);
    limit.current = null;
    const el = session.current;
    session.current = null;
    el?.destroy();
    setStatus({ state: "idle" });
  };

  const start = () => {
    if (!availability.enabled || session.current) return;
    setBusy(null);
    const el = createDdLive();
    el.mode = "webrtc";
    el.media = "microphone";
    el.hidden = true;
    el.addEventListener(LIVE_STATUS_EVENT, (ev) => {
      const next = (ev as CustomEvent<LiveStatus>).detail;
      if (next.state === "busy") {
        // No talking while the camera is busy: give up this press and say why.
        if (session.current === el) stop();
        setBusy(talkBusyText(next.message));
        return;
      }
      setStatus(next);
    });
    document.body.appendChild(el);
    el.src = apiPath(apiRoutes.live.talkWs.path, { cameraId });
    session.current = el;
    limit.current = window.setTimeout(stop, TALK_SESSION_MAX_MS);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: stop only touches refs
  useEffect(() => stop, [cameraId]);

  const active = status.state !== "idle";
  return (
    <div className={styles["talk"]}>
      <button
        type="button"
        className={active ? styles["active"] : undefined}
        disabled={!availability.enabled}
        aria-pressed={active}
        onPointerDown={(ev) => {
          if (ev.button !== 0) return;
          ev.currentTarget.setPointerCapture(ev.pointerId);
          start();
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        onLostPointerCapture={stop}
        onKeyDown={(ev) => {
          if ((ev.key === " " || ev.key === "Enter") && !ev.repeat) start();
        }}
        onKeyUp={(ev) => {
          if (ev.key === " " || ev.key === "Enter") stop();
        }}
      >
        {status.state === "talking"
          ? "Talking… release to stop"
          : active
            ? "Connecting…"
            : "Hold to talk"}
      </button>
      {!availability.enabled && <p className={styles["reason"]}>{availability.reason}</p>}
      {availability.enabled && (
        <p className={styles["reason"]}>
          While talking, other viewers of this camera's sub stream may pause.
        </p>
      )}
      {status.state === "error" && <p className={styles["error"]}>{status.message}</p>}
      {busy && (
        <p className={styles["error"]} role="alert">
          {busy}
        </p>
      )}
    </div>
  );
}

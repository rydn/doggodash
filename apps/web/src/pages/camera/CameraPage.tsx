import type { PoseLogEntry, Preset } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { errorMessage } from "../../api/client.js";
import { cameraQuery, poseLogQuery, ptzStateQuery } from "../../api/queries.js";
import { LivePlayer } from "../../components/live/LivePlayer.js";
import { TalkButton } from "../../components/live/TalkButton.js";
import { PtzPanel } from "../../components/ptz/PtzPanel.js";
import { StatusBadge } from "../../components/StatusBadge.js";
import styles from "./Camera.module.css";

/** One camera: main stream with audio, PTZ, presets, push-to-talk and the recent pose log. */
export function CameraPage({ cameraId }: { cameraId: string }) {
  const camera = useQuery(cameraQuery(cameraId));
  const [muted, setMuted] = useState(true);

  if (camera.isPending) return <p className={styles["message"]}>Loading camera…</p>;
  if (camera.isError) {
    return (
      <p className={styles["message"]} role="alert">
        Could not load camera: {errorMessage(camera.error)}
      </p>
    );
  }
  const cam = camera.data;

  return (
    <div className={styles["layout"]}>
      <section className={styles["video"]}>
        <header className={styles["header"]}>
          <h1>{cam.name}</h1>
          <StatusBadge camera={cam} />
          <span className={styles["spacer"]} />
          <Link to="/timeline/$cameraId" params={{ cameraId }}>
            Recordings
          </Link>
        </header>
        {cam.enabled ? (
          <>
            <LivePlayer cameraId={cameraId} kind="main" muted={muted} />
            <div className={styles["videoBar"]}>
              <button type="button" onClick={() => setMuted((m) => !m)} aria-pressed={!muted}>
                {muted ? "Unmute" : "Mute"}
              </button>
            </div>
          </>
        ) : (
          <p className={styles["message"]}>This camera is disabled.</p>
        )}
      </section>
      <aside className={styles["side"]}>
        {cam.enabled && cam.ptz.available && <PtzPanel cameraId={cameraId} />}
        {cam.enabled && (
          <section aria-label="Push to talk">
            <h3>Talk</h3>
            <TalkButton cameraId={cameraId} configured={cam.talkback.available} />
          </section>
        )}
        {cam.ptz.available && <PoseLog cameraId={cameraId} />}
      </aside>
    </div>
  );
}

const EVENT_LABELS: Record<PoseLogEntry["event"], string> = {
  startup: "Startup",
  move_start: "Move started",
  move_end: "Move ended",
  goto_preset: "Go to preset",
  external_move: "Moved outside DoggoDash",
};

export function describePose(entry: PoseLogEntry, presets: readonly Preset[]): string {
  const parts = [EVENT_LABELS[entry.event]];
  const preset = entry.presetId === null ? undefined : presets.find((p) => p.id === entry.presetId);
  if (preset) parts.push(`at "${preset.name}"`);
  else if (entry.position) {
    parts.push(`pan ${entry.position.pan.toFixed(2)} tilt ${entry.position.tilt.toFixed(2)}`);
  }
  return parts.join(" ");
}

function PoseLog({ cameraId }: { cameraId: string }) {
  const log = useQuery(poseLogQuery(cameraId));
  const ptz = useQuery(ptzStateQuery(cameraId));
  const presets = ptz.data?.presets ?? [];
  return (
    <section aria-label="Recent movements">
      <h3>Recent movements</h3>
      {log.isError && <p className={styles["message"]}>{errorMessage(log.error)}</p>}
      {log.data?.length === 0 && <p className={styles["message"]}>Nothing yet.</p>}
      <ol className={styles["poseLog"]}>
        {log.data?.map((entry) => (
          <li key={entry.id}>
            <time dateTime={new Date(entry.tsMs).toISOString()}>
              {new Date(entry.tsMs).toLocaleString()}
            </time>
            <span>{describePose(entry, presets)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

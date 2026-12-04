import type { CameraSummary } from "@doggodash/shared/api";
import styles from "./StatusBadge.module.css";

export type BadgeTone = "ok" | "warn" | "bad" | "muted";

/** One badge for a camera: offline beats degraded beats recording beats plain status. */
export function cameraBadge(camera: CameraSummary): { label: string; tone: BadgeTone } {
  if (!camera.enabled) return { label: "Disabled", tone: "muted" };
  if (camera.status.state === "offline") return { label: "Offline", tone: "bad" };
  switch (camera.recording.state) {
    case "degraded":
      return { label: "Degraded", tone: "warn" };
    case "recording":
      return { label: "Recording", tone: "ok" };
    case "error":
      return { label: "Recorder error", tone: "bad" };
    case "backoff":
      return { label: "Recorder retrying", tone: "warn" };
    case "starting":
      return { label: "Starting", tone: "muted" };
    case "stopped":
      break;
  }
  return camera.status.state === "online"
    ? { label: "Online", tone: "ok" }
    : { label: "Unknown", tone: "muted" };
}

export function StatusBadge({ camera }: { camera: CameraSummary }) {
  const { label, tone } = cameraBadge(camera);
  return <span className={`${styles["badge"]} ${styles[tone]}`}>{label}</span>;
}

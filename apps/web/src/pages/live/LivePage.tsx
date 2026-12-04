import type { CameraSummary } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { errorMessage } from "../../api/client.js";
import { camerasQuery } from "../../api/queries.js";
import { LivePlayer } from "../../components/live/LivePlayer.js";
import { StatusBadge } from "../../components/StatusBadge.js";
import styles from "./Live.module.css";

/** Cameras in display order: sort_order, then name. */
export function sortCameras(cameras: readonly CameraSummary[]): CameraSummary[] {
  return [...cameras].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
}

/** Live grid: every camera's sub stream, muted. Tiles stop when the tab is hidden. */
export function LivePage() {
  const cameras = useQuery(camerasQuery());

  if (cameras.isPending) return <p className={styles["message"]}>Loading cameras…</p>;
  if (cameras.isError) {
    return (
      <p className={styles["message"]} role="alert">
        Could not load cameras: {errorMessage(cameras.error)}
      </p>
    );
  }
  if (cameras.data.length === 0) {
    return <p className={styles["message"]}>No cameras are configured.</p>;
  }

  return (
    <div className={styles["grid"]}>
      {sortCameras(cameras.data).map((camera) => (
        <LiveTile key={camera.id} camera={camera} />
      ))}
    </div>
  );
}

function LiveTile({ camera }: { camera: CameraSummary }) {
  return (
    <article className={styles["tile"]} aria-label={camera.name}>
      <header className={styles["tileHeader"]}>
        <Link to="/camera/$cameraId" params={{ cameraId: camera.id }} className={styles["name"]}>
          {camera.name}
        </Link>
        <StatusBadge camera={camera} />
      </header>
      {camera.enabled ? (
        <Link
          to="/camera/$cameraId"
          params={{ cameraId: camera.id }}
          aria-label={`Open ${camera.name}`}
        >
          <LivePlayer cameraId={camera.id} kind="sub" muted poster />
        </Link>
      ) : (
        <div className={styles["disabled"]}>Camera disabled</div>
      )}
    </article>
  );
}

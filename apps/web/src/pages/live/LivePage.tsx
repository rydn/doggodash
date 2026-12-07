import type { CameraSummary } from "@doggodash/shared/api";
import { useQuery } from "@tanstack/react-query";
import { errorMessage } from "../../api/client.js";
import { camerasQuery } from "../../api/queries.js";
import { LiveTile } from "../../components/live/LiveTile.js";
import styles from "./Live.module.css";

/** Cameras in display order: sort_order, then name. */
export function sortCameras(cameras: readonly CameraSummary[]): CameraSummary[] {
  return [...cameras].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
}

/**
 * Live grid: every camera's sub stream, muted until one tile is unmuted (one at a time). Tiles
 * stream only while on screen and stop when the tab is hidden.
 */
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
      <h1 className={styles["title"]}>Live</h1>
      {sortCameras(cameras.data).map((camera) => (
        <LiveTile key={camera.id} camera={camera} />
      ))}
    </div>
  );
}

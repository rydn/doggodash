// The home page's cameras: a scroll-snap row of live tiles on phones, a grid on tablets and up.
// LiveTile streams only while on screen and owns the unmute / full screen controls.
import type { CameraSummary } from "@doggodash/shared/api";
import { Link } from "@tanstack/react-router";
import { LiveTile } from "../../components/live/LiveTile.js";
import { cx, EmptyState, Skeleton } from "../../components/ui/index.js";
import { sortCameras } from "../live/LivePage.js";
import styles from "./Home.module.css";

export interface CameraStripProps {
  cameras: readonly CameraSummary[] | undefined;
  loading: boolean;
}

export function CameraStrip({ cameras, loading }: CameraStripProps) {
  return (
    <section className={styles["cameras"]} aria-labelledby="home-cameras-title">
      <header className={styles["sectionHeader"]}>
        <h2 id="home-cameras-title">Cameras</h2>
        <Link to="/live" className={styles["headerLink"]}>
          All live
        </Link>
      </header>
      {loading ? (
        <div className={styles["cameraRow"]}>
          <Skeleton variant="tile" className={cx(styles["cameraItem"])} />
          <Skeleton variant="tile" className={cx(styles["cameraItem"])} />
        </div>
      ) : !cameras || cameras.length === 0 ? (
        <EmptyState icon="camera" title="No cameras yet" />
      ) : (
        <ul className={styles["cameraRow"]}>
          {sortCameras(cameras).map((camera) => (
            <li key={camera.id} className={styles["cameraItem"]}>
              <LiveTile camera={camera} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

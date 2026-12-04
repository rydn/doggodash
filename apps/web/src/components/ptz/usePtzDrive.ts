import { useEffect, useMemo } from "react";
import { errorMessage } from "../../api/client.js";
import { ptzApi } from "../../api/queries.js";
import { PtzDrive } from "./ptz-drive.js";

/** One PtzDrive per camera; released on unmount, window blur and when the tab is hidden. */
export function usePtzDrive(cameraId: string, onError: (message: string) => void): PtzDrive {
  const drive = useMemo(
    () =>
      new PtzDrive({
        move: (v) => ptzApi.move(cameraId, v),
        stop: () => ptzApi.stop(cameraId),
        setInterval: (fn, ms) => window.setInterval(fn, ms),
        clearInterval: (handle) => window.clearInterval(handle as number),
        now: () => performance.now(),
        onError: (e) => onError(errorMessage(e)),
      }),
    [cameraId, onError],
  );

  useEffect(() => {
    const release = () => drive.release();
    const onVisibility = () => {
      if (document.hidden) drive.release();
    };
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", onVisibility);
      drive.release();
    };
  }, [drive]);

  return drive;
}

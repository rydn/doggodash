// Single audio focus for live tiles: at most one camera in the app plays sound. Unmuting a tile
// takes the focus (muting every other tile); a tile that unmounts while it holds the focus
// releases it, so leaving the page mutes it.
import { useCallback, useEffect, useSyncExternalStore } from "react";

let focused: string | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getFocus(): string | null {
  return focused;
}

/** The camera that currently plays sound, if any. */
export function audioFocus(): string | null {
  return focused;
}

export function setAudioFocus(cameraId: string | null): void {
  if (focused === cameraId) return;
  focused = cameraId;
  for (const l of listeners) l();
}

/** Give up the focus only if this camera holds it. */
export function releaseAudioFocus(cameraId: string): void {
  if (focused === cameraId) setAudioFocus(null);
}

/** [unmuted, setUnmuted] for one camera's live tile. */
export function useAudioFocus(cameraId: string): [boolean, (unmuted: boolean) => void] {
  const current = useSyncExternalStore(subscribe, getFocus, getFocus);
  useEffect(() => () => releaseAudioFocus(cameraId), [cameraId]);
  const set = useCallback(
    (unmuted: boolean) => (unmuted ? setAudioFocus(cameraId) : releaseAudioFocus(cameraId)),
    [cameraId],
  );
  return [current === cameraId, set];
}

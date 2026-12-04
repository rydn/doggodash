import { statSync } from "node:fs";
import { dirname } from "node:path";

export const VOLUME_MISSING = "recordings volume missing";

/**
 * True when `path` is a mount point: it exists, is a directory and lives on another device than
 * its parent. An unmounted /Volumes/X is either gone or a plain directory on the internal disk.
 */
export function isMountPoint(path: string): boolean {
  try {
    const self = statSync(path);
    if (!self.isDirectory()) return false;
    const parentPath = dirname(path);
    if (parentPath === path) return true;
    return statSync(parentPath).dev !== self.dev;
  } catch {
    return false;
  }
}

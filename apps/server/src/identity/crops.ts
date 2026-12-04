// Crop JPEGs written by the daemon under <data>/analytics/crops (design-4/6). The routes never take
// a path from the request: the relative path comes from the track_embeddings row, must match the
// daemon's pattern (<camera>/<YYYY-MM-DD>/<uuid>.jpg) and must resolve, symlinks followed, to a
// regular file strictly inside the crops dir.
import { realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { CROP_PATH_PATTERN } from "@doggodash/shared";

/** The stored crop path is one the daemon writes (no "..", no absolute path, no odd names). */
export function validCropPath(rel: string | null): rel is string {
  return rel !== null && CROP_PATH_PATTERN.test(rel);
}

/**
 * The absolute path of a crop file, or null when `rel` is not a daemon crop path, the file is
 * missing or not a regular file, or it resolves (through a symlink) outside the crops dir.
 */
export function cropFile(cropsDir: string, rel: string | null): string | null {
  if (!validCropPath(rel)) return null;
  try {
    const root = realpathSync(resolve(cropsDir));
    const abs = realpathSync(resolve(root, rel));
    if (!abs.startsWith(root + sep)) return null;
    return statSync(abs).isFile() ? abs : null;
  } catch {
    return null;
  }
}

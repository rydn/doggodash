import { isAbsolute, normalize, relative, resolve, sep } from "node:path";

/**
 * Absolute path of a recording from its database row (path relative to the recordings dir), or
 * null when the stored path would leave the recordings dir. Request input never reaches this:
 * routes look rows up by numeric id only.
 */
export function recordingFile(recordingsDir: string, relPath: string): string | null {
  if (relPath === "" || relPath.includes("\0") || isAbsolute(relPath)) return null;
  const root = resolve(recordingsDir);
  const file = resolve(root, normalize(relPath));
  const rel = relative(root, file);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return file;
}

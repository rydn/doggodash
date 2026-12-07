import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { type CameraConfig, configSecrets, NTFY_TOKEN_ENV, redact } from "@doggodash/shared";

/**
 * Every secret value the server knows: camera passwords, talkback hashes, RTSP usernames and the
 * ntfy token. Not secret themselves, but kept out of logs because the repo and logs may be shared.
 */
export function collectSecrets(
  cameras: CameraConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const values = [...configSecrets(cameras), ...cameras.cameras.map((cam) => cam.rtsp.username)];
  const token = env[NTFY_TOKEN_ENV];
  if (token) values.push(token);
  return values;
}

/** Shorter values are only masked inside URL userinfo, not wherever they occur. */
export const MIN_SECRET_LENGTH = 6;

/**
 * The live secret list. The logger and every supervisor hold a reference and call redact() on
 * each line, so secrets set after they were created (config loads after the logger) still apply.
 */
export class Secrets {
  #values: readonly string[] = [];

  constructor(values: Iterable<string> = []) {
    this.set(values);
  }

  /**
   * Replace the list. Values shorter than MIN_SECRET_LENGTH are not masked as literals: masking
   * "dev" everywhere shreds every log line (config/server.***.yaml) and protects nothing. They
   * are still masked where they appear as URL credentials (redact's userinfo pattern).
   */
  set(values: Iterable<string>): void {
    this.#values = [...new Set([...values].filter((v) => v.length >= MIN_SECRET_LENGTH))];
  }

  /** Add values to the list. */
  add(...values: string[]): void {
    this.set([...this.#values, ...values]);
  }

  get values(): readonly string[] {
    return this.#values;
  }

  /** Mask every known secret plus URL credentials and password-like query parameters. */
  redact(text: string): string {
    return redact(text, this.#values);
  }
}

/** Mode of a secret file (the Gemini API key): owner read and write only. */
export const SECRET_FILE_MODE = 0o600;
/** Mode of the directory that holds secret files. */
export const SECRET_DIR_MODE = 0o700;
/** Longest secret file read (a key is a few dozen bytes). */
const SECRET_FILE_MAX_BYTES = 4096;

/**
 * What a secret file holds: missing, refused because group or others can read it (like the
 * cameras file), unreadable, or its value (trimmed). Never the value in any other case.
 */
export type SecretFileRead =
  | { kind: "missing" }
  | { kind: "bad_mode" }
  | { kind: "unreadable" }
  | { kind: "ok"; value: string };

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

export function readSecretFile(path: string): SecretFileRead {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch (err) {
    return isMissing(err) ? { kind: "missing" } : { kind: "unreadable" };
  }
  if (!st.isFile() || st.size > SECRET_FILE_MAX_BYTES) return { kind: "unreadable" };
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) return { kind: "bad_mode" };
  try {
    const value = readFileSync(path, "utf8").trim();
    return value.length > 0 ? { kind: "ok", value } : { kind: "missing" };
  } catch (err) {
    return isMissing(err) ? { kind: "missing" } : { kind: "unreadable" };
  }
}

/**
 * Write a secret file atomically: a temp file created 0600 next to it (exclusive, never
 * following a link), synced, then renamed over the target. Its directory is created 0700.
 */
export function writeSecretFile(path: string, value: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: SECRET_DIR_MODE });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", SECRET_FILE_MODE);
    writeSync(fd, `${value}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw err;
  }
  try {
    const dirFd = openSync(dir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best effort (not supported everywhere).
  }
}

/** Remove a secret file; true when one was there. */
export function removeSecretFile(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

/**
 * One secret file (the Gemini API key), re-read when it changes (cached by size, mtime and
 * inode) so removing it takes effect at the next call. Every value read or written is added to
 * Secrets, so log lines never carry it. The value is only handed to the code that sends it.
 */
export class SecretFile {
  readonly path: string;
  readonly #secrets: Secrets;
  #cache: { stamp: string; read: SecretFileRead } | null = null;

  constructor(path: string, secrets: Secrets) {
    this.path = path;
    this.#secrets = secrets;
  }

  #stamp(): string | null {
    try {
      const st = statSync(this.path);
      return `${st.size}:${st.mtimeMs}:${st.ino}:${st.mode}`;
    } catch {
      return null;
    }
  }

  /** The current state (re-read when the file changed). */
  read(): SecretFileRead {
    const stamp = this.#stamp();
    if (stamp === null) {
      this.#cache = null;
      return { kind: "missing" };
    }
    if (this.#cache?.stamp === stamp) return this.#cache.read;
    const read = readSecretFile(this.path);
    if (read.kind === "ok") this.#secrets.add(read.value);
    this.#cache = { stamp, read };
    return read;
  }

  /** The value, or null when the file is missing, refused or unreadable. */
  value(): string | null {
    const read = this.read();
    return read.kind === "ok" ? read.value : null;
  }

  isSet(): boolean {
    return this.read().kind === "ok";
  }

  write(value: string): void {
    this.#secrets.add(value);
    writeSecretFile(this.path, value);
    this.#cache = null;
  }

  remove(): boolean {
    this.#cache = null;
    return removeSecretFile(this.path);
  }
}

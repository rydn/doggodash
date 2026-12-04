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

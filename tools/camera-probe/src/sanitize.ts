// Scrubbing for anything that leaves the process: log lines and fixture files.

import { redact } from "@doggodash/shared";

export const HOST_PLACEHOLDER = "camera-host";
const MASKED_KEYS = new Set(["serialNumber", "hardwareId", "macAddress", "MACAddress"]);
const FIRMWARE_KEYS = new Set(["firmwareVersion", "FirmwareVersion"]);

/**
 * Reduce a firmware string such as "1.4.1 Build <date> Rel.<n>" to "major.minor.x" ("1.4.x").
 * The repo is public, and exact build strings are not committed.
 */
export function coarseFirmware(version: string): string {
  const m = /(\d+)\.(\d+)/.exec(version);
  return m ? `${m[1]}.${m[2]}.x` : "<redacted>";
}

export interface Scrubber {
  /** Mask credentials (URL userinfo, configured passwords/hashes, password= params). */
  text(s: string): string;
  /** Credentials masked, plus camera hosts and device identifiers, for committed fixtures. */
  fixture(value: unknown): string;
}

/**
 * secrets: every configured password/hash. hosts: camera hosts to replace with a placeholder in
 * fixtures (the design requires fixtures with credentials and IPs scrubbed).
 */
export function makeScrubber(secrets: readonly string[], hosts: readonly string[] = []): Scrubber {
  const text = (s: string) => redact(s, secrets);
  const sortedHosts = [...new Set(hosts)].filter(Boolean).sort((a, b) => b.length - a.length);
  return {
    text,
    fixture(value) {
      const json = JSON.stringify(
        value,
        (key, v: unknown) => {
          // XML parsers turn all-digit serials into numbers, so mask both.
          if (MASKED_KEYS.has(key) && (typeof v === "string" || typeof v === "number")) {
            return "<redacted>";
          }
          if (FIRMWARE_KEYS.has(key) && typeof v === "string") return coarseFirmware(v);
          return v;
        },
        2,
      );
      // Secrets containing quotes or backslashes appear JSON-escaped in the serialised text, so
      // mask those escaped forms too.
      const escaped = secrets.map((x) => JSON.stringify(x).slice(1, -1));
      let out = redact(json, [...secrets, ...escaped]);
      for (const host of sortedHosts) out = out.replaceAll(host, HOST_PLACEHOLDER);
      return `${out}\n`;
    },
  };
}

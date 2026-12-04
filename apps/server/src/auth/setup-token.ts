import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SETUP_TOKEN_FILE = "setup-token";
export const SETUP_TOKEN_LENGTH = 24;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function setupTokenPath(runDir: string): string {
  return join(runDir, SETUP_TOKEN_FILE);
}

/** 24 random characters [A-Za-z0-9] (~143 bits) from the CSPRNG. */
export function generateSetupToken(): string {
  let token = "";
  for (let i = 0; i < SETUP_TOKEN_LENGTH; i++) token += ALPHABET[randomInt(ALPHABET.length)];
  return token;
}

/** Write the token readable by the owner only (0600), atomically (tmp + rename). */
export function writeSetupToken(file: string, token: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function removeSetupToken(file: string): void {
  rmSync(file, { force: true });
  rmSync(`${file}.tmp`, { force: true });
}

/** Constant-time comparison (both sides hashed, so lengths never leak). */
export function setupTokenMatches(expected: string, submitted: string): boolean {
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(submitted.trim()).digest();
  return timingSafeEqual(a, b);
}

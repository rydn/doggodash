// Test fixtures fetched at test time, never committed: a pinned URL and sha256 per file.
// The dog photo is public domain (Wikimedia Commons, see README.md); RF-DETR N detected it as a
// dog at 0.97 in phase 0. Offline, or on a hash mismatch, callers skip with the returned reason.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface PinnedFixture {
  url: string;
  sha256: string;
  /** File name under the fixtures dir. */
  name: string;
}

/** "Golden Retriever Dukedestiny01 drvd.jpg", 652x515 JPEG, public domain. */
export const DOG_PHOTO: PinnedFixture = {
  url: "https://upload.wikimedia.org/wikipedia/commons/b/bd/Golden_Retriever_Dukedestiny01_drvd.jpg",
  sha256: "74cd09d6d360041ff3763af1abcb0a809200a26f784e3baf81321c60b676eb31",
  name: "dog.jpg",
};

/** Default fixtures dir (gitignored): <repo>/.dev-data/fixtures. */
export const FIXTURES_DIR = join(REPO_ROOT, ".dev-data", "fixtures");

export type FixtureResult = { path: string; skip?: undefined } | { path?: undefined; skip: string };

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * The fixture's local path, downloading it first if it is missing or does not match its hash.
 * Never throws: `skip` says why the file is unavailable (offline, HTTP error, hash mismatch).
 */
export async function ensureFixture(
  fixture: PinnedFixture,
  options: { dir?: string; timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<FixtureResult> {
  const dir = options.dir ?? FIXTURES_DIR;
  const path = join(dir, fixture.name);
  if (existsSync(path) && sha256(readFileSync(path)) === fixture.sha256) return { path };
  const doFetch = options.fetch ?? fetch;
  let data: Buffer;
  try {
    const res = await doFetch(fixture.url, {
      headers: { "user-agent": "doggodash-fake-camera/0.1 (test fixture)" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { skip: `could not download ${fixture.name}: HTTP ${res.status} from ${fixture.url}` };
    }
    data = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    return {
      skip: `could not download ${fixture.name} (offline?): ${(err as Error).message}`,
    };
  }
  const got = sha256(data);
  if (got !== fixture.sha256) {
    return {
      skip: `${fixture.name} from ${fixture.url} has sha256 ${got}, expected ${fixture.sha256}`,
    };
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
  return { path };
}

/** The dog-walk scene's photo (DOG_PHOTO), fetched into the fixtures dir if needed. */
export function ensureDogPhoto(
  options: Parameters<typeof ensureFixture>[1] = {},
): Promise<FixtureResult> {
  return ensureFixture(DOG_PHOTO, options);
}

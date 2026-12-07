import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readSecretFile,
  removeSecretFile,
  SecretFile,
  Secrets,
  writeSecretFile,
} from "../src/secrets.js";
import { tempDir } from "./helpers.js";

describe("Secrets", () => {
  it("masks a short username inside URL userinfo but not elsewhere", () => {
    const secrets = new Secrets(["admin", "secret99"]);
    expect(secrets.redact("go2rtc: rtsp://admin:secret99@cam:554/stream1")).toBe(
      "go2rtc: rtsp://***:***@cam:554/stream1",
    );
    expect(secrets.redact("administrator ran admin task")).toBe("administrator ran admin task");
  });
});

describe("secret files", () => {
  let cleanup = () => {};
  afterEach(() => cleanup());

  function dir(): string {
    const t = tempDir("dd-secret-");
    cleanup = t.cleanup;
    return t.dir;
  }

  it("writes atomically with mode 0600 in a 0700 directory, and leaves no temp file", () => {
    const file = join(dir(), "secrets", "gemini-api-key");
    writeSecretFile(file, "test-key-not-real");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
    expect(readFileSync(file, "utf8")).toBe("test-key-not-real\n");
    writeSecretFile(file, "test-key-not-real-2");
    expect(readSecretFile(file)).toEqual({ kind: "ok", value: "test-key-not-real-2" });
    expect(readdirSync(join(file, ".."))).toEqual(["gemini-api-key"]);
  });

  it("refuses a file group or others can read, and reports missing or empty files", () => {
    const d = dir();
    const file = join(d, "key");
    expect(readSecretFile(file)).toEqual({ kind: "missing" });
    writeFileSync(file, "test-key-not-real\n", { mode: 0o644 });
    chmodSync(file, 0o644);
    expect(readSecretFile(file)).toEqual({ kind: "bad_mode" });
    chmodSync(file, 0o600);
    expect(readSecretFile(file)).toEqual({ kind: "ok", value: "test-key-not-real" });
    writeFileSync(file, "  \n");
    expect(readSecretFile(file)).toEqual({ kind: "missing" });
    expect(removeSecretFile(file)).toBe(true);
    expect(removeSecretFile(file)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it("SecretFile re-reads on change and adds every value to the redaction list", () => {
    const secrets = new Secrets();
    const key = new SecretFile(join(dir(), "secrets", "k"), secrets);
    expect(key.isSet()).toBe(false);
    key.write("test-key-not-real");
    expect(key.value()).toBe("test-key-not-real");
    expect(secrets.redact("sent test-key-not-real")).not.toContain("test-key-not-real");
    chmodSync(key.path, 0o640);
    expect(key.read().kind).toBe("bad_mode");
    expect(key.value()).toBeNull();
    expect(key.remove()).toBe(true);
    expect(key.isSet()).toBe(false);
  });
});

import { readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger, logFileMoved } from "../src/log.js";
import { Secrets } from "../src/secrets.js";
import { tempDir } from "./helpers.js";

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { lines, stream };
}

const waitFor = async (check: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("createLogger", () => {
  it("redacts secrets added after creation and sensitive fields", () => {
    const secrets = new Secrets();
    const { lines, stream } = capture();
    const { logger } = createLogger({ secrets, stream });
    secrets.set(["s3cret-pass"]);
    logger.info({ url: "rtsp://u:s3cret-pass@h/x" }, "connect with s3cret-pass");
    logger.info(
      { req: { headers: { cookie: "dd_session=abc" } }, body: { password: "pw-value" } },
      "req",
    );
    const out = lines.join("");
    expect(out).not.toContain("s3cret-pass");
    expect(out).not.toContain("dd_session=abc");
    expect(out).not.toContain("pw-value");
  });

  it("appends to DOGGODASH_LOG_FILE (0640) and reopens it after rotation", async () => {
    const { dir, cleanup } = tempDir();
    try {
      const file = join(dir, "logs", "server.log");
      const handle = createLogger({ secrets: new Secrets(), file, reopenCheckMs: 20 });
      handle.logger.info("first");
      await waitFor(() => {
        try {
          return readFileSync(file, "utf8").includes("first");
        } catch {
          return false;
        }
      });
      expect(statSync(file).mode & 0o777).toBe(0o640);
      renameSync(file, `${file}.0`);
      await waitFor(() => {
        try {
          statSync(file);
          return true;
        } catch {
          return false;
        }
      });
      handle.logger.info("second");
      await waitFor(() => readFileSync(file, "utf8").includes("second"));
      expect(readFileSync(`${file}.0`, "utf8")).not.toContain("second");
      handle.close();
    } finally {
      cleanup();
    }
  });

  it("detects a moved file", () => {
    expect(logFileMoved("/nonexistent/x.log", 0)).toBe(true);
    expect(logFileMoved("/nonexistent/x.log", -1)).toBe(false);
  });
});

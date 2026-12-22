import { closeSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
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

  it("logs to stdout (journald under systemd) with exactly the file logger's redaction", async () => {
    const { dir, cleanup } = tempDir();
    try {
      const secrets = new Secrets();
      const stdoutFile = join(dir, "stdout");
      const fd = openSync(stdoutFile, "w");
      const toStdout = createLogger({ secrets, stdoutFd: fd });
      const logFile = join(dir, "server.log");
      const toFile = createLogger({ secrets, file: logFile });
      // Loaded after the loggers, as in main.ts: camera passwords, then a Gemini key file.
      secrets.set(["cam-pass-123", "rtspuser1"]);
      secrets.add("AIzaFAKE-not-a-real-key-000");
      for (const { logger } of [toStdout, toFile]) {
        logger.info({ url: "rtsp://rtspuser1:cam-pass-123@192.0.2.10:554/h264" }, "camera");
        // A child line exactly as the supervisor logs it, here without its own redaction.
        logger.info(
          { child: "go2rtc", stream: "stderr" },
          "[rtsp] dial rtsp://other:pw-in-url-9@192.0.2.11/stream1 failed",
        );
        logger.warn({ child: "llama-server", stream: "stdout" }, "key=AIzaFAKE-not-a-real-key-000");
        logger.error({ err: new Error("open rtsp://x:cam-pass-123@h/ failed") }, "recorder failed");
        logger.info({ req: { headers: { authorization: "Bearer tk_abcdef123456" } } }, "req");
      }
      await waitFor(() => {
        try {
          return readFileSync(logFile, "utf8").includes('"msg":"req"');
        } catch {
          return false;
        }
      });
      toFile.close();
      toStdout.close();
      closeSync(fd);
      const stdout = readFileSync(stdoutFile, "utf8");
      for (const secret of [
        "cam-pass-123",
        "rtspuser1",
        "pw-in-url-9",
        "AIzaFAKE-not-a-real-key-000",
        "tk_abcdef123456",
      ]) {
        expect(stdout).not.toContain(secret);
      }
      // Same records apart from the timestamps.
      const normalise = (text: string) =>
        text
          .trim()
          .split("\n")
          .map((line) => {
            const { time: _time, ...rest } = JSON.parse(line) as Record<string, unknown>;
            return rest;
          });
      expect(normalise(stdout)).toHaveLength(5);
      expect(normalise(stdout)).toEqual(normalise(readFileSync(logFile, "utf8")));
    } finally {
      cleanup();
    }
  });

  it("detects a moved file", () => {
    expect(logFileMoved("/nonexistent/x.log", 0)).toBe(true);
    expect(logFileMoved("/nonexistent/x.log", -1)).toBe(false);
  });
});

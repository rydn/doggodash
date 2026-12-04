import { describe, expect, it } from "vitest";
import { configSecrets, parseCameraConfig, redact, rtspUrl } from "../src/index.js";

describe("redact", () => {
  it("masks URL userinfo user and password, however short", () => {
    expect(redact("open rtsp://admin:hunter2@192.0.2.10:554/stream1 failed")).toBe(
      "open rtsp://***:***@192.0.2.10:554/stream1 failed",
    );
  });

  it("masks short usernames in userinfo without shredding other text", () => {
    expect(redact("admin rtsp://admin:pw@h/x and administrator", ["admin"])).toContain(
      "rtsp://***:***@h/x",
    );
    expect(redact("user admin ok rtsp://admin:pw@h/x")).toBe("user admin ok rtsp://***:***@h/x");
  });

  it("masks a bare token in userinfo", () => {
    expect(redact("https://abc123@example.com/x")).toBe("https://***@example.com/x");
  });

  it("leaves URLs without credentials alone", () => {
    const text = "rtsp://192.0.2.10:554/stream1 and http://example.com/a?b=c";
    expect(redact(text)).toBe(text);
  });

  it("masks password-like query parameters", () => {
    expect(redact("GET /api?user=a&password=hunter2&x=1 tapo://x?pwd=abc")).toBe(
      "GET /api?user=a&password=***&x=1 tapo://x?pwd=***",
    );
  });

  it("masks plain and URL-encoded occurrences of configured secrets", () => {
    const secrets = ["s3cr3t p@ss", "deadbeef".repeat(4)];
    const text = `pw=s3cr3t p@ss enc=s3cr3t%20p%40ss hash ${"deadbeef".repeat(4)}`;
    expect(redact(text, secrets)).toBe("pw=*** enc=*** hash ***");
  });

  it("masks an unencoded password containing @ inside a URL whole", () => {
    expect(redact("rtsp://admin:p@ss@host/stream1", ["p@ss"])).toBe("rtsp://***:***@host/stream1");
  });

  it("ignores empty secrets", () => {
    expect(redact("abc", [""])).toBe("abc");
  });

  it("scrubs stderr from a failing ffprobe", () => {
    const config = parseCameraConfig(`
version: 1
cameras:
  - id: yard
    name: Yard
    host: 192.0.2.10
    rtsp: { username: viewer, password: "Tr1cky/Pass:word" }
    onvif: {}
`);
    const cam = config.cameras[0];
    if (!cam) throw new Error("no camera");
    const url = rtspUrl(cam, "main");
    const stderr = [
      `[rtsp @ 0x7f8] method DESCRIBE failed: 401 Unauthorized`,
      `${url}: Server returned 401 Unauthorized (authorization failed)`,
      `Input #0, rtsp, from '${url}':`,
      `debug: auth password=Tr1cky/Pass:word`,
    ].join("\n");
    const out = redact(stderr, configSecrets(config));
    expect(out).not.toContain("Tr1cky");
    expect(out).not.toContain("Tr1cky%2FPass%3Aword");
    expect(out).toContain("rtsp://***:***@192.0.2.10:554/stream1");
  });
});

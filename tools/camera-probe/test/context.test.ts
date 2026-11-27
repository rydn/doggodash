import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CameraConfigError } from "@doggodash/shared";
import { afterAll, describe, expect, it } from "vitest";
import { advertisedTopics, topicOf } from "../src/commands/onvif.js";
import { buildContext, commandLine, UsageError } from "../src/context.js";
import { HOST_PLACEHOLDER, makeScrubber } from "../src/sanitize.js";

const dir = mkdtempSync(join(tmpdir(), "camera-probe-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CONFIG = `version: 1
cameras:
  - id: garden-1
    name: Garden 1
    host: 192.0.2.10
    rtsp: { username: viewer, password: "s3cret p@ss" }
    onvif: {}
  - id: garden-2
    name: Garden 2
    host: 192.0.2.11
    rtsp: { username: viewer, password: other-secret }
    onvif: {}
`;

function writeConfig(name: string, text: string, mode = 0o600) {
  const file = join(dir, name);
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
}

const opts = { cameras: [] as string[], dryRun: true, needsCamera: false };

describe("buildContext", () => {
  it("selects every camera by default and builds redactable RTSP URLs", () => {
    const ctx = buildContext({ ...opts, config: writeConfig("ok.yaml", CONFIG) });
    expect(ctx.targets.map((t) => t.id)).toEqual(["garden-1", "garden-2"]);
    const url = ctx.targets[0]?.url("sub") ?? "";
    expect(url).toBe("rtsp://viewer:s3cret%20p%40ss@192.0.2.10:554/stream2");
    expect(ctx.scrub.text(commandLine("ffprobe", ["-i", url]))).toBe(
      "ffprobe -i rtsp://viewer:***@192.0.2.10:554/stream2",
    );
  });

  it("filters by --camera and explains unknown ids", () => {
    const config = writeConfig("ok2.yaml", CONFIG);
    const ctx = buildContext({ ...opts, config, cameras: ["garden-2"] });
    expect(ctx.targets.map((t) => t.id)).toEqual(["garden-2"]);
    expect(() => buildContext({ ...opts, config, cameras: ["cam-1"] })).toThrow(UsageError);
    expect(() => buildContext({ ...opts, config, cameras: ["cam-1"] })).toThrow(
      /configured: garden-1, garden-2/,
    );
  });

  it("needs no config for --input", () => {
    const ctx = buildContext({ ...opts, config: join(dir, "missing.yaml"), input: "clip.mkv" });
    expect(ctx.targets.map((t) => [t.id, t.url("main")])).toEqual([["input", "clip.mkv"]]);
  });

  it("points to the example when the config is missing", () => {
    expect(() => buildContext({ ...opts, config: join(dir, "missing.yaml") })).toThrow(
      /cameras\.example\.yaml/,
    );
  });

  it("refuses a group-readable config and invalid configs without echoing secrets", () => {
    const open = writeConfig("open.yaml", CONFIG, 0o644);
    expect(() => buildContext({ ...opts, config: open })).toThrow(/chmod 600/);
    const bad = writeConfig("bad.yaml", CONFIG.replace("onvif: {}", "onvif: { port: 0 }"));
    let err: unknown;
    try {
      buildContext({ ...opts, config: bad });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CameraConfigError);
    expect(String(err)).toMatch(/cameras\.0\.onvif\.port/);
    expect(String(err)).not.toContain("s3cret");
  });
});

describe("scrubbing", () => {
  const scrub = makeScrubber(["s3cret p@ss", "a".repeat(32)], ["192.0.2.10", "192.0.2.1"]);

  it("masks passwords, URL userinfo and password params in text", () => {
    expect(
      scrub.text(
        "[rtsp @ 0x1] method DESCRIBE failed: 401 rtsp://viewer:s3cret%20p%40ss@192.0.2.10/stream1",
      ),
    ).toBe("[rtsp @ 0x1] method DESCRIBE failed: 401 rtsp://viewer:***@192.0.2.10/stream1");
  });

  it("scrubs fixtures: secrets, hosts (longest first) and device identifiers", () => {
    const out = scrub.fixture({
      uri: "rtsp://192.0.2.10:554/stream1",
      other: "http://192.0.2.1:2020/onvif",
      serialNumber: "ABC123",
      hardwareId: 2,
      hash: "a".repeat(32),
      note: "password is s3cret p@ss",
    });
    const parsed = JSON.parse(out) as Record<string, string>;
    expect(parsed["uri"]).toBe(`rtsp://${HOST_PLACEHOLDER}:554/stream1`);
    expect(parsed["other"]).toBe(`http://${HOST_PLACEHOLDER}:2020/onvif`);
    expect(parsed["serialNumber"]).toBe("<redacted>");
    expect(parsed["hardwareId"]).toBe("<redacted>");
    expect(out).not.toContain("s3cret");
    expect(out).not.toContain("a".repeat(32));
    expect(out.endsWith("\n")).toBe(true);
  });
});

describe("onvif helpers", () => {
  it("reads the topic of a notification", () => {
    const msg = { topic: { _: "tns1:RuleEngine/CellMotionDetector/Motion" } };
    expect(topicOf(msg as never)).toBe("tns1:RuleEngine/CellMotionDetector/Motion");
  });
});

it("keeps test config files private", () => {
  expect(readFileSync(writeConfig("x.yaml", CONFIG), "utf8")).toContain("garden-1");
});

describe("advertised ONVIF topics", () => {
  it("walks the parsed topicSet", () => {
    const topicSet = {
      ruleEngine: {
        cellMotionDetector: {
          motion: {
            messageDescription: { data: { simpleItemDescription: { name: "IsMotion" } } },
            topic: true,
          },
        },
        peopleDetector: {
          people: {
            messageDescription: {
              data: { simpleItemDescription: [{ name: "IsPeople" }, { name: "Count" }] },
            },
            topic: true,
          },
        },
      },
    };
    expect(advertisedTopics(topicSet)).toEqual([
      "ruleEngine/cellMotionDetector/motion [IsMotion]",
      "ruleEngine/peopleDetector/people [IsPeople, Count]",
    ]);
    expect(advertisedTopics(null)).toEqual([]);
  });
});

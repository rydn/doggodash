import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CAMERA_CONFIG_ENV,
  CameraConfigError,
  configSecrets,
  loadCameraConfig,
  parseCameraConfig,
  resolveCameraConfigPath,
  rtspUrl,
} from "../src/index.js";

const EXAMPLE = readFileSync(
  new URL("../../../config/cameras.example.yaml", import.meta.url),
  "utf8",
);

const VALID = `
version: 1
cameras:
  - id: yard
    name: Yard
    host: cam-yard.lan
    rtsp: { username: viewer, password: "s3cr3t p@ss", main_path: stream1, sub_path: stream2 }
    onvif: {}
    talkback: { cloud_password_hash: ${"a".repeat(32)} }
`;

describe("parseCameraConfig", () => {
  it("accepts the committed example", () => {
    const config = parseCameraConfig(EXAMPLE);
    expect(config.cameras.map((c) => c.id)).toEqual(["living-room", "kitchen"]);
  });

  it("applies defaults", () => {
    const cam = parseCameraConfig(VALID).cameras[0];
    expect(cam?.rtsp.port).toBe(554);
    expect(cam?.onvif.port).toBe(2020);
  });

  it("rejects unknown keys", () => {
    expect(() => parseCameraConfig(`${VALID}\nextra: true\n`)).toThrow(/Unrecognized key/i);
  });

  it("rejects duplicate ids and bad slugs", () => {
    const dup = `${VALID}  - id: yard
    name: Yard 2
    host: 192.0.2.5
    rtsp: { username: u, password: p }
    onvif: {}
`;
    expect(() => parseCameraConfig(dup)).toThrow(/duplicate camera id "yard"/);
    expect(() => parseCameraConfig(VALID.replace("id: yard", "id: Yard"))).toThrow(
      /cameras\.0\.id/,
    );
  });

  it("rejects a plain cloud password in place of the hash", () => {
    const bad = VALID.replace("a".repeat(32), "MyCloudPassword");
    expect(() => parseCameraConfig(bad)).toThrow(/cloud_password_hash/);
  });

  it("rejects an invalid IPv4 host", () => {
    expect(() => parseCameraConfig(VALID.replace("cam-yard.lan", "300.1.1.1"))).toThrow(/host/);
  });

  it("never echoes values in errors", () => {
    const bad = VALID.replace("viewer", "''");
    let message = "";
    try {
      parseCameraConfig(bad);
    } catch (err) {
      message = String(err);
    }
    expect(message).toMatch(/rtsp\.username/);
    expect(message).not.toContain("s3cr3t");
  });

  it("reports YAML syntax errors without quoting the source", () => {
    const broken = 'version: 1\ncameras:\n  - password: "s3cr3t\n';
    expect(() => parseCameraConfig(broken)).toThrow(CameraConfigError);
    try {
      parseCameraConfig(broken);
    } catch (err) {
      expect(String(err)).not.toContain("s3cr3t");
    }
  });
});

describe("loadCameraConfig", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "doggodash-config-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env[CAMERA_CONFIG_ENV];
  });

  it("loads a 0600 file", () => {
    const file = join(dir, "cameras.local.yaml");
    writeFileSync(file, VALID, { mode: 0o600 });
    expect(loadCameraConfig(file).cameras[0]?.id).toBe("yard");
  });

  it.skipIf(process.platform === "win32")("refuses a file other users can read", () => {
    const file = join(dir, "cameras.local.yaml");
    writeFileSync(file, VALID);
    chmodSync(file, 0o644);
    expect(() => loadCameraConfig(file)).toThrow(/chmod 600/);
  });

  it("points to the example when the file is missing", () => {
    expect(() => loadCameraConfig(join(dir, "nope.yaml"))).toThrow(/cameras\.example\.yaml/);
  });

  it("honours the environment override", () => {
    process.env[CAMERA_CONFIG_ENV] = "/somewhere/cameras.yaml";
    expect(resolveCameraConfigPath()).toBe("/somewhere/cameras.yaml");
    expect(resolveCameraConfigPath("/explicit.yaml")).toBe("/explicit.yaml");
  });
});

describe("rtspUrl and configSecrets", () => {
  it("builds encoded stream URLs", () => {
    const cam = parseCameraConfig(VALID).cameras[0];
    if (!cam) throw new Error("no camera");
    expect(rtspUrl(cam, "main")).toBe("rtsp://viewer:s3cr3t%20p%40ss@cam-yard.lan:554/stream1");
    expect(rtspUrl(cam, "sub")).toBe("rtsp://viewer:s3cr3t%20p%40ss@cam-yard.lan:554/stream2");
  });

  it("lists passwords and hashes", () => {
    expect(configSecrets(parseCameraConfig(VALID))).toEqual(["s3cr3t p@ss", "a".repeat(32)]);
  });
});

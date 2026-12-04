import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { cameraOfStream, DEFAULT_PORTS, fakeCameras } from "../src/cameras.js";
import { buildGo2rtcConfig } from "../src/go2rtc-config.js";

describe("fake go2rtc config", () => {
  const cameras = fakeCameras();
  const out = buildGo2rtcConfig({
    cameras,
    ports: DEFAULT_PORTS,
    runDir: "/tmp/fake run",
    ffmpeg: "/opt/homebrew/bin/ffmpeg",
  });
  const config = parse(out.yaml) as Record<string, Record<string, unknown>>;

  it("listens on loopback only and disables WebRTC, SRTP and RTMP", () => {
    expect(config["api"]).toEqual({ listen: "127.0.0.1:11984" });
    expect(config["rtsp"]?.["listen"]).toBe("127.0.0.1:18555");
    expect(config["webrtc"]).toEqual({ listen: "", ice_servers: [] });
    expect(config["srtp"]).toEqual({ listen: "" });
    expect(config["rtmp"]).toEqual({ listen: "" });
  });

  it("has an exec source per stream publishing camera-shaped H.264 + A-law", () => {
    const streams = config["streams"] as Record<string, string>;
    expect(Object.keys(streams)).toEqual([
      "fake-1-main",
      "fake-1-sub",
      "fake-2-main",
      "fake-2-sub",
    ]);
    const main = streams["fake-1-main"] ?? "";
    expect(main.startsWith("exec:/opt/homebrew/bin/ffmpeg ")).toBe(true);
    expect(main).toContain(" -g 50 -keyint_min 50 ");
    expect(main).toContain(" -profile:v main -x264-params cabac=1 ");
    expect(main).toContain(" -c:a pcm_alaw -ar 8000 -ac 1 ");
    expect(main.endsWith(" -f rtsp {output}")).toBe(true);
    // A path with a space is quoted for go2rtc's argument splitter.
    expect(main).toContain('-/filter_complex "/tmp/fake run/fake-1-main.lavfi"');
  });

  it("writes one filter graph per stream with its size, pattern and tone", () => {
    const graph = out.files["/tmp/fake run/fake-2-main.lavfi"] ?? "";
    expect(graph).toMatch(/^testsrc=size=2880x1620:rate=20,/);
    expect(graph).toContain("sine=frequency=660:sample_rate=8000");
    expect(out.files["/tmp/fake run/fake-1-sub.lavfi"]).toMatch(/^testsrc2=size=640x360:rate=20,/);
    expect(Object.keys(out.files)).toHaveLength(4);
  });

  it("writes the bark scene's filter graph into every stream when audio is barks", () => {
    const barks = buildGo2rtcConfig({
      cameras: fakeCameras({ audio: "barks" }),
      ports: DEFAULT_PORTS,
      runDir: "/tmp/fake run",
      ffmpeg: "ffmpeg",
    });
    for (const graph of Object.values(barks.files)) {
      expect(graph).toContain("aevalsrc=");
      expect(graph).not.toContain("sine=");
    }
  });

  it("uses a 1280x720 main stream in light mode and maps streams to cameras", () => {
    const light = fakeCameras({ light: true });
    expect(light[0]?.main).toMatchObject({ width: 1280, height: 720 });
    expect(light[0]?.sub).toMatchObject({ width: 640, height: 360 });
    expect(cameraOfStream(cameras, "fake-2-sub")).toBe("fake-2");
    expect(cameraOfStream(cameras, "garden-1_main")).toBeUndefined();
    expect(cameras.map((c) => c.onvifPort)).toEqual([12020, 12021]);
  });
});

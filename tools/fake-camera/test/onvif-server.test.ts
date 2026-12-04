import { Onvif } from "onvif";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeCameras } from "../src/cameras.js";
import {
  attrOf,
  createOnvifHandler,
  type OnvifServer,
  parseDurationMs,
  parseOperation,
  startOnvifServer,
  textOf,
} from "../src/onvif-server.js";
import { PtzSimulator } from "../src/ptz-sim.js";

const [camera] = fakeCameras();
if (!camera) throw new Error("no fake camera defined");

describe("SOAP helpers", () => {
  it("finds the operation with a default or prefixed namespace", () => {
    const xml =
      '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl">' +
      "<s:Header><Security/></s:Header><s:Body><tptz:GotoPreset><tptz:ProfileToken>profile_1</tptz:ProfileToken>" +
      "<tptz:PresetToken>2</tptz:PresetToken></tptz:GotoPreset></s:Body></s:Envelope>";
    const op = parseOperation(xml);
    expect(op?.name).toBe("GotoPreset");
    expect(op?.namespace).toBe("http://www.onvif.org/ver20/ptz/wsdl");
    expect(textOf(op?.body ?? "", "PresetToken")).toBe("2");
    const selfClosing = parseOperation(
      '<Envelope><Body><GetProfiles xmlns="http://www.onvif.org/ver10/media/wsdl"/></Body></Envelope>',
    );
    expect(selfClosing).toEqual({
      name: "GetProfiles",
      namespace: "http://www.onvif.org/ver10/media/wsdl",
      body: "",
    });
  });

  it("reads attributes and ISO durations", () => {
    expect(attrOf('<Velocity><PanTilt xmlns="x" x="0.3" y="-1"/></Velocity>', "PanTilt", "y")).toBe(
      "-1",
    );
    expect(parseDurationMs("PT0.3S")).toBe(300);
    expect(parseDurationMs("PT1M5S")).toBe(65_000);
    expect(parseDurationMs("PT")).toBeUndefined();
    expect(parseDurationMs("bogus")).toBeUndefined();
  });

  it("hangs up on event subscriptions and faults on unknown operations", () => {
    const handle = createOnvifHandler({ camera, rtspPort: 18554, ptz: new PtzSimulator() });
    const pull = handle(
      '<Envelope><Body><CreatePullPointSubscription xmlns="http://www.onvif.org/ver10/events/wsdl"/></Body></Envelope>',
      "http://127.0.0.1:1",
    );
    expect(pull.kind).toBe("hangup");
    const unknown = handle(
      '<Envelope><Body><AbsoluteMove xmlns="http://www.onvif.org/ver20/ptz/wsdl"/></Body></Envelope>',
      "http://127.0.0.1:1",
    );
    expect(unknown.kind).toBe("fault");
    expect(unknown.kind === "fault" && unknown.xml).toContain("ter:ActionNotSupported");
  });
});

describe("fake ONVIF server with the onvif 1.1.1 client", () => {
  let clock = 1_800_000_000_000;
  let ptz: PtzSimulator;
  let server: OnvifServer;
  let offline = false;
  let device: Onvif;

  beforeEach(async () => {
    clock = 1_800_000_000_000;
    offline = false;
    ptz = new PtzSimulator({ now: () => clock });
    server = await startOnvifServer({
      camera,
      rtspPort: 18554,
      ptz,
      port: 0,
      now: () => clock,
      isOffline: () => offline,
    });
    device = new Onvif({
      hostname: "127.0.0.1",
      port: server.port,
      username: "dev",
      password: "dev",
      timeout: 2000,
    });
  });

  afterEach(async () => {
    await device.close().catch(() => {});
    await server.close();
  });

  it("connects and describes the camera like the C530WS", async () => {
    await device.connect();
    expect(server.calls.slice(0, 4)).toEqual([
      "GetSystemDateAndTime",
      "GetServices",
      expect.stringMatching(/GetProfiles|GetVideoSources/),
      expect.stringMatching(/GetProfiles|GetVideoSources/),
    ]);
    expect(device.profiles.map((p) => p.name)).toEqual(["mainStream", "minorStream"]);
    expect(device.activeMediaProfile?.profileToken).toBe("profile_1");
    expect(device.activeMediaProfile?.ptzConfigurationToken).toBe("PTZTOKEN");
    const info = await device.device.getDeviceInformation();
    expect(info.model).toBe("FakeCam C530WS");
    const uri = await device.media.getStreamUri({ profileToken: "profile_2", protocol: "RTSP" });
    expect(uri.uri).toBe("rtsp://127.0.0.1:18554/fake-1-sub");
  });

  it("moves, stops, reports UNKNOWN move status and handles presets", async () => {
    await device.connect();
    const profileToken = "profile_1";
    const start = await device.ptz.getStatus({ profileToken });
    expect(start.moveStatus).toEqual({ panTilt: "UNKNOWN" });
    expect(start.position?.panTilt).toEqual({ x: -0.329365, y: -0.53125 });

    await device.ptz.continuousMove({ profileToken, velocity: { x: 0.5, y: 0 } });
    clock += 1000;
    const moving = await device.ptz.getStatus({ profileToken });
    expect(moving.moveStatus).toEqual({ panTilt: "UNKNOWN" });
    expect(moving.position?.panTilt?.x).toBeCloseTo(-0.329365 + 0.1, 6);
    await device.ptz.stop({ profileToken, panTilt: true, zoom: true });
    clock += 1000;
    const stopped = await device.ptz.getStatus({ profileToken });
    expect(stopped.position?.panTilt?.x).toBeCloseTo(-0.229365, 6);

    const presets = await device.ptz.getPresets({ profileToken });
    expect(presets.map((p) => p.name)).toEqual(["Viewpoint 1", "Viewpoint 2", "Viewpoint 3"]);

    await device.ptz.gotoPreset({ profileToken, presetToken: "2" });
    clock += 1000; // halfway through the 2 s animation
    const half = await device.ptz.getStatus({ profileToken });
    expect(half.position?.panTilt?.x).toBeCloseTo((-0.229365 + 0.448413) / 2, 5);
    clock += 1000;
    const there = await device.ptz.getStatus({ profileToken });
    expect(there.position?.panTilt).toEqual({ x: 0.448413, y: -0.75 });

    const token = await device.ptz.setPreset({ profileToken, presetName: "Lawn & gate" });
    expect(String(token)).toBe("4");
    const withNew = await device.ptz.getPresets({ profileToken });
    expect(withNew.map((p) => p.name)).toContain("Lawn & gate");
    await device.ptz.removePreset({ profileToken, presetToken: String(token) });
    expect((await device.ptz.getPresets({ profileToken })).length).toBe(3);
    await expect(device.ptz.gotoPreset({ profileToken, presetToken: "99" })).rejects.toThrow(
      /No such preset/,
    );
  });

  it("honours the ContinuousMove timeout", async () => {
    await device.connect();
    await device.ptz.continuousMove({
      profileToken: "profile_1",
      velocity: { x: -1, y: 0.5 },
      timeout: 500,
    });
    clock += 5000;
    const s = await device.ptz.getStatus({ profileToken: "profile_1" });
    expect(s.position?.panTilt?.x).toBeCloseTo(-0.329365 - 0.1, 6);
    expect(s.position?.panTilt?.y).toBeCloseTo(-0.53125 + 0.05, 6);
  });

  it("fails PullPoint subscriptions with a hang-up", async () => {
    await device.connect();
    await expect(device.events.createPullPointSubscription()).rejects.toThrow(/hang up|ECONNRESET/);
  });

  it("drops requests while the camera is offline", async () => {
    offline = true;
    await expect(device.connect()).rejects.toThrow();
    offline = false;
    await device.connect();
  });
});

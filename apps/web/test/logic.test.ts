import { describe, expect, it } from "vitest";
import { authRedirect } from "../src/api/auth-gate.js";
import { talkAvailability } from "../src/components/live/talk.js";
import { cameraBadge } from "../src/components/StatusBadge.js";
import { validateSetup } from "../src/pages/auth/SetupPage.js";
import { describePose } from "../src/pages/camera/CameraPage.js";
import { sortCameras } from "../src/pages/live/LivePage.js";
import { cameraFixture, ptzStateFixture } from "./fixtures.js";

describe("authRedirect", () => {
  const user = { id: 1, username: "ryan" };
  it("forces setup until a user exists", () => {
    const s = { setupRequired: true, authenticated: false };
    expect(authRedirect(s, "/")).toBe("/setup");
    expect(authRedirect(s, "/login")).toBe("/setup");
    expect(authRedirect(s, "/setup")).toBeNull();
  });
  it("sends signed-out users to login", () => {
    const s = { setupRequired: false, authenticated: false };
    expect(authRedirect(s, "/camera/fake-1")).toBe("/login");
    expect(authRedirect(s, "/setup")).toBe("/login");
    expect(authRedirect(s, "/login")).toBeNull();
  });
  it("keeps signed-in users away from the auth pages", () => {
    const s = { setupRequired: false, authenticated: true, user };
    expect(authRedirect(s, "/login")).toBe("/");
    expect(authRedirect(s, "/setup")).toBe("/");
    expect(authRedirect(s, "/health")).toBeNull();
  });
});

describe("talkAvailability", () => {
  const ok = { talkbackConfigured: true, secureContext: true, hasMediaDevices: true };
  it("is enabled only with talkback, a secure context and media devices", () => {
    expect(talkAvailability(ok)).toEqual({ enabled: true });
  });
  it("is disabled with a reason outside a secure context", () => {
    const a = talkAvailability({ ...ok, secureContext: false });
    expect(a.enabled).toBe(false);
    expect(a.enabled === false && a.reason).toMatch(/HTTPS/);
  });
  it("explains a camera without talkback first", () => {
    const a = talkAvailability({ ...ok, talkbackConfigured: false, secureContext: false });
    expect(a.enabled === false && a.reason).toMatch(/not set up/);
  });
  it("is disabled without media devices", () => {
    expect(talkAvailability({ ...ok, hasMediaDevices: false }).enabled).toBe(false);
  });
});

describe("cameraBadge", () => {
  it("prefers offline, then the recorder state", () => {
    expect(cameraBadge(cameraFixture()).label).toBe("Recording");
    expect(cameraBadge(cameraFixture({ status: { state: "offline", sinceMs: 1 } })).label).toBe(
      "Offline",
    );
    const degraded = cameraFixture();
    degraded.recording = { ...degraded.recording, state: "degraded", stream: "sub" };
    expect(cameraBadge(degraded)).toEqual({ label: "Degraded", tone: "warn" });
    expect(cameraBadge(cameraFixture({ enabled: false })).label).toBe("Disabled");
  });
  it("falls back to the camera status when the recorder is stopped", () => {
    const cam = cameraFixture({ status: { state: "unknown", sinceMs: 1 } });
    cam.recording = { ...cam.recording, state: "stopped" };
    expect(cameraBadge(cam).label).toBe("Unknown");
  });
});

describe("sortCameras", () => {
  it("orders by sortOrder, then name", () => {
    const list = [
      cameraFixture({ id: "b", name: "B", sortOrder: 1 }),
      cameraFixture({ id: "c", name: "C", sortOrder: 0 }),
      cameraFixture({ id: "a", name: "A", sortOrder: 1 }),
    ];
    expect(sortCameras(list).map((c) => c.id)).toEqual(["c", "a", "b"]);
  });
});

describe("validateSetup", () => {
  const form = {
    setupToken: " token ",
    username: "ryan",
    password: "correct horse battery",
    confirm: "correct horse battery",
  };
  it("accepts a valid form", () => {
    expect(validateSetup(form)).toBeNull();
  });
  it("reports mismatched, short passwords and bad names", () => {
    expect(validateSetup({ ...form, confirm: "x" })).toMatch(/do not match/);
    expect(validateSetup({ ...form, password: "short", confirm: "short" })).toMatch(/at least 12/);
    expect(validateSetup({ ...form, username: "has space" })).toMatch(/Username/);
    expect(validateSetup({ ...form, setupToken: "  " })).toMatch(/setup token/);
  });
});

describe("describePose", () => {
  const presets = ptzStateFixture().presets;
  it("names the preset when the camera stopped on one", () => {
    expect(
      describePose(
        {
          id: 1,
          tsMs: 1,
          event: "move_end",
          position: { pan: 0.5, tilt: 0, zoom: 0 },
          presetId: 1,
          source: "user",
          userId: 1,
        },
        presets,
      ),
    ).toBe('Move ended at "Lawn"');
  });
  it("falls back to the position", () => {
    expect(
      describePose(
        {
          id: 2,
          tsMs: 1,
          event: "external_move",
          position: { pan: 0.25, tilt: -0.5, zoom: 0 },
          presetId: null,
          source: "detected",
          userId: null,
        },
        presets,
      ),
    ).toBe("Moved outside DoggoDash pan 0.25 tilt -0.50");
  });
});

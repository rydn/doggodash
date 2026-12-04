// @doggodash/fake-camera: synthetic cameras for development and tests.
// Run directly (`pnpm fake-camera`) it starts them; imported, it exports the building blocks.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export {
  type CameraOptions,
  DEFAULT_PORTS,
  type FakeCameraSpec,
  type FakePorts,
  FPS,
  fakeCameras,
  GOP,
} from "./cameras.js";
export {
  type FakeCamera,
  type FakeCameraOptions,
  type FakeCameraStatus,
  startFakeCamera,
} from "./fake-camera.js";
export { FAULT_KINDS, type Fault, FaultController, type FaultKind } from "./faults.js";
export { type OnvifServer, type OnvifServerOptions, startOnvifServer } from "./onvif-server.js";
export { DEFAULT_PRESETS, type PanTilt, PtzSimulator, type SimPreset } from "./ptz-sim.js";

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const { main } = await import("./cli.js");
  process.exitCode = await main(process.argv.slice(2));
}

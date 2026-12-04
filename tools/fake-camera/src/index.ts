// @doggodash/fake-camera: synthetic cameras for development and tests.
// Run directly (`pnpm fake-camera`) it starts them; imported, it exports the building blocks.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export {
  AUDIO_SCENES,
  type AudioScene,
  BARK_SCENE,
  type BarkBout,
  barkEnvelope,
  barksFilter,
  boutEndS,
  burstStartsMs,
  expectedBarkEpisodes,
  isAudioScene,
} from "./audio-scenes.js";
export {
  type CameraOptions,
  DEFAULT_PORTS,
  type DogWalkOptions,
  type FakeCameraSpec,
  type FakePorts,
  FPS,
  fakeCameras,
  GOP,
  streamKindOf,
  streamName,
  type TwoDogsOptions,
} from "./cameras.js";
export {
  type FakeCamera,
  type FakeCameraOptions,
  type FakeCameraStatus,
  startFakeCamera,
} from "./fake-camera.js";
export {
  FAULT_KINDS,
  FAULT_STREAMS,
  type Fault,
  FaultController,
  type FaultKind,
  type FaultStream,
} from "./faults.js";
export {
  DOG_PHOTO,
  ensureDogPhoto,
  ensureFixture,
  FIXTURES_DIR,
  type FixtureResult,
  type PinnedFixture,
} from "./fixtures.js";
export { type OnvifServer, type OnvifServerOptions, startOnvifServer } from "./onvif-server.js";
export { DEFAULT_PRESETS, type PanTilt, PtzSimulator, type SimPreset } from "./ptz-sim.js";
export {
  DOG_WALK,
  DOG_WALK_SCENES,
  type DogWalkLayout,
  type DogWalkPhase,
  type DogWalkScene,
  dogHeight,
  dogWalkAt,
  dogWalkFilters,
  dogWalkLayout,
  dogWalkPhase,
  isDogWalkScene,
  isTwoDogsScene,
  SCENE_NAMES,
  TWO_DOGS_SCENE,
} from "./scenes.js";
export {
  BODY_LENGTH,
  boxOverlap,
  DOG_B_RECOLOUR,
  DOG_ROW,
  type DogName,
  dogAtX,
  dogSpeed,
  dogX,
  dogXExpr,
  isVisible,
  type PathSegment,
  PHOTO_ASPECT,
  TWO_DOGS,
  TWO_DOGS_PATHS,
  type TwoDogsFilterOptions,
  type TwoDogsPhase,
  type TwoDogsState,
  twoDogsAt,
  twoDogsFilters,
  twoDogsPhaseAt,
} from "./two-dogs.js";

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

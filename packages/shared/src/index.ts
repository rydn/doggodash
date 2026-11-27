export {
  CAMERA_CONFIG_ENV,
  type Camera,
  type CameraConfig,
  CameraConfigError,
  cameraConfigSchema,
  cameraSchema,
  configSecrets,
  DEFAULT_CAMERA_CONFIG_PATH,
  EXAMPLE_CAMERA_CONFIG_PATH,
  loadCameraConfig,
  parseCameraConfig,
  resolveCameraConfigPath,
  rtspUrl,
  type StreamKind,
} from "./camera-config.js";
export { redact } from "./redact.js";

// The Node <-> dd-daemon WebSocket protocol. The types in ./generated are written by ts-rs from
// crates/dd-daemon/src/protocol.rs (`pnpm bindings`, never edited by hand); the zod schemas
// below validate every frame at runtime and are checked against those types at compile time
// (`satisfies z.ZodType<T>` plus a mutual-assignability check, so a schema can be neither looser
// nor stricter in shape than the Rust type). Wire rules are documented in protocol.rs.
import { z } from "zod";
import {
  type AnalyticsMainState,
  CROP_FPS,
  DEFAULT_CROP_FPS,
  DEFAULT_TILE_FPS,
  TILE_FPS,
} from "../api/analytics.js";
import { cameraIdSchema, countSchema, dbIdSchema, msSchema } from "../api/common.js";
import type { Ack } from "./generated/Ack.js";
import type { ActiveEp } from "./generated/ActiveEp.js";
import type { BestSample } from "./generated/BestSample.js";
import type { CameraConfig } from "./generated/CameraConfig.js";
import type { CameraHealth } from "./generated/CameraHealth.js";
import type { CameraPose } from "./generated/CameraPose.js";
import type { CameraState } from "./generated/CameraState.js";
import type { CameraStateChange } from "./generated/CameraStateChange.js";
import type { CameraStatus } from "./generated/CameraStatus.js";
import type { ConfigUpdate } from "./generated/ConfigUpdate.js";
import type { CoremlState } from "./generated/CoremlState.js";
import type { DaemonEnvelope } from "./generated/DaemonEnvelope.js";
import type { DaemonFrame } from "./generated/DaemonFrame.js";
import type { DaemonMessage } from "./generated/DaemonMessage.js";
import type { DetectionSettings } from "./generated/DetectionSettings.js";
import type { EndReason } from "./generated/EndReason.js";
import type { EpStatus } from "./generated/EpStatus.js";
import type { Health } from "./generated/Health.js";
import type { Hello } from "./generated/Hello.js";
import type { MainHealth } from "./generated/MainHealth.js";
import type { MainState } from "./generated/MainState.js";
import type { ModelInfo } from "./generated/ModelInfo.js";
import type { NodeMessage } from "./generated/NodeMessage.js";
import type { Pause } from "./generated/Pause.js";
import type { Paused } from "./generated/Paused.js";
import type { Pose } from "./generated/Pose.js";
import type { Resume } from "./generated/Resume.js";
import type { Sample } from "./generated/Sample.js";
import type { SpoolHealth } from "./generated/SpoolHealth.js";
import type { TrackClass } from "./generated/TrackClass.js";
import type { TrackEnd } from "./generated/TrackEnd.js";
import type { TrackHits } from "./generated/TrackHits.js";
import type { TrackStart } from "./generated/TrackStart.js";
import type { TrackStats } from "./generated/TrackStats.js";
import type { TrackUpdate } from "./generated/TrackUpdate.js";
import type { Zone } from "./generated/Zone.js";
import type { ZoneEvent } from "./generated/ZoneEvent.js";

export type {
  Ack,
  ActiveEp,
  BestSample,
  CameraConfig,
  CameraHealth,
  CameraPose,
  CameraState,
  CameraStateChange,
  CameraStatus,
  ConfigUpdate,
  CoremlState,
  DaemonEnvelope,
  DaemonFrame,
  DaemonMessage,
  DetectionSettings,
  EndReason,
  EpStatus,
  Health,
  Hello,
  MainHealth,
  MainState,
  ModelInfo,
  NodeMessage,
  Pause,
  Paused,
  Pose,
  Resume,
  Sample,
  SpoolHealth,
  TrackClass,
  TrackEnd,
  TrackHits,
  TrackStart,
  TrackStats,
  TrackUpdate,
  Zone,
  ZoneEvent,
};

/** Must equal `PROTOCOL_VERSION` in crates/dd-daemon/src/protocol.rs (a test checks it). */
export const PROTOCOL_VERSION = 2;

// Compile-time check that a schema's output and the generated type are mutually assignable.
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
function same<_T extends true>(): void {}

// ---------------------------------------------------------------------------------------------
// Shared values

const uuidSchema = z.uuid();
/** Normalised to the source frame. */
const unitSchema = z.number().min(0).max(1);
const scoreSchema = unitSchema;
const u32Schema = z.number().int().min(0).max(0xffff_ffff);
/** Opaque request id chosen by Node (pause / paused). */
const requestIdSchema = z.string().min(1).max(64);
const nonNegativeSchema = z.number().min(0);

export const trackClassSchema = z.enum([
  "dog",
  "cat",
  "person",
  "bird",
]) satisfies z.ZodType<TrackClass>;
same<Mutual<z.infer<typeof trackClassSchema>, TrackClass>>();

export const cameraStateSchema = z.enum([
  "starting",
  "analysing",
  "paused",
  "ptz_moving",
  "stream_error",
  "disabled",
  "error",
]) satisfies z.ZodType<CameraState>;
same<Mutual<z.infer<typeof cameraStateSchema>, CameraState>>();

export const endReasonSchema = z.enum([
  "lost",
  "ptz_move",
  "paused",
  "stream_lost",
  "max_duration",
  "shutdown",
  "disabled",
]) satisfies z.ZodType<EndReason>;
same<Mutual<z.infer<typeof endReasonSchema>, EndReason>>();

export const activeEpSchema = z.enum(["coreml", "cpu", "none"]) satisfies z.ZodType<ActiveEp>;
same<Mutual<z.infer<typeof activeEpSchema>, ActiveEp>>();

export const coremlStateSchema = z.enum([
  "compiling",
  "ready",
  "failed",
  "off",
]) satisfies z.ZodType<CoremlState>;
same<Mutual<z.infer<typeof coremlStateSchema>, CoremlState>>();

export const epStatusSchema = z.object({
  active: activeEpSchema,
  coreml: coremlStateSchema,
  error: z.string().nullable(),
}) satisfies z.ZodType<EpStatus>;
same<Mutual<z.infer<typeof epStatusSchema>, EpStatus>>();

/** `[x, y, w, h]`, normalised, inside the frame. */
export const boxSchema = z.tuple([unitSchema, unitSchema, unitSchema, unitSchema]);

export const sampleSchema = z.object({
  tsMs: msSchema,
  box: boxSchema,
  score: scoreSchema,
  stationary: z.boolean(),
}) satisfies z.ZodType<Sample>;
same<Mutual<z.infer<typeof sampleSchema>, Sample>>();

export const zoneEventSchema = z.object({
  zoneId: dbIdSchema,
  kind: z.enum(["enter", "exit"]),
  tsMs: msSchema,
}) satisfies z.ZodType<ZoneEvent>;
same<Mutual<z.infer<typeof zoneEventSchema>, ZoneEvent>>();

// ---------------------------------------------------------------------------------------------
// Daemon -> Node

export const modelInfoSchema = z.object({
  name: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase sha256"),
  input: z.object({ width: u32Schema, height: u32Schema }),
}) satisfies z.ZodType<ModelInfo>;
same<Mutual<z.infer<typeof modelInfoSchema>, ModelInfo>>();

export const cameraStatusSchema = z.object({
  cameraId: cameraIdSchema,
  state: cameraStateSchema,
}) satisfies z.ZodType<CameraStatus>;
same<Mutual<z.infer<typeof cameraStatusSchema>, CameraStatus>>();

export const helloSchema = z.object({
  protocolVersion: u32Schema,
  daemonVersion: z.string().min(1),
  bootId: uuidSchema,
  model: modelInfoSchema,
  ep: epStatusSchema,
  cameras: z.array(cameraStatusSchema),
}) satisfies z.ZodType<Hello>;
same<Mutual<z.infer<typeof helloSchema>, Hello>>();

export const trackStartSchema = z.object({
  trackId: uuidSchema,
  cameraId: cameraIdSchema,
  class: trackClassSchema,
  startMs: msSchema,
  presetId: dbIdSchema.nullable(),
  poseEpoch: countSchema,
  first: sampleSchema,
}) satisfies z.ZodType<TrackStart>;
same<Mutual<z.infer<typeof trackStartSchema>, TrackStart>>();

export const trackUpdateSchema = z.object({
  trackId: uuidSchema,
  samples: z.array(sampleSchema),
  zones: z.array(zoneEventSchema),
  class: trackClassSchema.nullable(),
}) satisfies z.ZodType<TrackUpdate>;
same<Mutual<z.infer<typeof trackUpdateSchema>, TrackUpdate>>();

/** Detections of a track by source: sub stream frame, main stream tile pass, main stream crop. */
export const trackHitsSchema = z.object({
  sub: u32Schema,
  tile: u32Schema,
  crop: u32Schema,
}) satisfies z.ZodType<TrackHits>;
same<Mutual<z.infer<typeof trackHitsSchema>, TrackHits>>();

export const trackStatsSchema = z.object({
  maxScore: scoreSchema,
  medianScore: scoreSchema,
  samples: u32Schema,
  stationaryMs: msSchema,
  movingMs: msSchema,
  hits: trackHitsSchema,
}) satisfies z.ZodType<TrackStats>;
same<Mutual<z.infer<typeof trackStatsSchema>, TrackStats>>();

export const bestSampleSchema = z.object({
  tsMs: msSchema,
  box: boxSchema,
  score: scoreSchema,
}) satisfies z.ZodType<BestSample>;
same<Mutual<z.infer<typeof bestSampleSchema>, BestSample>>();

export const trackEndSchema = z.object({
  trackId: uuidSchema,
  class: trackClassSchema,
  endMs: msSchema,
  reason: endReasonSchema,
  stats: trackStatsSchema,
  best: bestSampleSchema,
}) satisfies z.ZodType<TrackEnd>;
same<Mutual<z.infer<typeof trackEndSchema>, TrackEnd>>();

export const cameraStateChangeSchema = z.object({
  cameraId: cameraIdSchema,
  state: cameraStateSchema,
  reason: z.string().nullable(),
  sinceMs: msSchema,
}) satisfies z.ZodType<CameraStateChange>;
same<Mutual<z.infer<typeof cameraStateChangeSchema>, CameraStateChange>>();

export const mainStateSchema = z.enum([
  "off",
  "gated",
  "starting",
  "analysing",
  "stream_error",
  "cpu_ep",
]) satisfies z.ZodType<MainState>;
same<Mutual<z.infer<typeof mainStateSchema>, MainState>>();
// The status API re-states the main states for the browser; they must not drift.
same<Mutual<AnalyticsMainState, MainState>>();

/** The camera's main stream (small-dog tile and crop) pass. */
export const mainHealthSchema = z.object({
  state: mainStateSchema,
  reason: z.string().nullable(),
  fpsIn: nonNegativeSchema,
  tilePassesPerS: nonNegativeSchema,
  cropsPerS: nonNegativeSchema,
  inferPerS: nonNegativeSchema,
  tilePassesSkipped: countSchema,
  staleFrames: countSchema,
  staticMasked: u32Schema,
}) satisfies z.ZodType<MainHealth>;
same<Mutual<z.infer<typeof mainHealthSchema>, MainHealth>>();

export const cameraHealthSchema = z.object({
  cameraId: cameraIdSchema,
  state: cameraStateSchema,
  fpsIn: nonNegativeSchema,
  fpsInferred: nonNegativeSchema,
  framesDropped: countSchema,
  decodeRestarts: countSchema,
  inferMsP50: nonNegativeSchema.nullable(),
  inferMsP95: nonNegativeSchema.nullable(),
  lastFrameMs: msSchema.nullable(),
  main: mainHealthSchema.nullable(),
}) satisfies z.ZodType<CameraHealth>;
same<Mutual<z.infer<typeof cameraHealthSchema>, CameraHealth>>();

export const spoolHealthSchema = z.object({
  bytes: countSchema,
  oldestMs: msSchema.nullable(),
  droppedUpdates: countSchema,
}) satisfies z.ZodType<SpoolHealth>;
same<Mutual<z.infer<typeof spoolHealthSchema>, SpoolHealth>>();

export const healthSchema = z.object({
  cameras: z.array(cameraHealthSchema),
  ep: epStatusSchema,
  rssBytes: countSchema,
  spool: spoolHealthSchema,
}) satisfies z.ZodType<Health>;
same<Mutual<z.infer<typeof healthSchema>, Health>>();

export const pausedSchema = z.object({
  requestId: requestIdSchema,
  cameraId: cameraIdSchema,
}) satisfies z.ZodType<Paused>;
same<Mutual<z.infer<typeof pausedSchema>, Paused>>();

export const daemonMessageSchema = z.discriminatedUnion("type", [
  helloSchema.extend({ type: z.literal("hello") }),
  trackStartSchema.extend({ type: z.literal("track.start") }),
  trackUpdateSchema.extend({ type: z.literal("track.update") }),
  trackEndSchema.extend({ type: z.literal("track.end") }),
  cameraStateChangeSchema.extend({ type: z.literal("camera.state") }),
  healthSchema.extend({ type: z.literal("health") }),
  pausedSchema.extend({ type: z.literal("paused") }),
]) satisfies z.ZodType<DaemonMessage>;
same<Mutual<z.infer<typeof daemonMessageSchema>, DaemonMessage>>();

export type DaemonMessageType = DaemonMessage["type"];

/** Bodies that go through the daemon's spool: they carry a `seq` and are acked. */
export const SPOOLED_TYPES: ReadonlySet<DaemonMessageType> = new Set([
  "track.start",
  "track.update",
  "track.end",
  "camera.state",
]);

/** Same rule as `DaemonMessage::is_spooled` in protocol.rs. */
export function isSpooled(body: Pick<DaemonMessage, "type">): boolean {
  return SPOOLED_TYPES.has(body.type);
}

export const daemonEnvelopeSchema = z
  .object({
    seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(),
    id: uuidSchema,
    tsMs: msSchema,
    body: daemonMessageSchema,
  })
  .superRefine((envelope, ctx) => {
    if ((envelope.seq !== null) !== isSpooled(envelope.body)) {
      ctx.addIssue({
        code: "custom",
        path: ["seq"],
        message: `${envelope.body.type} must ${isSpooled(envelope.body) ? "have a" : "not have a"} seq`,
      });
    }
  }) satisfies z.ZodType<DaemonEnvelope>;
same<Mutual<z.infer<typeof daemonEnvelopeSchema>, DaemonEnvelope>>();

/** One text frame from the daemon. */
export const daemonFrameSchema = z
  .array(daemonEnvelopeSchema)
  .min(1) satisfies z.ZodType<DaemonFrame>;
same<Mutual<z.infer<typeof daemonFrameSchema>, DaemonFrame>>();

// ---------------------------------------------------------------------------------------------
// Node -> daemon

/** Idle sampling rates the 10 fps decoder output divides into evenly. */
export const IDLE_FPS: readonly number[] = [2, 2.5, 5, 10];

// The main stream rates are defined with the per-camera detection overrides (browser safe).
export { CROP_FPS, DEFAULT_CROP_FPS, DEFAULT_TILE_FPS, TILE_FPS };

export const ackSchema = z.object({ upToSeq: countSchema }) satisfies z.ZodType<Ack>;
same<Mutual<z.infer<typeof ackSchema>, Ack>>();

export const detectionSettingsSchema = z
  .object({
    classes: z.array(trackClassSchema),
    minScore: scoreSchema,
    threshold: scoreSchema,
    minArea: unitSchema,
    maxArea: unitSchema,
    idleFps: z.number().refine((fps) => IDLE_FPS.includes(fps), "must be 2, 2.5, 5 or 10"),
    activeFps: z.number().positive().max(10),
    tileFps: z.number().refine((fps) => TILE_FPS.includes(fps), "must be 0, 0.5, 1 or 2"),
    cropFps: z.number().refine((fps) => CROP_FPS.includes(fps), "must be 2, 2.5 or 5"),
    spoolMaxMb: u32Schema.min(1),
    spoolMaxAgeDays: u32Schema.min(1),
  })
  .refine((s) => s.minArea < s.maxArea, {
    path: ["maxArea"],
    message: "must be above minArea",
  }) satisfies z.ZodType<DetectionSettings>;
same<Mutual<z.infer<typeof detectionSettingsSchema>, DetectionSettings>>();

export const zoneSchema = z.object({
  zoneId: dbIdSchema,
  cameraId: cameraIdSchema,
  presetId: dbIdSchema.nullable(),
  kind: z.enum(["include", "exclude"]),
  polygon: z
    .array(z.tuple([unitSchema, unitSchema]))
    .min(3)
    .max(32),
  inertia: u32Schema.min(1),
  classes: z.array(trackClassSchema).nullable(),
}) satisfies z.ZodType<Zone>;
same<Mutual<z.infer<typeof zoneSchema>, Zone>>();

export const cameraPoseSchema = z.object({
  moving: z.boolean(),
  presetId: dbIdSchema.nullable(),
  poseEpoch: countSchema,
}) satisfies z.ZodType<CameraPose>;
same<Mutual<z.infer<typeof cameraPoseSchema>, CameraPose>>();

export const cameraConfigSchema = z.object({
  cameraId: cameraIdSchema,
  inputUrl: z.string().startsWith("rtsp://"),
  /** null: Node gates the main stream pass off (the recorder is not steadily on main). */
  mainInputUrl: z.string().startsWith("rtsp://").nullable(),
  enabled: z.boolean(),
  paused: z.boolean(),
  pose: cameraPoseSchema,
  detection: detectionSettingsSchema.nullable(),
}) satisfies z.ZodType<CameraConfig>;
same<Mutual<z.infer<typeof cameraConfigSchema>, CameraConfig>>();

export const configUpdateSchema = z.object({
  rev: countSchema,
  settings: detectionSettingsSchema,
  zones: z.array(zoneSchema),
  cameras: z.array(cameraConfigSchema),
}) satisfies z.ZodType<ConfigUpdate>;
same<Mutual<z.infer<typeof configUpdateSchema>, ConfigUpdate>>();

export const poseSchema = z.object({
  cameraId: cameraIdSchema,
  moving: z.boolean(),
  presetId: dbIdSchema.nullable(),
  poseEpoch: countSchema,
}) satisfies z.ZodType<Pose>;
same<Mutual<z.infer<typeof poseSchema>, Pose>>();

export const pauseSchema = z.object({
  requestId: requestIdSchema,
  cameraId: cameraIdSchema,
  reason: z.literal("talk"),
}) satisfies z.ZodType<Pause>;
same<Mutual<z.infer<typeof pauseSchema>, Pause>>();

export const resumeSchema = z.object({ cameraId: cameraIdSchema }) satisfies z.ZodType<Resume>;
same<Mutual<z.infer<typeof resumeSchema>, Resume>>();

/** One text frame from Node. */
export const nodeMessageSchema = z.discriminatedUnion("type", [
  ackSchema.extend({ type: z.literal("ack") }),
  configUpdateSchema.extend({ type: z.literal("config") }),
  poseSchema.extend({ type: z.literal("pose") }),
  pauseSchema.extend({ type: z.literal("pause") }),
  resumeSchema.extend({ type: z.literal("resume") }),
]) satisfies z.ZodType<NodeMessage>;
same<Mutual<z.infer<typeof nodeMessageSchema>, NodeMessage>>();

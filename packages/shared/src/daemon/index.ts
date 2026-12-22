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
import type { AudioHealth } from "./generated/AudioHealth.js";
import type { AudioModelInfo } from "./generated/AudioModelInfo.js";
import type { AudioSettings } from "./generated/AudioSettings.js";
import type { AudioState } from "./generated/AudioState.js";
import type { AudioStateChange } from "./generated/AudioStateChange.js";
import type { BarkEnd } from "./generated/BarkEnd.js";
import type { BarkEndReason } from "./generated/BarkEndReason.js";
import type { BarkKind } from "./generated/BarkKind.js";
import type { BarkStart } from "./generated/BarkStart.js";
import type { BehaviourHeadInfo } from "./generated/BehaviourHeadInfo.js";
import type { BehaviourResult } from "./generated/BehaviourResult.js";
import type { BehaviourScore } from "./generated/BehaviourScore.js";
import type { BehaviourSettings } from "./generated/BehaviourSettings.js";
import type { BehaviourStatus } from "./generated/BehaviourStatus.js";
import type { BehaviourStep } from "./generated/BehaviourStep.js";
import type { BehaviourWindow } from "./generated/BehaviourWindow.js";
import type { BehaviourWindowResult } from "./generated/BehaviourWindowResult.js";
import type { BestSample } from "./generated/BestSample.js";
import type { BodyPose } from "./generated/BodyPose.js";
import type { CameraConfig } from "./generated/CameraConfig.js";
import type { CameraHealth } from "./generated/CameraHealth.js";
import type { CameraPose } from "./generated/CameraPose.js";
import type { CameraState } from "./generated/CameraState.js";
import type { CameraStateChange } from "./generated/CameraStateChange.js";
import type { CameraStatus } from "./generated/CameraStatus.js";
import type { ConfigUpdate } from "./generated/ConfigUpdate.js";
import type { CoremlState } from "./generated/CoremlState.js";
import type { CudaState } from "./generated/CudaState.js";
import type { DaemonEnvelope } from "./generated/DaemonEnvelope.js";
import type { DaemonFrame } from "./generated/DaemonFrame.js";
import type { DaemonMessage } from "./generated/DaemonMessage.js";
import type { DetectionSettings } from "./generated/DetectionSettings.js";
import type { EmbedHealth } from "./generated/EmbedHealth.js";
import type { EmbedModelInfo } from "./generated/EmbedModelInfo.js";
import type { EmbedPurpose } from "./generated/EmbedPurpose.js";
import type { EmbedSettings } from "./generated/EmbedSettings.js";
import type { EmbedSource } from "./generated/EmbedSource.js";
import type { EmbedState } from "./generated/EmbedState.js";
import type { EndReason } from "./generated/EndReason.js";
import type { EpStatus } from "./generated/EpStatus.js";
import type { HeadInfo } from "./generated/HeadInfo.js";
import type { Health } from "./generated/Health.js";
import type { Hello } from "./generated/Hello.js";
import type { KindPeaks } from "./generated/KindPeaks.js";
import type { KindThresholds } from "./generated/KindThresholds.js";
import type { Lighting } from "./generated/Lighting.js";
import type { MainHealth } from "./generated/MainHealth.js";
import type { MainState } from "./generated/MainState.js";
import type { ModelEp } from "./generated/ModelEp.js";
import type { ModelInfo } from "./generated/ModelInfo.js";
import type { Motion } from "./generated/Motion.js";
import type { NodeMessage } from "./generated/NodeMessage.js";
import type { Pause } from "./generated/Pause.js";
import type { Paused } from "./generated/Paused.js";
import type { Pose } from "./generated/Pose.js";
import type { PoseHealth } from "./generated/PoseHealth.js";
import type { PoseState } from "./generated/PoseState.js";
import type { Posture } from "./generated/Posture.js";
import type { Resume } from "./generated/Resume.js";
import type { Sample } from "./generated/Sample.js";
import type { SpoolHealth } from "./generated/SpoolHealth.js";
import type { TrackClass } from "./generated/TrackClass.js";
import type { TrackEmbedding } from "./generated/TrackEmbedding.js";
import type { TrackEnd } from "./generated/TrackEnd.js";
import type { TrackHits } from "./generated/TrackHits.js";
import type { TrackStart } from "./generated/TrackStart.js";
import type { TrackStats } from "./generated/TrackStats.js";
import type { TrackUpdate } from "./generated/TrackUpdate.js";
import type { WindowScores } from "./generated/WindowScores.js";
import type { Zone } from "./generated/Zone.js";
import type { ZoneEvent } from "./generated/ZoneEvent.js";

export type {
  Ack,
  ActiveEp,
  AudioHealth,
  AudioModelInfo,
  AudioSettings,
  AudioState,
  AudioStateChange,
  BarkEnd,
  BarkEndReason,
  BarkKind,
  BarkStart,
  BehaviourHeadInfo,
  BehaviourResult,
  BehaviourScore,
  BehaviourSettings,
  BehaviourStatus,
  BehaviourStep,
  BehaviourWindow,
  BehaviourWindowResult,
  BestSample,
  BodyPose,
  CameraConfig,
  CameraHealth,
  CameraPose,
  CameraState,
  CameraStateChange,
  CameraStatus,
  ConfigUpdate,
  CoremlState,
  CudaState,
  DaemonEnvelope,
  DaemonFrame,
  DaemonMessage,
  DetectionSettings,
  EmbedHealth,
  EmbedModelInfo,
  EmbedPurpose,
  EmbedSettings,
  EmbedSource,
  EmbedState,
  EndReason,
  EpStatus,
  HeadInfo,
  Health,
  Hello,
  KindPeaks,
  KindThresholds,
  Lighting,
  MainHealth,
  MainState,
  ModelEp,
  ModelInfo,
  Motion,
  NodeMessage,
  Pause,
  Paused,
  Pose,
  PoseHealth,
  PoseState,
  Posture,
  Resume,
  Sample,
  SpoolHealth,
  TrackClass,
  TrackEmbedding,
  TrackEnd,
  TrackHits,
  TrackStart,
  TrackStats,
  TrackUpdate,
  WindowScores,
  Zone,
  ZoneEvent,
};

/** Must equal `PROTOCOL_VERSION` in crates/dd-daemon/src/protocol.rs (a test checks it). */
export const PROTOCOL_VERSION = 6;

/** Keypoints of a pose, AP-10K order (POSE_KEYPOINTS in protocol.rs). */
export const POSE_KEYPOINTS = 17;
/** Kinematic values of a behaviour step (BEHAVIOUR_KINEMATICS in protocol.rs). */
export const BEHAVIOUR_KINEMATICS = 8;
/** Most windows of one `behaviour.score` request (MAX_BEHAVIOUR_WINDOWS in protocol.rs). */
export const MAX_BEHAVIOUR_WINDOWS = 64;
/** Most steps of one behaviour window (MAX_BEHAVIOUR_STEPS in protocol.rs). */
export const MAX_BEHAVIOUR_STEPS = 16;
/** Length of the daemon's motion buckets (MOTION_BUCKET_MS in protocol.rs). */
export const MOTION_BUCKET_MS = 10_000;

// Compile-time check that a schema's output and the generated type are mutually assignable.
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
function same<_T extends true>(): void {}

// ---------------------------------------------------------------------------------------------
// Shared values

const uuidSchema = z.uuid();
/** Highest speed (body lengths per second) the daemon reports. */
const MAX_SPEED = 50;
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

export const activeEpSchema = z.enum([
  "coreml",
  "cuda",
  "cpu",
  "none",
]) satisfies z.ZodType<ActiveEp>;
same<Mutual<z.infer<typeof activeEpSchema>, ActiveEp>>();

export const coremlStateSchema = z.enum([
  "compiling",
  "ready",
  "failed",
  "off",
]) satisfies z.ZodType<CoremlState>;
same<Mutual<z.infer<typeof coremlStateSchema>, CoremlState>>();

export const cudaStateSchema = z.enum([
  "building",
  "ready",
  "failed",
  "off",
]) satisfies z.ZodType<CudaState>;
same<Mutual<z.infer<typeof cudaStateSchema>, CudaState>>();

export const epStatusSchema = z.object({
  active: activeEpSchema,
  coreml: coremlStateSchema,
  cuda: cudaStateSchema,
  error: z.string().nullable(),
}) satisfies z.ZodType<EpStatus>;
same<Mutual<z.infer<typeof epStatusSchema>, EpStatus>>();

/** Where a model loaded once runs (embedder, pose model, audio tagger), and why not on the
 * configured accelerated provider when it fell back to the CPU. */
export const modelEpSchema = z.object({
  active: activeEpSchema,
  error: z.string().nullable(),
}) satisfies z.ZodType<ModelEp>;
same<Mutual<z.infer<typeof modelEpSchema>, ModelEp>>();

/** `[x, y, w, h]`, normalised, inside the frame. */
export const boxSchema = z.tuple([unitSchema, unitSchema, unitSchema, unitSchema]);

export const sampleSchema = z.object({
  tsMs: msSchema,
  box: boxSchema,
  score: scoreSchema,
  stationary: z.boolean(),
  /** Body lengths per second. */
  speed: z.number().min(0).max(MAX_SPEED),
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

export const audioModelInfoSchema = z.object({
  name: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase sha256"),
  headVersion: u32Schema.nullable(),
  headSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "must be a lowercase sha256")
    .nullable(),
  ep: modelEpSchema,
}) satisfies z.ZodType<AudioModelInfo>;
same<Mutual<z.infer<typeof audioModelInfoSchema>, AudioModelInfo>>();

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase sha256");

export const headInfoSchema = z.object({
  version: u32Schema,
  sha256: sha256Schema,
}) satisfies z.ZodType<HeadInfo>;
same<Mutual<z.infer<typeof headInfoSchema>, HeadInfo>>();

/** Embedding dimension of the DINOv2-S embedder (and of the fake one). */
export const EMBED_DIM = 384;

export const embedModelInfoSchema = z.object({
  name: z.string().min(1),
  sha256: sha256Schema,
  dim: u32Schema.min(1),
  postureHead: headInfoSchema.nullable(),
}) satisfies z.ZodType<EmbedModelInfo>;
same<Mutual<z.infer<typeof embedModelInfoSchema>, EmbedModelInfo>>();

export const behaviourHeadInfoSchema = z.object({
  version: u32Schema,
  sha256: sha256Schema,
  classes: z.array(z.string().min(1).max(32)).min(1).max(16),
  windowSteps: u32Schema.min(1).max(MAX_BEHAVIOUR_STEPS),
  stepHz: z.number().positive().max(10),
}) satisfies z.ZodType<BehaviourHeadInfo>;
same<Mutual<z.infer<typeof behaviourHeadInfoSchema>, BehaviourHeadInfo>>();

export const helloSchema = z.object({
  protocolVersion: u32Schema,
  daemonVersion: z.string().min(1),
  bootId: uuidSchema,
  model: modelInfoSchema,
  ep: epStatusSchema,
  cameras: z.array(cameraStatusSchema),
  audioModel: audioModelInfoSchema.nullable(),
  embedModel: embedModelInfoSchema.nullable(),
  poseModel: modelInfoSchema.nullable(),
  behaviourHead: behaviourHeadInfoSchema.nullable(),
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
  maxSpeed: z.number().min(0).max(MAX_SPEED),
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

export const audioStateSchema = z.enum([
  "off",
  "starting",
  "listening",
  "stream_error",
  "paused",
  "no_model",
  "error",
]) satisfies z.ZodType<AudioState>;
same<Mutual<z.infer<typeof audioStateSchema>, AudioState>>();

export const barkKindSchema = z.enum([
  "bark",
  "howl",
  "whine",
  "growl",
]) satisfies z.ZodType<BarkKind>;
same<Mutual<z.infer<typeof barkKindSchema>, BarkKind>>();

export const barkEndReasonSchema = z.enum([
  "quiet",
  "max_duration",
  "paused",
  "stream_lost",
  "disabled",
  "shutdown",
]) satisfies z.ZodType<BarkEndReason>;
same<Mutual<z.infer<typeof barkEndReasonSchema>, BarkEndReason>>();

const dbfsSchema = z.number().min(-200).max(0);

/** The camera's audio pipeline. */
export const audioHealthSchema = z.object({
  state: audioStateSchema,
  chunksIn: countSchema,
  chunksDropped: countSchema,
  restarts: countSchema,
  windows: countSchema,
  windowsGated: countSchema,
  inferMsP50: nonNegativeSchema.nullable(),
  inferMsP95: nonNegativeSchema.nullable(),
  levelDbfsP50: dbfsSchema.nullable(),
  floorDbfs: dbfsSchema.nullable(),
  lastChunkMs: msSchema.nullable(),
  openEpisode: uuidSchema.nullable(),
}) satisfies z.ZodType<AudioHealth>;
same<Mutual<z.infer<typeof audioHealthSchema>, AudioHealth>>();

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
  audio: audioHealthSchema.nullable(),
}) satisfies z.ZodType<CameraHealth>;
same<Mutual<z.infer<typeof cameraHealthSchema>, CameraHealth>>();

export const spoolHealthSchema = z.object({
  bytes: countSchema,
  oldestMs: msSchema.nullable(),
  droppedUpdates: countSchema,
}) satisfies z.ZodType<SpoolHealth>;
same<Mutual<z.infer<typeof spoolHealthSchema>, SpoolHealth>>();

export const embedStateSchema = z.enum([
  "off",
  "ready",
  "no_model",
  "error",
]) satisfies z.ZodType<EmbedState>;
same<Mutual<z.infer<typeof embedStateSchema>, EmbedState>>();

export const embedSourceSchema = z.enum(["sub", "main"]) satisfies z.ZodType<EmbedSource>;
same<Mutual<z.infer<typeof embedSourceSchema>, EmbedSource>>();

export const lightingSchema = z.enum(["day", "ir"]) satisfies z.ZodType<Lighting>;
same<Mutual<z.infer<typeof lightingSchema>, Lighting>>();

export const poseStateSchema = z.enum([
  "ready",
  "no_model",
  "wrong_model",
  "error",
]) satisfies z.ZodType<PoseState>;
same<Mutual<z.infer<typeof poseStateSchema>, PoseState>>();

export const poseHealthSchema = z.object({
  state: poseStateSchema,
  reason: z.string().nullable(),
  ep: modelEpSchema,
  inferMs: z.array(nonNegativeSchema).max(1024),
  errors: countSchema,
}) satisfies z.ZodType<PoseHealth>;
same<Mutual<z.infer<typeof poseHealthSchema>, PoseHealth>>();

export const embedHealthSchema = z.object({
  state: embedStateSchema,
  reason: z.string().nullable(),
  ep: modelEpSchema,
  queued: u32Schema,
  embedded: countSchema,
  dropped: countSchema,
  cropWriteErrors: countSchema,
  inferMs: z.array(nonNegativeSchema).max(1024),
  pose: poseHealthSchema.nullable(),
  behaviourQueued: u32Schema,
  behaviourDropped: countSchema,
}) satisfies z.ZodType<EmbedHealth>;
same<Mutual<z.infer<typeof embedHealthSchema>, EmbedHealth>>();

export const postureSchema = z.object({
  lying: scoreSchema,
  sitting: scoreSchema,
  standing: scoreSchema,
  other: scoreSchema,
}) satisfies z.ZodType<Posture>;
same<Mutual<z.infer<typeof postureSchema>, Posture>>();

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Bytes of a standard padded base64 string, or `null` when it is not valid base64. */
function base64Bytes(text: string): Uint8Array | null {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Decodes a `track.embedding` vector (base64 of little-endian f32 values). Buffer-free. */
export function decodeVector(b64: string): Float32Array {
  const bytes = base64Bytes(b64);
  if (!bytes || bytes.length % 4 !== 0) throw new Error("not a base64 f32 vector");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(bytes.length / 4);
  for (let i = 0; i < out.length; i += 1) out[i] = view.getFloat32(i * 4, true);
  return out;
}

/** Encodes values as base64 of little-endian f32 (the daemon's `vector` format), for tests. */
export function encodeVector(values: ArrayLike<number>): string {
  const view = new DataView(new ArrayBuffer(values.length * 4));
  for (let i = 0; i < values.length; i += 1) view.setFloat32(i * 4, values[i] ?? 0, true);
  let binary = "";
  const bytes = new Uint8Array(view.buffer);
  for (let i = 0; i < bytes.length; i += 3) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const left = bytes.length - i;
    binary += BASE64_ALPHABET[(n >> 18) & 63];
    binary += BASE64_ALPHABET[(n >> 12) & 63];
    binary += left > 1 ? BASE64_ALPHABET[(n >> 6) & 63] : "=";
    binary += left > 2 ? BASE64_ALPHABET[n & 63] : "=";
  }
  return binary;
}

export const embedPurposeSchema = z.enum([
  "identity",
  "behaviour",
]) satisfies z.ZodType<EmbedPurpose>;
same<Mutual<z.infer<typeof embedPurposeSchema>, EmbedPurpose>>();

/** `[x, y, score]`, all `0..=1`. */
export const keypointSchema = z.tuple([unitSchema, unitSchema, scoreSchema]);

export const bodyPoseSchema = z.object({
  model: z.string().min(1).max(64),
  keypoints: z.array(keypointSchema).length(POSE_KEYPOINTS),
}) satisfies z.ZodType<BodyPose>;
same<Mutual<z.infer<typeof bodyPoseSchema>, BodyPose>>();

/** Whether `b64` is base64 of EMBED_DIM little-endian f32 values. */
function isEmbedVector(b64: string): boolean {
  return base64Bytes(b64)?.length === EMBED_DIM * 4;
}

export const trackEmbeddingSchema = z
  .object({
    trackId: uuidSchema,
    embeddingId: uuidSchema,
    tsMs: msSchema,
    box: boxSchema,
    source: embedSourceSchema,
    lighting: lightingSchema,
    pxH: u32Schema,
    score: scoreSchema,
    stationary: z.boolean(),
    model: z.string().min(1).max(64),
    vector: z.string().min(1).max(16_384),
    posture: postureSchema.nullable(),
    /** Relative to the daemon's crop directory: `<camera>/<date>/<uuid>.jpg`. */
    cropPath: z
      .string()
      .regex(/^[A-Za-z0-9_-]+\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.jpg$/, "must be a crop path")
      .nullable(),
    /** identity: a gallery crop; behaviour: a slow-dog sample for behaviour windows (no crop). */
    purpose: embedPurposeSchema,
    pose: bodyPoseSchema.nullable(),
  })
  .superRefine((e, ctx) => {
    if (!isEmbedVector(e.vector)) {
      ctx.addIssue({
        code: "custom",
        path: ["vector"],
        message: `must be base64 of ${EMBED_DIM} little-endian f32 values`,
      });
    }
    if (e.purpose === "behaviour" && e.cropPath !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["cropPath"],
        message: "a behaviour sample has no crop",
      });
    }
  }) satisfies z.ZodType<TrackEmbedding>;
same<Mutual<z.infer<typeof trackEmbeddingSchema>, TrackEmbedding>>();

export const healthSchema = z.object({
  cameras: z.array(cameraHealthSchema),
  ep: epStatusSchema,
  rssBytes: countSchema,
  spool: spoolHealthSchema,
  embed: embedHealthSchema.nullable(),
}) satisfies z.ZodType<Health>;
same<Mutual<z.infer<typeof healthSchema>, Health>>();

export const pausedSchema = z.object({
  requestId: requestIdSchema,
  cameraId: cameraIdSchema,
}) satisfies z.ZodType<Paused>;
same<Mutual<z.infer<typeof pausedSchema>, Paused>>();

export const audioStateChangeSchema = z.object({
  cameraId: cameraIdSchema,
  state: audioStateSchema,
  reason: z.string().nullable(),
  atMs: msSchema,
}) satisfies z.ZodType<AudioStateChange>;
same<Mutual<z.infer<typeof audioStateChangeSchema>, AudioStateChange>>();

export const barkStartSchema = z.object({
  episodeId: uuidSchema,
  cameraId: cameraIdSchema,
  startMs: msSchema,
  kind: barkKindSchema,
  continuationOf: uuidSchema.nullable(),
}) satisfies z.ZodType<BarkStart>;
same<Mutual<z.infer<typeof barkStartSchema>, BarkStart>>();

export const kindPeaksSchema = z.object({
  bark: scoreSchema,
  howl: scoreSchema,
  whine: scoreSchema,
  growl: scoreSchema,
  dog: scoreSchema,
}) satisfies z.ZodType<KindPeaks>;
same<Mutual<z.infer<typeof kindPeaksSchema>, KindPeaks>>();

/** Most windows one episode may carry per kind (30 min at a 1.5 s hop, with headroom). */
export const MAX_SCORE_WINDOWS = 1200;
const scoreSeriesSchema = z.array(z.number().int().min(0).max(255)).max(MAX_SCORE_WINDOWS);

export const windowScoresSchema = z
  .object({
    hopMs: u32Schema.min(1),
    firstMs: msSchema,
    bark: scoreSeriesSchema,
    howl: scoreSeriesSchema,
    whine: scoreSeriesSchema,
    growl: scoreSeriesSchema,
  })
  .refine(
    (s) =>
      s.howl.length === s.bark.length &&
      s.whine.length === s.bark.length &&
      s.growl.length === s.bark.length,
    { path: ["bark"], message: "all four score series must have the same length" },
  ) satisfies z.ZodType<WindowScores>;
same<Mutual<z.infer<typeof windowScoresSchema>, WindowScores>>();

export const barkEndSchema = z
  .object({
    episodeId: uuidSchema,
    cameraId: cameraIdSchema,
    startMs: msSchema,
    endMs: msSchema,
    kind: barkKindSchema,
    endReason: barkEndReasonSchema,
    continuationOf: uuidSchema.nullable(),
    barkCount: u32Schema,
    windows: u32Schema,
    positiveWindows: u32Schema,
    peakScore: scoreSchema,
    peakMs: msSchema,
    meanScore: scoreSchema,
    confidence: scoreSchema,
    peaks: kindPeaksSchema,
    peakDbfs: dbfsSchema,
    clipStartMs: msSchema,
    clipEndMs: msSchema,
    scores: windowScoresSchema,
    tagger: z.string().min(1),
    headVersion: u32Schema.nullable(),
  })
  .refine((e) => e.endMs >= e.startMs, {
    path: ["endMs"],
    message: "must not be before startMs",
  }) satisfies z.ZodType<BarkEnd>;
same<Mutual<z.infer<typeof barkEndSchema>, BarkEnd>>();

export const motionSchema = z
  .object({
    cameraId: cameraIdSchema,
    startMs: msSchema,
    endMs: msSchema,
    /** Time with motion inside the bucket. */
    activeMs: u32Schema,
    /** Highest changed-pixel fraction of a frame in the bucket. */
    peak: unitSchema,
  })
  .refine((m) => m.endMs > m.startMs, { path: ["endMs"], message: "must be after startMs" })
  .refine((m) => m.activeMs <= m.endMs - m.startMs, {
    path: ["activeMs"],
    message: "must not exceed the bucket",
  }) satisfies z.ZodType<Motion>;
same<Mutual<z.infer<typeof motionSchema>, Motion>>();

/** Opaque id Node gives a behaviour window (for example `<trackId>:<startMs>`). */
const windowIdSchema = z.string().min(1).max(128);

export const behaviourWindowResultSchema = z.object({
  windowId: windowIdSchema,
  scores: z.array(scoreSchema).min(1).max(16).nullable(),
}) satisfies z.ZodType<BehaviourWindowResult>;
same<Mutual<z.infer<typeof behaviourWindowResultSchema>, BehaviourWindowResult>>();

export const behaviourStatusSchema = z.enum([
  "ok",
  "no_head",
  "busy",
  "invalid",
]) satisfies z.ZodType<BehaviourStatus>;
same<Mutual<z.infer<typeof behaviourStatusSchema>, BehaviourStatus>>();

export const behaviourResultSchema = z.object({
  requestId: requestIdSchema,
  status: behaviourStatusSchema,
  reason: z.string().nullable(),
  headSha256: sha256Schema.nullable(),
  results: z.array(behaviourWindowResultSchema).max(MAX_BEHAVIOUR_WINDOWS),
}) satisfies z.ZodType<BehaviourResult>;
same<Mutual<z.infer<typeof behaviourResultSchema>, BehaviourResult>>();

export const daemonMessageSchema = z.discriminatedUnion("type", [
  helloSchema.extend({ type: z.literal("hello") }),
  trackStartSchema.extend({ type: z.literal("track.start") }),
  trackUpdateSchema.extend({ type: z.literal("track.update") }),
  trackEndSchema.extend({ type: z.literal("track.end") }),
  cameraStateChangeSchema.extend({ type: z.literal("camera.state") }),
  healthSchema.extend({ type: z.literal("health") }),
  pausedSchema.extend({ type: z.literal("paused") }),
  audioStateChangeSchema.extend({ type: z.literal("audio.state") }),
  barkStartSchema.extend({ type: z.literal("bark.start") }),
  barkEndSchema.extend({ type: z.literal("bark.end") }),
  trackEmbeddingSchema.extend({ type: z.literal("track.embedding") }),
  motionSchema.extend({ type: z.literal("motion") }),
  behaviourResultSchema.extend({ type: z.literal("behaviour.result") }),
]) satisfies z.ZodType<DaemonMessage>;
same<Mutual<z.infer<typeof daemonMessageSchema>, DaemonMessage>>();

export type DaemonMessageType = DaemonMessage["type"];

/** Bodies that go through the daemon's spool: they carry a `seq` and are acked. */
export const SPOOLED_TYPES: ReadonlySet<DaemonMessageType> = new Set([
  "track.start",
  "track.update",
  "track.end",
  "camera.state",
  "audio.state",
  "bark.start",
  "bark.end",
  "track.embedding",
  "motion",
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

export const kindThresholdsSchema = z.object({
  bark: scoreSchema,
  howl: scoreSchema,
  whine: scoreSchema,
  growl: scoreSchema,
}) satisfies z.ZodType<KindThresholds>;
same<Mutual<z.infer<typeof kindThresholdsSchema>, KindThresholds>>();

export const audioSettingsSchema = z.object({
  enabled: z.boolean(),
  thresholds: kindThresholdsSchema,
  kinds: z.array(barkKindSchema).min(1).max(4),
  gateDbfs: z.number().min(-100).max(0),
  openWindows: u32Schema.min(1),
  openOf: u32Schema.min(1),
  closeQuietMs: u32Schema,
  mergeGapMs: u32Schema,
  maxEpisodeMs: u32Schema.min(1),
}) satisfies z.ZodType<AudioSettings>;
same<Mutual<z.infer<typeof audioSettingsSchema>, AudioSettings>>();

export const embedSettingsSchema = z
  .object({
    enabled: z.boolean(),
    intervalMs: u32Schema.min(100),
    steadyIntervalMs: u32Schema.min(100),
    stationaryIntervalMs: u32Schema.min(100),
    burst: u32Schema,
    maxPerTrack: u32Schema.min(1),
    minCropPx: u32Schema.min(1),
    maxPerSecond: z.number().positive().max(20),
  })
  .refine((e) => e.steadyIntervalMs >= e.intervalMs, {
    path: ["steadyIntervalMs"],
    message: "must not be below intervalMs",
  }) satisfies z.ZodType<EmbedSettings>;
same<Mutual<z.infer<typeof embedSettingsSchema>, EmbedSettings>>();

/** The daemon's defaults (EmbedSettings::default in protocol.rs). */
export const DEFAULT_EMBED_SETTINGS: EmbedSettings = {
  enabled: true,
  intervalMs: 2000,
  steadyIntervalMs: 10_000,
  stationaryIntervalMs: 30_000,
  burst: 5,
  maxPerTrack: 24,
  minCropPx: 64,
  maxPerSecond: 2,
};

export const behaviourSettingsSchema = z.object({
  /** Samples per second of one slow dog track (0 turns behaviour sampling off). */
  sampleHz: z.number().min(0).max(4),
  /** Daemon-wide cap on behaviour samples per second. */
  maxPerSecond: z.number().positive().max(20),
  /** Body lengths per second under which a track is slow (sampled). */
  maxSpeed: z.number().positive().max(MAX_SPEED),
}) satisfies z.ZodType<BehaviourSettings>;
same<Mutual<z.infer<typeof behaviourSettingsSchema>, BehaviourSettings>>();

/** The daemon's defaults (BehaviourSettings::default in protocol.rs). */
export const DEFAULT_BEHAVIOUR_SETTINGS: BehaviourSettings = {
  sampleHz: 2,
  maxPerSecond: 4,
  maxSpeed: 0.5,
};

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
    audio: audioSettingsSchema,
    embed: embedSettingsSchema,
    behaviour: behaviourSettingsSchema,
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
  /** null: no audio now (the recorder is not steadily recording, or audio is off). */
  audioInputUrl: z.string().startsWith("rtsp://").nullable(),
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

export const behaviourStepSchema = z
  .object({
    vector: z.string().min(1).max(16_384),
    /** Normalised to the sample's box; null without a pose. */
    keypoints: z.array(keypointSchema).length(POSE_KEYPOINTS).nullable(),
    kinematics: z.array(z.number()).length(BEHAVIOUR_KINEMATICS),
  })
  .refine((s) => isEmbedVector(s.vector), {
    path: ["vector"],
    message: `must be base64 of ${EMBED_DIM} little-endian f32 values`,
  }) satisfies z.ZodType<BehaviourStep>;
same<Mutual<z.infer<typeof behaviourStepSchema>, BehaviourStep>>();

export const behaviourWindowSchema = z.object({
  windowId: windowIdSchema,
  /** null: no sample at that step. */
  steps: z.array(behaviourStepSchema.nullable()).min(1).max(MAX_BEHAVIOUR_STEPS),
}) satisfies z.ZodType<BehaviourWindow>;
same<Mutual<z.infer<typeof behaviourWindowSchema>, BehaviourWindow>>();

export const behaviourScoreSchema = z.object({
  requestId: requestIdSchema,
  windows: z.array(behaviourWindowSchema).max(MAX_BEHAVIOUR_WINDOWS),
}) satisfies z.ZodType<BehaviourScore>;
same<Mutual<z.infer<typeof behaviourScoreSchema>, BehaviourScore>>();

/** One text frame from Node. */
export const nodeMessageSchema = z.discriminatedUnion("type", [
  ackSchema.extend({ type: z.literal("ack") }),
  configUpdateSchema.extend({ type: z.literal("config") }),
  poseSchema.extend({ type: z.literal("pose") }),
  pauseSchema.extend({ type: z.literal("pause") }),
  resumeSchema.extend({ type: z.literal("resume") }),
  behaviourScoreSchema.extend({ type: z.literal("behaviour.score") }),
]) satisfies z.ZodType<NodeMessage>;
same<Mutual<z.infer<typeof nodeMessageSchema>, NodeMessage>>();

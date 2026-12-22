//! Node and daemon messages over the loopback WebSocket (`GET /v1/ws`).
//!
//! Every type here derives ts-rs: `pnpm bindings` (or any `cargo test -p dd-daemon`) writes them
//! to `packages/shared/src/daemon/generated` (`TS_RS_EXPORT_DIR` in `.cargo/config.toml`), where
//! the hand-written zod schemas of `packages/shared/src/daemon/index.ts` are checked against them
//! at compile time. The export test below also writes `fixtures.json` (one message of every kind)
//! that the shared vitest suite parses with those schemas, so both sides agree on the wire.
//!
//! Wire rules:
//! - Daemon to Node: every WebSocket text frame is a [`DaemonFrame`], a JSON array of one or more
//!   [`DaemonEnvelope`]s in send order (a replay may batch many; Node commits one frame in one
//!   transaction).
//! - Spooled bodies (track, camera state, audio, embedding and motion messages) carry a persistent `seq` and are acked by
//!   Node with [`Ack`]. Live-only bodies (`hello`, `health`, `paused`, `behaviour.result`) have
//!   `seq: null` and are
//!   never replayed; see [`DaemonMessage::is_spooled`].
//! - The envelope `id` (UUID v7) is the idempotency key Node stores in `events_in`.
//! - Node to daemon: every text frame is one [`NodeMessage`].
//! - Times are UTC epoch milliseconds; boxes and points are normalised to the source frame
//!   (`0..=1`, see [`clamp_box`]).

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

/// Bumped on any incompatible wire change. Node closes the connection when `hello` reports a
/// different value (`PROTOCOL_VERSION` in `packages/shared/src/daemon/index.ts` must match).
/// 2: the main-stream small-dog pass (`mainInputUrl`, `tileFps`/`cropFps`, `CameraHealth.main`,
/// `TrackStats.hits`).
/// 3: audio (`audioInputUrl`, `DetectionSettings.audio`, `CameraHealth.audio`, `Hello.audioModel`,
/// `audio.state`, `bark.start`, `bark.end`).
/// 4: identity (`Sample.speed`, `TrackStats.maxSpeed`, `track.embedding`, `DetectionSettings.embed`,
/// `Hello.embedModel`, `Health.embed`).
/// 5: pose, behaviour and motion (`TrackEmbedding.purpose`/`pose`, `DetectionSettings.behaviour`,
/// `Hello.poseModel`/`behaviourHead`, `EmbedHealth.pose`/`behaviourQueued`/`behaviourDropped`,
/// `motion`, `behaviour.score`, `behaviour.result`).
/// 6: CUDA (`ActiveEp::Cuda`, `EpStatus.cuda`, `ModelEp` in `AudioModelInfo.ep`,
/// `EmbedHealth.ep` and `PoseHealth.ep`).
pub const PROTOCOL_VERSION: u32 = 6;

/// Keypoints of one [`BodyPose`] (AP-10K order: left eye, right eye, nose, neck, tail root,
/// left shoulder, elbow, front paw, right shoulder, elbow, front paw, left hip, knee, back paw,
/// right hip, knee, back paw).
pub const POSE_KEYPOINTS: usize = 17;
/// Kinematic and geometry values of one [`BehaviourStep`] (speed, box aspect, delta-y of the box
/// centre, box height change, posture lying/sitting/standing/other).
pub const BEHAVIOUR_KINEMATICS: usize = 8;
/// Most windows one `behaviour.score` request may carry.
pub const MAX_BEHAVIOUR_WINDOWS: usize = 64;
/// Most steps of one behaviour window.
pub const MAX_BEHAVIOUR_STEPS: usize = 16;
/// Length of the daemon's motion buckets (one `motion` message covers at most one bucket).
pub const MOTION_BUCKET_MS: u64 = 10_000;

/// A normalised `[x, y, w, h]` box (top-left corner, width, height) of the source frame.
pub type BBox = [f32; 4];

/// Clamps a box to the frame so it satisfies the `0..=1` checks of Node and the database.
pub fn clamp_box([x, y, w, h]: BBox) -> BBox {
    let left = x.clamp(0.0, 1.0);
    let top = y.clamp(0.0, 1.0);
    [left, top, w.clamp(0.0, 1.0 - left), h.clamp(0.0, 1.0 - top)]
}

// ---------------------------------------------------------------------------------------------
// Shared values

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum TrackClass {
    Dog,
    Cat,
    Person,
    Bird,
}

/// What the daemon is doing with one camera.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CameraState {
    Starting,
    Analysing,
    Paused,
    PtzMoving,
    StreamError,
    Disabled,
    Error,
}

/// Why a track ended (`daemon_restart` is added by Node only, never sent).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum EndReason {
    Lost,
    PtzMove,
    Paused,
    StreamLost,
    MaxDuration,
    Shutdown,
    Disabled,
}

/// The execution provider that runs inference right now (`none`: no usable model).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum ActiveEp {
    Coreml,
    Cuda,
    Cpu,
    None,
}

/// State of the background `CoreML` session (`off`: not wanted or not on macOS).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum CoremlState {
    Compiling,
    Ready,
    Failed,
    Off,
}

/// State of the background CUDA session (`off`: `ep` is not `cuda`; `failed` also when this
/// dd-daemon was built without CUDA).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum CudaState {
    Building,
    Ready,
    Failed,
    Off,
}

/// The detector's execution provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EpStatus {
    pub active: ActiveEp,
    pub coreml: CoremlState,
    pub cuda: CudaState,
    /// Last model or execution provider error (for example "model hash mismatch").
    pub error: Option<String>,
}

/// The execution provider of a model loaded once (embedder, pose model, audio tagger): what
/// runs it, and why the configured accelerated provider is not used when it fell back to the
/// CPU.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ModelEp {
    pub active: ActiveEp,
    pub error: Option<String>,
}

impl ModelEp {
    pub const fn cpu() -> Self {
        Self {
            active: ActiveEp::Cpu,
            error: None,
        }
    }
}

/// One tracked observation.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Sample {
    pub ts_ms: u64,
    #[serde(rename = "box")]
    pub bbox: BBox,
    pub score: f32,
    pub stationary: bool,
    /// Body lengths per second (`0..=50`).
    pub speed: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum ZoneEventKind {
    Enter,
    Exit,
}

/// A track entering or leaving an include zone (after the zone's inertia).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ZoneEvent {
    pub zone_id: i64,
    pub kind: ZoneEventKind,
    pub ts_ms: u64,
}

// ---------------------------------------------------------------------------------------------
// Daemon -> Node

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ModelInput {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ModelInfo {
    pub name: String,
    /// Lowercase hex sha256 the daemon expects (from its config).
    pub sha256: String,
    pub input: ModelInput,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CameraStatus {
    pub camera_id: String,
    pub state: CameraState,
}

/// First message of every connection, never spooled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Hello {
    pub protocol_version: u32,
    pub daemon_version: String,
    /// New for every daemon process start.
    pub boot_id: Uuid,
    pub model: ModelInfo,
    pub ep: EpStatus,
    pub cameras: Vec<CameraStatus>,
    /// The audio tagger (and optional head) in use, `null` when audio is not configured or its
    /// model failed to load.
    pub audio_model: Option<AudioModelInfo>,
    /// The embedder (and optional posture head) in use, `null` when none is configured or it
    /// failed to load.
    pub embed_model: Option<EmbedModelInfo>,
    /// The pose model (`RTMPose`), `null` when none is configured or it failed to load (missing
    /// file, wrong sha256).
    pub pose_model: Option<ModelInfo>,
    /// The behaviour head `behaviour.score` uses, `null` when none is loaded.
    pub behaviour_head: Option<BehaviourHeadInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackStart {
    pub track_id: Uuid,
    pub camera_id: String,
    pub class: TrackClass,
    pub start_ms: u64,
    pub preset_id: Option<i64>,
    pub pose_epoch: u64,
    pub first: Sample,
}

/// Batched samples and zone changes of one track (at most one per track per second).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackUpdate {
    pub track_id: Uuid,
    pub samples: Vec<Sample>,
    pub zones: Vec<ZoneEvent>,
    /// The track's new class, when it changed since `track.start` or the previous update
    /// (dog and cat tracks are classed by the score-weighted vote of their detections);
    /// null when unchanged.
    pub class: Option<TrackClass>,
}

/// Detections matched to a track, by the frames they came from: `sub` (the whole sub stream
/// frame), `tile` (a 2x2 tile pass over the main stream) and `crop` (a main stream crop that
/// follows a small track).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackHits {
    pub sub: u32,
    pub tile: u32,
    pub crop: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackStats {
    pub max_score: f32,
    pub median_score: f32,
    pub samples: u32,
    pub stationary_ms: u64,
    pub moving_ms: u64,
    pub hits: TrackHits,
    /// Highest speed of the track, in body lengths per second.
    pub max_speed: f32,
}

/// The highest-score observation of a track (Node cuts the thumbnail there).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BestSample {
    pub ts_ms: u64,
    #[serde(rename = "box")]
    pub bbox: BBox,
    pub score: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackEnd {
    pub track_id: Uuid,
    /// The track's final class. Dog and cat tracks are classed by the score-weighted vote of
    /// their detections, so it may differ from `track.start`'s class; Node keeps this one.
    pub class: TrackClass,
    pub end_ms: u64,
    pub reason: EndReason,
    pub stats: TrackStats,
    pub best: BestSample,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CameraStateChange {
    pub camera_id: String,
    pub state: CameraState,
    /// Why (for example "talk" for a pause, or the stream error text).
    pub reason: Option<String>,
    pub since_ms: u64,
}

/// What the daemon is doing with one camera's main stream (the small-dog tile and crop pass).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum MainState {
    /// `tileFps` is 0 for this camera.
    Off,
    /// Node has not given a `mainInputUrl` (the recorder is not steadily on the main stream).
    Gated,
    Starting,
    Analysing,
    StreamError,
    /// The active execution provider is the CPU one, which cannot afford the pass.
    CpuEp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MainHealth {
    pub state: MainState,
    /// Why (for example the stream error text).
    pub reason: Option<String>,
    /// Main stream frames decoded per second.
    pub fps_in: f64,
    /// 2x2 tile passes, crop inferences and all main stream inferences per second.
    pub tile_passes_per_s: f64,
    pub crops_per_s: f64,
    pub infer_per_s: f64,
    /// Tile passes skipped by the load governor (since the daemon started).
    pub tile_passes_skipped: u64,
    /// Frames dropped because their timestamp was behind the camera's last one.
    pub stale_frames: u64,
    /// Static false-positive mask entries in force now.
    pub static_masked: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CameraHealth {
    pub camera_id: String,
    pub state: CameraState,
    pub fps_in: f64,
    pub fps_inferred: f64,
    pub frames_dropped: u64,
    pub decode_restarts: u64,
    /// `null` until the camera has inferred a frame.
    pub infer_ms_p50: Option<f64>,
    pub infer_ms_p95: Option<f64>,
    pub last_frame_ms: Option<u64>,
    /// The main stream pass, `null` while the camera has none to report (for example disabled).
    pub main: Option<MainHealth>,
    /// The audio pipeline, `null` when the daemon has no audio configuration.
    pub audio: Option<AudioHealth>,
}

/// Where a crop embedded for identity came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum EmbedSource {
    Sub,
    Main,
}

/// The light a crop was taken in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Lighting {
    Day,
    Ir,
}

/// What the embedder is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum EmbedState {
    /// Disabled in the settings.
    Off,
    Ready,
    /// The model failed to load.
    NoModel,
    Error,
}

/// Posture scores of a crop (`0..=1`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Posture {
    pub lying: f32,
    pub sitting: f32,
    pub standing: f32,
    pub other: f32,
}

/// The posture head in use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HeadInfo {
    pub version: u32,
    /// Lowercase hex sha256 of the head file.
    pub sha256: String,
}

/// The embedder (and optional posture head) the daemon runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EmbedModelInfo {
    /// For example "dinov2-s" or "fake".
    pub name: String,
    /// Lowercase hex sha256 of the model file (all zeros for the fake embedder).
    pub sha256: String,
    pub dim: u32,
    pub posture_head: Option<HeadInfo>,
}

/// The behaviour head the daemon scores windows with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BehaviourHeadInfo {
    /// Format version of the head file.
    pub version: u32,
    /// Lowercase hex sha256 of the head file.
    pub sha256: String,
    /// Output classes in score order (for example `eating, digging, toileting, other`).
    pub classes: Vec<String>,
    /// Steps per window and their rate (a window spans `windowSteps / stepHz` seconds).
    pub window_steps: u32,
    pub step_hz: f32,
}

/// What the pose model is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PoseState {
    Ready,
    /// The model file is missing or failed to load.
    NoModel,
    /// The model file's sha256 is not the configured one; pose is disabled.
    WrongModel,
    Error,
}

/// The pose model's health (embeddings continue whatever its state).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PoseHealth {
    pub state: PoseState,
    /// Why (for example the load error).
    pub reason: Option<String>,
    /// Where the pose model runs (CPU when it has no model).
    pub ep: ModelEp,
    /// The last inference times in milliseconds (a ring, oldest first).
    pub infer_ms: Vec<f64>,
    /// Crops whose pose inference failed (since the daemon started).
    pub errors: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EmbedHealth {
    pub state: EmbedState,
    /// Why (for example the load error).
    pub reason: Option<String>,
    /// Where the embedder runs (CPU when it has no model).
    pub ep: ModelEp,
    /// Jobs waiting for the embed thread.
    pub queued: u32,
    pub embedded: u64,
    /// Jobs dropped because the queue was full.
    pub dropped: u64,
    pub crop_write_errors: u64,
    /// The last inference times in milliseconds (a ring, oldest first).
    pub infer_ms: Vec<f64>,
    /// The pose model, `null` when none is configured.
    pub pose: Option<PoseHealth>,
    /// Behaviour samples waiting for the embed thread, and dropped (queue full or over the
    /// behaviour rate cap) since the daemon started.
    pub behaviour_queued: u32,
    pub behaviour_dropped: u64,
}

/// Why a crop was embedded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum EmbedPurpose {
    /// An identity crop (it goes to the identity gallery and has a crop JPEG).
    Identity,
    /// A behaviour sample of a slow dog (no crop JPEG; Node keeps it for behaviour windows).
    Behaviour,
}

/// One `[x, y, score]` keypoint: `x`, `y` normalised to the source frame (`0..=1`), `score`
/// `0..=1`.
pub type Keypoint = [f32; 3];

/// The keypoints of one crop.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BodyPose {
    /// For example "rtmpose-m-ap10k" or "fake".
    pub model: String,
    /// Exactly [`POSE_KEYPOINTS`] keypoints in AP-10K order.
    pub keypoints: Vec<Keypoint>,
}

/// One crop embedded for identity or behaviour. Spooled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackEmbedding {
    pub track_id: Uuid,
    pub embedding_id: Uuid,
    pub ts_ms: u64,
    #[serde(rename = "box")]
    pub bbox: BBox,
    pub source: EmbedSource,
    pub lighting: Lighting,
    /// Height of the box in source pixels.
    pub px_h: u32,
    pub score: f32,
    pub stationary: bool,
    /// For example "dinov2-s" or "fake".
    pub model: String,
    /// Base64 (standard, padded) of `dim` f32 little-endian values, L2-normalised.
    pub vector: String,
    pub posture: Option<Posture>,
    /// Relative to the daemon's crop directory: `<camera>/<date>/<uuid>.jpg`. Always `null` for
    /// a behaviour sample.
    pub crop_path: Option<String>,
    pub purpose: EmbedPurpose,
    /// The crop's keypoints, `null` without a pose model or when its inference failed.
    pub pose: Option<BodyPose>,
}

/// Motion in one camera's sub stream over one bucket (at most [`MOTION_BUCKET_MS`], aligned to
/// it). Sent only for buckets with motion. Spooled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Motion {
    pub camera_id: String,
    pub start_ms: u64,
    pub end_ms: u64,
    /// Time with motion inside the bucket (`0..=endMs - startMs`).
    pub active_ms: u32,
    /// Highest changed-pixel fraction of a frame in the bucket (`0..=1`).
    pub peak: f32,
}

/// The scores of one window, in [`BehaviourHeadInfo::classes`] order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BehaviourWindowResult {
    pub window_id: String,
    /// Softmax scores (`0..=1`), `null` when the window could not be scored (wrong step count,
    /// bad vector).
    pub scores: Option<Vec<f32>>,
}

/// How a `behaviour.score` request went.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum BehaviourStatus {
    Ok,
    /// No behaviour head is loaded (or it does not match the loaded models).
    NoHead,
    /// Another request is still being scored; Node retries later.
    Busy,
    /// The request was refused (for example over [`MAX_BEHAVIOUR_WINDOWS`]).
    Invalid,
}

/// Reply to [`BehaviourScore`]. Never spooled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BehaviourResult {
    pub request_id: String,
    pub status: BehaviourStatus,
    /// Why (for `no_head`, `busy` and `invalid`).
    pub reason: Option<String>,
    /// The head that scored the windows, `null` unless `ok`.
    pub head_sha256: Option<String>,
    /// One entry per requested window, in request order (empty unless `ok`).
    pub results: Vec<BehaviourWindowResult>,
}

/// What the daemon is doing with one camera's audio.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AudioState {
    /// Disabled in the settings, or the camera has no audio stream URL.
    Off,
    Starting,
    Listening,
    StreamError,
    Paused,
    /// The tagger failed to load.
    NoModel,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AudioHealth {
    pub state: AudioState,
    pub chunks_in: u64,
    pub chunks_dropped: u64,
    pub restarts: u64,
    pub windows: u64,
    pub windows_gated: u64,
    pub infer_ms_p50: Option<f64>,
    pub infer_ms_p95: Option<f64>,
    pub level_dbfs_p50: Option<f32>,
    pub floor_dbfs: Option<f32>,
    pub last_chunk_ms: Option<u64>,
    /// The episode that is open now.
    pub open_episode: Option<Uuid>,
}

/// The audio tagger (and optional trained head) the daemon runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AudioModelInfo {
    pub name: String,
    /// Lowercase hex sha256 of the tagger model.
    pub sha256: String,
    pub head_version: Option<u32>,
    pub head_sha256: Option<String>,
    /// Where the tagger runs.
    pub ep: ModelEp,
}

/// The kind of sound an episode is classed as.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum BarkKind {
    Bark,
    Howl,
    Whine,
    Growl,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AudioStateChange {
    pub camera_id: String,
    pub state: AudioState,
    /// Why (for example `disabled`, `no_stream` or the stream error text).
    pub reason: Option<String>,
    pub at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BarkStart {
    pub episode_id: Uuid,
    pub camera_id: String,
    pub start_ms: u64,
    pub kind: BarkKind,
    /// The earlier episode this one continues (a split at the maximum duration).
    pub continuation_of: Option<Uuid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum BarkEndReason {
    Quiet,
    MaxDuration,
    Paused,
    StreamLost,
    Disabled,
    Shutdown,
}

/// The highest score of each kind (and of the general dog tag) over an episode.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct KindPeaks {
    pub bark: f32,
    pub howl: f32,
    pub whine: f32,
    pub growl: f32,
    pub dog: f32,
}

/// Per-window scores of an episode, quantised to `0..=255` (score x 255), one entry per window
/// from `first_ms` every `hop_ms`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WindowScores {
    pub hop_ms: u32,
    pub first_ms: u64,
    pub bark: Vec<u8>,
    pub howl: Vec<u8>,
    pub whine: Vec<u8>,
    pub growl: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BarkEnd {
    pub episode_id: Uuid,
    pub camera_id: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub kind: BarkKind,
    pub end_reason: BarkEndReason,
    pub continuation_of: Option<Uuid>,
    pub bark_count: u32,
    pub windows: u32,
    pub positive_windows: u32,
    pub peak_score: f32,
    pub peak_ms: u64,
    pub mean_score: f32,
    pub confidence: f32,
    pub peaks: KindPeaks,
    pub peak_dbfs: f32,
    pub clip_start_ms: u64,
    pub clip_end_ms: u64,
    pub scores: WindowScores,
    /// The tagger that scored it (for example "yamnet").
    pub tagger: String,
    pub head_version: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpoolHealth {
    pub bytes: u64,
    /// Timestamp of the oldest unacked message, `null` when the spool is empty.
    pub oldest_ms: Option<u64>,
    /// `track.update` messages not spooled because the spool was over its cap.
    pub dropped_updates: u64,
}

/// Sent every 10 s, never spooled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Health {
    pub cameras: Vec<CameraHealth>,
    pub ep: EpStatus,
    pub rss_bytes: u64,
    pub spool: SpoolHealth,
    /// The embedder, `null` when the daemon has no embedder configuration.
    pub embed: Option<EmbedHealth>,
}

/// Reply to [`Pause`] once the camera's tracks have ended and its ffmpeg has exited. Never
/// spooled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Paused {
    pub request_id: String,
    pub camera_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type")]
#[ts(export)]
pub enum DaemonMessage {
    #[serde(rename = "hello")]
    Hello(Hello),
    #[serde(rename = "track.start")]
    TrackStart(TrackStart),
    #[serde(rename = "track.update")]
    TrackUpdate(TrackUpdate),
    #[serde(rename = "track.end")]
    TrackEnd(TrackEnd),
    #[serde(rename = "camera.state")]
    CameraState(CameraStateChange),
    #[serde(rename = "health")]
    Health(Health),
    #[serde(rename = "paused")]
    Paused(Paused),
    #[serde(rename = "audio.state")]
    AudioState(AudioStateChange),
    #[serde(rename = "bark.start")]
    BarkStart(BarkStart),
    #[serde(rename = "bark.end")]
    BarkEnd(BarkEnd),
    #[serde(rename = "track.embedding")]
    TrackEmbedding(TrackEmbedding),
    #[serde(rename = "motion")]
    Motion(Motion),
    #[serde(rename = "behaviour.result")]
    BehaviourResult(BehaviourResult),
}

impl DaemonMessage {
    /// Whether the message goes through the spool (persistent `seq`, replayed until acked).
    pub fn is_spooled(&self) -> bool {
        matches!(
            self,
            Self::TrackStart(_)
                | Self::TrackUpdate(_)
                | Self::TrackEnd(_)
                | Self::CameraState(_)
                | Self::AudioState(_)
                | Self::BarkStart(_)
                | Self::BarkEnd(_)
                | Self::TrackEmbedding(_)
                | Self::Motion(_)
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DaemonEnvelope {
    /// Persistent spool sequence number (from 1), `null` for live-only bodies.
    pub seq: Option<u64>,
    /// UUID v7, the idempotency key.
    pub id: Uuid,
    pub ts_ms: u64,
    pub body: DaemonMessage,
}

/// One WebSocket text frame from the daemon: one or more envelopes in send order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DaemonFrame(pub Vec<DaemonEnvelope>);

// ---------------------------------------------------------------------------------------------
// Node -> daemon

/// Every spooled message with `seq <= up_to_seq` is committed by Node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Ack {
    pub up_to_seq: u64,
}

/// Per-kind score thresholds (`0..=1`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct KindThresholds {
    pub bark: f32,
    pub howl: f32,
    pub whine: f32,
    pub growl: f32,
}

/// Audio (bark) detection settings (global, or one camera's effective override).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AudioSettings {
    pub enabled: bool,
    pub thresholds: KindThresholds,
    /// Kinds that may open an episode.
    pub kinds: Vec<BarkKind>,
    /// Windows quieter than this level (dBFS, `-100..=0`) skip inference.
    pub gate_dbfs: f32,
    /// An episode opens when `open_windows` of the last `open_of` windows are positive.
    pub open_windows: u32,
    pub open_of: u32,
    /// An episode closes after this long without a positive window.
    pub close_quiet_ms: u32,
    /// Episodes of the same kind closer than this merge.
    pub merge_gap_ms: u32,
    /// An episode is split (and continued) at this duration.
    pub max_episode_ms: u32,
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            thresholds: KindThresholds {
                bark: 0.35,
                howl: 0.30,
                whine: 0.30,
                growl: 0.30,
            },
            kinds: vec![
                BarkKind::Bark,
                BarkKind::Howl,
                BarkKind::Whine,
                BarkKind::Growl,
            ],
            gate_dbfs: -50.0,
            open_windows: 3,
            open_of: 5,
            close_quiet_ms: 4000,
            merge_gap_ms: 5000,
            max_episode_ms: 1_800_000,
        }
    }
}

/// Identity embedding settings (global, or one camera's effective override).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EmbedSettings {
    pub enabled: bool,
    /// Gap between embeddings of one track for its first `burst`.
    pub interval_ms: u32,
    /// Gap after the burst, and while the track is stationary.
    pub steady_interval_ms: u32,
    pub stationary_interval_ms: u32,
    pub burst: u32,
    pub max_per_track: u32,
    /// Crops shorter than this (source pixels) are skipped.
    pub min_crop_px: u32,
    /// Daemon-wide cap on embeddings per second.
    pub max_per_second: f32,
}

impl Default for EmbedSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            interval_ms: 2000,
            steady_interval_ms: 10_000,
            stationary_interval_ms: 30_000,
            burst: 5,
            max_per_track: 24,
            min_crop_px: 64,
            max_per_second: 2.0,
        }
    }
}

/// Behaviour sampling: extra pose + embedding samples of slow dog tracks (global, or one camera's
/// effective override). Separate from the identity crops and their rate cap.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BehaviourSettings {
    /// Samples per second of one slow dog track (`0..=4`; 0 turns behaviour sampling off).
    pub sample_hz: f32,
    /// Daemon-wide cap on behaviour samples per second.
    pub max_per_second: f32,
    /// A track is slow (sampled) below this smoothed speed, in body lengths per second.
    pub max_speed: f32,
}

impl Default for BehaviourSettings {
    fn default() -> Self {
        Self {
            sample_hz: 2.0,
            max_per_second: 4.0,
            max_speed: 0.5,
        }
    }
}

/// Detection and spool settings (global, or one camera's effective override).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DetectionSettings {
    /// Classes that may start tracks.
    pub classes: Vec<TrackClass>,
    /// A detection may start a track at or above this score.
    pub min_score: f32,
    /// A track is confirmed when the median of its last 10 scores reaches this.
    pub threshold: f32,
    /// Bounding box area limits, as a fraction of the frame.
    pub min_area: f32,
    pub max_area: f32,
    /// Analysed frames per second while idle (2, 2.5, 5 or 10) and while a dog track is active.
    pub idle_fps: f32,
    pub active_fps: f32,
    /// Main stream 2x2 tile passes per second (0, 0.5, 1 or 2; 0 turns the main pass off).
    pub tile_fps: f32,
    /// Main stream crops per second while a small dog track is followed (2, 2.5 or 5).
    pub crop_fps: f32,
    /// Audio (bark) detection settings.
    pub audio: AudioSettings,
    /// Identity embedding settings.
    pub embed: EmbedSettings,
    /// Behaviour sampling settings.
    pub behaviour: BehaviourSettings,
    pub spool_max_mb: u32,
    pub spool_max_age_days: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum ZoneKind {
    Include,
    Exclude,
}

/// An enabled zone. It applies only while the camera is on `preset_id` (`null`: cameras without
/// PTZ).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Zone {
    pub zone_id: i64,
    pub camera_id: String,
    pub preset_id: Option<i64>,
    pub kind: ZoneKind,
    /// 3 to 32 normalised `[x, y]` points.
    pub polygon: Vec<[f32; 2]>,
    /// Consecutive processed frames inside (outside) before enter (exit).
    pub inertia: u32,
    /// Classes the zone applies to, `null` for all.
    pub classes: Option<Vec<TrackClass>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CameraPose {
    pub moving: bool,
    pub preset_id: Option<i64>,
    /// Node's per-camera pose counter.
    pub pose_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CameraConfig {
    pub camera_id: String,
    /// Loopback RTSP URL of the camera's sub stream (no credentials).
    pub input_url: String,
    /// Loopback RTSP URL of the camera's main stream (no credentials), `null` while Node gates the
    /// main pass off (the recorder is not steadily recording the main stream).
    pub main_input_url: Option<String>,
    /// Loopback RTSP URL of the camera's audio (the stream URL plus `?audio`, no credentials),
    /// `null` while Node gates audio off (no audio now).
    pub audio_input_url: Option<String>,
    pub enabled: bool,
    /// Paused for talk-back.
    pub paused: bool,
    pub pose: CameraPose,
    /// Effective per-camera settings, `null` to use the global ones.
    pub detection: Option<DetectionSettings>,
}

/// Full replacement of the daemon's runtime configuration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ConfigUpdate {
    pub rev: u64,
    pub settings: DetectionSettings,
    pub zones: Vec<Zone>,
    pub cameras: Vec<CameraConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Pose {
    pub camera_id: String,
    pub moving: bool,
    pub preset_id: Option<i64>,
    pub pose_epoch: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum PauseReason {
    Talk,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Pause {
    pub request_id: String,
    pub camera_id: String,
    pub reason: PauseReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Resume {
    pub camera_id: String,
}

/// One step of a behaviour window (one behaviour sample of the track).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BehaviourStep {
    /// Base64 (standard, padded) of the embedder's `dim` f32 little-endian values, L2-normalised
    /// (the `track.embedding` vector format).
    pub vector: String,
    /// [`POSE_KEYPOINTS`] keypoints normalised to the sample's box (`x`, `y` clamped to `0..=1`),
    /// `null` without a pose (the head sees zeros with score 0).
    pub keypoints: Option<Vec<Keypoint>>,
    /// [`BEHAVIOUR_KINEMATICS`] values, computed by Node exactly as in the training export.
    pub kinematics: Vec<f32>,
}

/// One window of a track: `windowSteps` steps at `stepHz`, oldest first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BehaviourWindow {
    /// Opaque id chosen by Node, echoed in the result (for example `<trackId>:<startMs>`).
    pub window_id: String,
    /// `null`: no sample at that step (inside the gap tolerance). The head skips it, as the
    /// trainer does; a window needs at least `windowSteps - 1` present steps, else its scores
    /// are `null`.
    pub steps: Vec<Option<BehaviourStep>>,
}

/// Scores windows with the loaded behaviour head; answered with [`BehaviourResult`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BehaviourScore {
    pub request_id: String,
    /// At most [`MAX_BEHAVIOUR_WINDOWS`].
    pub windows: Vec<BehaviourWindow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type")]
#[ts(export)]
pub enum NodeMessage {
    #[serde(rename = "ack")]
    Ack(Ack),
    #[serde(rename = "config")]
    Config(ConfigUpdate),
    #[serde(rename = "pose")]
    Pose(Pose),
    #[serde(rename = "pause")]
    Pause(Pause),
    #[serde(rename = "resume")]
    Resume(Resume),
    #[serde(rename = "behaviour.score")]
    BehaviourScore(BehaviourScore),
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const T0: u64 = 1_764_000_000_000;

    fn uuid(n: u128) -> Uuid {
        // Fixed v7-shaped ids so the fixtures file is deterministic.
        Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_0000 | n)
    }

    fn sample(ts_ms: u64) -> Sample {
        Sample {
            ts_ms,
            bbox: [0.25, 0.5, 0.125, 0.25],
            score: 0.875,
            stationary: false,
            speed: 0.5,
        }
    }

    fn settings() -> DetectionSettings {
        DetectionSettings {
            classes: vec![
                TrackClass::Dog,
                TrackClass::Cat,
                TrackClass::Person,
                TrackClass::Bird,
            ],
            min_score: 0.5,
            threshold: 0.7,
            min_area: 0.0004,
            max_area: 0.6,
            idle_fps: 5.0,
            active_fps: 10.0,
            tile_fps: 1.0,
            crop_fps: 5.0,
            audio: AudioSettings::default(),
            embed: EmbedSettings::default(),
            behaviour: BehaviourSettings::default(),
            spool_max_mb: 256,
            spool_max_age_days: 7,
        }
    }

    fn hello() -> Hello {
        Hello {
            protocol_version: PROTOCOL_VERSION,
            daemon_version: "0.1.0".into(),
            boot_id: uuid(2),
            model: ModelInfo {
                name: "rfdetr-n".into(),
                sha256: "0".repeat(64),
                input: ModelInput {
                    width: 384,
                    height: 384,
                },
            },
            ep: EpStatus {
                active: ActiveEp::Cpu,
                coreml: CoremlState::Compiling,
                cuda: CudaState::Off,
                error: None,
            },
            cameras: vec![CameraStatus {
                camera_id: "garden".into(),
                state: CameraState::Starting,
            }],
            audio_model: Some(AudioModelInfo {
                name: "yamnet".into(),
                sha256: "1".repeat(64),
                head_version: Some(2),
                head_sha256: Some("2".repeat(64)),
                ep: ModelEp {
                    active: ActiveEp::Cuda,
                    error: None,
                },
            }),
            embed_model: Some(EmbedModelInfo {
                name: "dinov2-s".into(),
                sha256: "3".repeat(64),
                dim: EMBED_DIM,
                posture_head: Some(HeadInfo {
                    version: 1,
                    sha256: "4".repeat(64),
                }),
            }),
            pose_model: Some(ModelInfo {
                name: "rtmpose-m-ap10k".into(),
                sha256: "5".repeat(64),
                input: ModelInput {
                    width: 256,
                    height: 256,
                },
            }),
            behaviour_head: Some(BehaviourHeadInfo {
                version: 1,
                sha256: "6".repeat(64),
                classes: vec![
                    "eating".into(),
                    "digging".into(),
                    "toileting".into(),
                    "other".into(),
                ],
                window_steps: 6,
                step_hz: 2.0,
            }),
        }
    }

    /// Deterministic keypoints inside the frame, scores in `0..=1`.
    #[allow(clippy::cast_precision_loss)]
    fn keypoints() -> Vec<Keypoint> {
        (0..POSE_KEYPOINTS)
            .map(|i| {
                let f = i as f32;
                [0.25 + f / 128.0, 0.5 + f / 256.0, 0.5 + f / 64.0]
            })
            .collect()
    }

    fn body_pose() -> BodyPose {
        BodyPose {
            model: "rtmpose-m-ap10k".into(),
            keypoints: keypoints(),
        }
    }

    const EMBED_DIM: u32 = 384;

    /// A deterministic unit-length vector of `EMBED_DIM` values.
    fn vector() -> Vec<f32> {
        let raw: Vec<f32> = (0..EMBED_DIM).map(|i| (i % 7) as f32 - 3.0).collect();
        let norm = raw.iter().map(|v| v * v).sum::<f32>().sqrt();
        raw.into_iter().map(|v| v / norm).collect()
    }

    fn encode_vector(v: &[f32]) -> String {
        let bytes: Vec<u8> = v.iter().flat_map(|x| x.to_le_bytes()).collect();
        base64_encode(&bytes)
    }

    const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    /// Standard padded base64 (kept local so the protocol tests need no extra dependency).
    fn base64_encode(bytes: &[u8]) -> String {
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let n = chunk
                .iter()
                .enumerate()
                .fold(0u32, |acc, (i, b)| acc | (u32::from(*b) << (16 - 8 * i)));
            for i in 0..4 {
                if i <= chunk.len() {
                    out.push(B64[((n >> (18 - 6 * i)) & 63) as usize] as char);
                } else {
                    out.push('=');
                }
            }
        }
        out
    }

    #[allow(clippy::cast_possible_truncation)]
    fn base64_decode(text: &str) -> Vec<u8> {
        let mut out = Vec::new();
        for chunk in text.as_bytes().chunks(4) {
            let mut n = 0u32;
            let mut pad = 0;
            for &c in chunk {
                n <<= 6;
                if c == b'=' {
                    pad += 1;
                } else {
                    n |= B64.iter().position(|&b| b == c).unwrap() as u32;
                }
            }
            for i in 0..3 - pad {
                out.push((n >> (16 - 8 * i)) as u8);
            }
        }
        out
    }

    fn embedding(vector: String) -> TrackEmbedding {
        TrackEmbedding {
            track_id: uuid(1),
            embedding_id: uuid(20),
            ts_ms: T0 + 2000,
            bbox: [0.25, 0.5, 0.125, 0.25],
            source: EmbedSource::Main,
            lighting: Lighting::Day,
            px_h: 270,
            score: 0.875,
            stationary: false,
            model: "dinov2-s".into(),
            vector,
            posture: Some(Posture {
                lying: 0.0625,
                sitting: 0.125,
                standing: 0.75,
                other: 0.0625,
            }),
            crop_path: Some(format!("garden/2025-11-24/{}.jpg", uuid(20))),
            purpose: EmbedPurpose::Identity,
            pose: Some(body_pose()),
        }
    }

    #[allow(clippy::too_many_lines)]
    fn health() -> Health {
        Health {
            cameras: vec![
                CameraHealth {
                    camera_id: "garden".into(),
                    state: CameraState::Analysing,
                    fps_in: 10.0,
                    fps_inferred: 5.0,
                    frames_dropped: 3,
                    decode_restarts: 1,
                    infer_ms_p50: Some(16.5),
                    infer_ms_p95: Some(32.25),
                    last_frame_ms: Some(T0),
                    main: Some(MainHealth {
                        state: MainState::Analysing,
                        reason: None,
                        fps_in: 5.0,
                        tile_passes_per_s: 1.0,
                        crops_per_s: 2.5,
                        infer_per_s: 6.5,
                        tile_passes_skipped: 2,
                        stale_frames: 1,
                        static_masked: 1,
                    }),
                    audio: Some(AudioHealth {
                        state: AudioState::Listening,
                        chunks_in: 900,
                        chunks_dropped: 1,
                        restarts: 0,
                        windows: 1800,
                        windows_gated: 1500,
                        infer_ms_p50: Some(9.5),
                        infer_ms_p95: Some(14.25),
                        level_dbfs_p50: Some(-52.5),
                        floor_dbfs: Some(-58.0),
                        last_chunk_ms: Some(T0),
                        open_episode: Some(uuid(9)),
                    }),
                },
                CameraHealth {
                    camera_id: "porch".into(),
                    state: CameraState::StreamError,
                    fps_in: 0.0,
                    fps_inferred: 0.0,
                    frames_dropped: 0,
                    decode_restarts: 4,
                    infer_ms_p50: None,
                    infer_ms_p95: None,
                    last_frame_ms: None,
                    main: None,
                    audio: None,
                },
                CameraHealth {
                    camera_id: "drive".into(),
                    state: CameraState::Analysing,
                    fps_in: 10.0,
                    fps_inferred: 5.0,
                    frames_dropped: 0,
                    decode_restarts: 0,
                    infer_ms_p50: Some(35.0),
                    infer_ms_p95: Some(41.5),
                    last_frame_ms: Some(T0),
                    main: Some(MainHealth {
                        state: MainState::Gated,
                        reason: Some("recorder not on main".into()),
                        fps_in: 0.0,
                        tile_passes_per_s: 0.0,
                        crops_per_s: 0.0,
                        infer_per_s: 0.0,
                        tile_passes_skipped: 0,
                        stale_frames: 0,
                        static_masked: 0,
                    }),
                    audio: Some(AudioHealth {
                        state: AudioState::NoModel,
                        chunks_in: 0,
                        chunks_dropped: 0,
                        restarts: 0,
                        windows: 0,
                        windows_gated: 0,
                        infer_ms_p50: None,
                        infer_ms_p95: None,
                        level_dbfs_p50: None,
                        floor_dbfs: None,
                        last_chunk_ms: None,
                        open_episode: None,
                    }),
                },
            ],
            ep: EpStatus {
                active: ActiveEp::None,
                coreml: CoremlState::Failed,
                cuda: CudaState::Off,
                error: Some("model hash mismatch".into()),
            },
            rss_bytes: 250_000_000,
            spool: SpoolHealth {
                bytes: 4096,
                oldest_ms: Some(T0),
                dropped_updates: 0,
            },
            embed: Some(EmbedHealth {
                state: EmbedState::Ready,
                reason: None,
                ep: ModelEp {
                    active: ActiveEp::Cuda,
                    error: None,
                },
                queued: 1,
                embedded: 120,
                dropped: 2,
                crop_write_errors: 0,
                infer_ms: vec![41.5, 39.25, 44.0],
                pose: Some(PoseHealth {
                    state: PoseState::Ready,
                    reason: None,
                    ep: ModelEp {
                        active: ActiveEp::Cpu,
                        error: Some("CUDA: no CUDA-capable device is detected".into()),
                    },
                    infer_ms: vec![18.5, 21.25],
                    errors: 1,
                }),
                behaviour_queued: 2,
                behaviour_dropped: 5,
            }),
        }
    }

    /// One message of every daemon kind (both camera health shapes, both seq shapes).
    #[allow(clippy::too_many_lines)]
    fn daemon_fixtures() -> Vec<DaemonEnvelope> {
        let track = uuid(1);
        let bodies = vec![
            DaemonMessage::Hello(hello()),
            DaemonMessage::TrackStart(TrackStart {
                track_id: track,
                camera_id: "garden".into(),
                class: TrackClass::Dog,
                start_ms: T0,
                preset_id: Some(3),
                pose_epoch: 7,
                first: sample(T0),
            }),
            DaemonMessage::TrackUpdate(TrackUpdate {
                track_id: track,
                samples: vec![
                    sample(T0 + 1000),
                    Sample {
                        stationary: true,
                        ..sample(T0 + 2000)
                    },
                ],
                zones: vec![
                    ZoneEvent {
                        zone_id: 4,
                        kind: ZoneEventKind::Enter,
                        ts_ms: T0 + 1000,
                    },
                    ZoneEvent {
                        zone_id: 4,
                        kind: ZoneEventKind::Exit,
                        ts_ms: T0 + 2000,
                    },
                ],
                class: None,
            }),
            DaemonMessage::TrackEnd(TrackEnd {
                track_id: track,
                class: TrackClass::Dog,
                end_ms: T0 + 60_000,
                reason: EndReason::PtzMove,
                stats: TrackStats {
                    max_score: 0.96875,
                    median_score: 0.875,
                    samples: 42,
                    stationary_ms: 20_000,
                    moving_ms: 40_000,
                    hits: TrackHits {
                        sub: 30,
                        tile: 4,
                        crop: 8,
                    },
                    max_speed: 2.5,
                },
                best: BestSample {
                    ts_ms: T0 + 5000,
                    bbox: [0.0, 0.0, 1.0, 1.0],
                    score: 0.96875,
                },
            }),
            DaemonMessage::CameraState(CameraStateChange {
                camera_id: "garden".into(),
                state: CameraState::Paused,
                reason: Some("talk".into()),
                since_ms: T0,
            }),
            DaemonMessage::Health(health()),
            DaemonMessage::Paused(Paused {
                request_id: "req-1".into(),
                camera_id: "garden".into(),
            }),
            DaemonMessage::AudioState(AudioStateChange {
                camera_id: "garden".into(),
                state: AudioState::Off,
                reason: Some("no_stream".into()),
                at_ms: T0,
            }),
            DaemonMessage::BarkStart(BarkStart {
                episode_id: uuid(10),
                camera_id: "garden".into(),
                start_ms: T0 + 1000,
                kind: BarkKind::Bark,
                continuation_of: None,
            }),
            DaemonMessage::BarkEnd(BarkEnd {
                episode_id: uuid(10),
                camera_id: "garden".into(),
                start_ms: T0 + 1000,
                end_ms: T0 + 9000,
                kind: BarkKind::Bark,
                end_reason: BarkEndReason::MaxDuration,
                continuation_of: Some(uuid(11)),
                bark_count: 5,
                windows: 4,
                positive_windows: 3,
                peak_score: 0.875,
                peak_ms: T0 + 3000,
                mean_score: 0.5,
                confidence: 0.75,
                peaks: KindPeaks {
                    bark: 0.875,
                    howl: 0.0625,
                    whine: 0.125,
                    growl: 0.25,
                    dog: 0.9375,
                },
                peak_dbfs: -18.5,
                clip_start_ms: T0,
                clip_end_ms: T0 + 10_000,
                scores: WindowScores {
                    hop_ms: 480,
                    first_ms: T0 + 1000,
                    bark: vec![10, 200, 255, 120],
                    howl: vec![0, 1, 2, 0],
                    whine: vec![5, 5, 5, 5],
                    growl: vec![0, 0, 40, 0],
                },
                tagger: "yamnet".into(),
                head_version: Some(2),
            }),
            DaemonMessage::TrackEmbedding(embedding(encode_vector(&vector()))),
            // A hello without an embedder, a health without an embed block.
            DaemonMessage::Hello(Hello {
                embed_model: None,
                ..hello()
            }),
            DaemonMessage::Hello(Hello {
                embed_model: Some(EmbedModelInfo {
                    name: "fake".into(),
                    sha256: "0".repeat(64),
                    dim: EMBED_DIM,
                    posture_head: None,
                }),
                ..hello()
            }),
            DaemonMessage::Health(Health {
                embed: None,
                ..health()
            }),
            DaemonMessage::Health(Health {
                embed: Some(EmbedHealth {
                    state: EmbedState::NoModel,
                    reason: Some("model hash mismatch".into()),
                    ep: ModelEp::cpu(),
                    queued: 0,
                    embedded: 0,
                    dropped: 0,
                    crop_write_errors: 3,
                    infer_ms: vec![],
                    pose: Some(PoseHealth {
                        state: PoseState::WrongModel,
                        reason: Some("pose model hash mismatch".into()),
                        ep: ModelEp::cpu(),
                        infer_ms: vec![],
                        errors: 0,
                    }),
                    behaviour_queued: 0,
                    behaviour_dropped: 0,
                }),
                ..health()
            }),
            // 15..: protocol v5.
            DaemonMessage::Motion(Motion {
                camera_id: "garden".into(),
                start_ms: T0 + 10_000,
                end_ms: T0 + 20_000,
                active_ms: 4500,
                peak: 0.125,
            }),
            // A behaviour sample: no crop, no posture head, no pose.
            DaemonMessage::TrackEmbedding(TrackEmbedding {
                embedding_id: uuid(21),
                source: EmbedSource::Sub,
                lighting: Lighting::Ir,
                posture: None,
                crop_path: None,
                purpose: EmbedPurpose::Behaviour,
                pose: None,
                ..embedding(encode_vector(&vector()))
            }),
            DaemonMessage::BehaviourResult(BehaviourResult {
                request_id: "beh-1".into(),
                status: BehaviourStatus::Ok,
                reason: None,
                head_sha256: Some("6".repeat(64)),
                results: vec![
                    BehaviourWindowResult {
                        window_id: format!("{}:{}", uuid(1), T0),
                        scores: Some(vec![0.625, 0.125, 0.125, 0.125]),
                    },
                    BehaviourWindowResult {
                        window_id: format!("{}:{}", uuid(1), T0 + 1000),
                        scores: None,
                    },
                ],
            }),
            DaemonMessage::BehaviourResult(BehaviourResult {
                request_id: "beh-2".into(),
                status: BehaviourStatus::NoHead,
                reason: Some("no behaviour head loaded".into()),
                head_sha256: None,
                results: vec![],
            }),
            // A hello without pose model and behaviour head.
            DaemonMessage::Hello(Hello {
                pose_model: None,
                behaviour_head: None,
                ..hello()
            }),
            // Protocol v6: the detector on CUDA; CUDA failed while the CPU serves.
            DaemonMessage::Health(Health {
                ep: EpStatus {
                    active: ActiveEp::Cuda,
                    coreml: CoremlState::Off,
                    cuda: CudaState::Ready,
                    error: None,
                },
                ..health()
            }),
            DaemonMessage::Hello(Hello {
                ep: EpStatus {
                    active: ActiveEp::Cpu,
                    coreml: CoremlState::Off,
                    cuda: CudaState::Failed,
                    error: Some("this dd-daemon was built without CUDA support".into()),
                },
                ..hello()
            }),
        ];
        let mut seq = 0;
        bodies
            .into_iter()
            .enumerate()
            .map(|(i, body)| {
                let seq = body.is_spooled().then(|| {
                    seq += 1;
                    seq
                });
                DaemonEnvelope {
                    seq,
                    id: uuid(100 + i as u128),
                    ts_ms: T0 + i as u64,
                    body,
                }
            })
            .collect()
    }

    /// One message of every Node kind.
    #[allow(clippy::too_many_lines)]
    fn node_fixtures() -> Vec<NodeMessage> {
        vec![
            NodeMessage::Ack(Ack { up_to_seq: 4 }),
            NodeMessage::Config(ConfigUpdate {
                rev: 2,
                settings: settings(),
                zones: vec![
                    Zone {
                        zone_id: 4,
                        camera_id: "garden".into(),
                        preset_id: Some(3),
                        kind: ZoneKind::Include,
                        polygon: vec![[0.0, 0.0], [1.0, 0.0], [0.5, 1.0]],
                        inertia: 3,
                        classes: Some(vec![TrackClass::Dog]),
                    },
                    Zone {
                        zone_id: 5,
                        camera_id: "porch".into(),
                        preset_id: None,
                        kind: ZoneKind::Exclude,
                        polygon: vec![[0.125, 0.125], [0.25, 0.125], [0.25, 0.25]],
                        inertia: 1,
                        classes: None,
                    },
                ],
                cameras: vec![
                    CameraConfig {
                        camera_id: "garden".into(),
                        input_url: "rtsp://127.0.0.1:8554/garden_sub?video".into(),
                        main_input_url: Some("rtsp://127.0.0.1:8554/garden_main?video".into()),
                        audio_input_url: Some("rtsp://127.0.0.1:8554/garden_sub?audio".into()),
                        enabled: true,
                        paused: false,
                        pose: CameraPose {
                            moving: false,
                            preset_id: Some(3),
                            pose_epoch: 7,
                        },
                        detection: Some(DetectionSettings {
                            threshold: 0.8,
                            tile_fps: 0.0,
                            crop_fps: 2.5,
                            audio: AudioSettings {
                                enabled: false,
                                ..AudioSettings::default()
                            },
                            ..settings()
                        }),
                    },
                    CameraConfig {
                        camera_id: "porch".into(),
                        input_url: "rtsp://127.0.0.1:8554/porch_sub?video".into(),
                        main_input_url: None,
                        audio_input_url: None,
                        enabled: false,
                        paused: true,
                        pose: CameraPose {
                            moving: false,
                            preset_id: None,
                            pose_epoch: 0,
                        },
                        detection: None,
                    },
                ],
            }),
            NodeMessage::Pose(Pose {
                camera_id: "garden".into(),
                moving: true,
                preset_id: None,
                pose_epoch: 8,
            }),
            NodeMessage::Pause(Pause {
                request_id: "req-1".into(),
                camera_id: "garden".into(),
                reason: PauseReason::Talk,
            }),
            NodeMessage::Resume(Resume {
                camera_id: "garden".into(),
            }),
            NodeMessage::BehaviourScore(BehaviourScore {
                request_id: "beh-1".into(),
                windows: vec![
                    BehaviourWindow {
                        window_id: format!("{}:{}", uuid(1), T0),
                        steps: (0..6)
                            .map(|i| {
                                (i != 3).then(|| BehaviourStep {
                                    vector: encode_vector(&vector()),
                                    keypoints: (i % 2 == 0).then(keypoints),
                                    kinematics: vec![
                                        0.25, 1.5, -0.0625, 0.0, 0.125, 0.125, 0.625, 0.125,
                                    ],
                                })
                            })
                            .collect(),
                    },
                    BehaviourWindow {
                        window_id: format!("{}:{}", uuid(1), T0 + 1000),
                        steps: vec![None; 6],
                    },
                ],
            }),
        ]
    }

    fn round_trip<T>(value: &T) -> serde_json::Value
    where
        T: Serialize + for<'de> Deserialize<'de> + PartialEq + std::fmt::Debug,
    {
        let json = serde_json::to_string(value).unwrap();
        let back: T = serde_json::from_str(&json).unwrap();
        assert_eq!(&back, value, "round trip of {json}");
        serde_json::from_str(&json).unwrap()
    }

    #[test]
    fn daemon_messages_round_trip() {
        let fixtures = daemon_fixtures();
        for envelope in &fixtures {
            round_trip(envelope);
        }
        round_trip(&DaemonFrame(fixtures));
    }

    #[test]
    fn node_messages_round_trip() {
        for message in &node_fixtures() {
            round_trip(message);
        }
    }

    #[test]
    fn wire_shape() {
        let fixtures = daemon_fixtures();
        let start = round_trip(&fixtures[1]);
        assert_eq!(start["seq"], 1);
        assert_eq!(start["tsMs"], T0 + 1);
        assert_eq!(start["body"]["type"], "track.start");
        assert_eq!(start["body"]["trackId"], uuid(1).to_string());
        assert_eq!(start["body"]["presetId"], 3);
        assert_eq!(start["body"]["first"]["box"][1], 0.5);
        let hello = round_trip(&fixtures[0]);
        assert!(hello["seq"].is_null());
        assert_eq!(hello["body"]["protocolVersion"], PROTOCOL_VERSION);
        let end = round_trip(&fixtures[3]);
        assert_eq!(end["body"]["reason"], "ptz_move");
        assert_eq!(end["body"]["stats"]["hits"]["crop"], 8);
        let health = round_trip(&fixtures[5]);
        let cams = &health["body"]["cameras"];
        assert_eq!(cams[0]["main"]["state"], "analysing");
        assert_eq!(cams[0]["main"]["tilePassesPerS"], 1.0);
        assert!(cams[0]["main"]["reason"].is_null());
        assert!(cams[1]["main"].is_null());
        assert_eq!(cams[2]["main"]["state"], "gated");
        assert_eq!(hello["body"]["audioModel"]["headVersion"], 2);
        let audio = &cams[0]["audio"];
        assert_eq!(audio["state"], "listening");
        assert_eq!(audio["windowsGated"], 1500);
        assert!(cams[1]["audio"].is_null());
        assert_eq!(cams[2]["audio"]["state"], "no_model");
        let state = round_trip(&fixtures[7]);
        assert_eq!(state["body"]["type"], "audio.state");
        assert_eq!(state["body"]["atMs"], T0);
        let bark_start = round_trip(&fixtures[8]);
        assert_eq!(bark_start["body"]["type"], "bark.start");
        assert_eq!(bark_start["body"]["kind"], "bark");
        assert!(bark_start["body"]["continuationOf"].is_null());
        let bark_end = round_trip(&fixtures[9]);
        assert_eq!(bark_end["body"]["type"], "bark.end");
        assert_eq!(bark_end["body"]["endReason"], "max_duration");
        assert_eq!(bark_end["body"]["peaks"]["dog"], 0.9375);
        assert_eq!(bark_end["body"]["scores"]["bark"][2], 255);
        assert_eq!(start["body"]["first"]["speed"], 0.5);
        assert_eq!(end["body"]["stats"]["maxSpeed"], 2.5);
        assert_eq!(hello["body"]["embedModel"]["name"], "dinov2-s");
        assert_eq!(hello["body"]["embedModel"]["dim"], 384);
        assert_eq!(hello["body"]["embedModel"]["postureHead"]["version"], 1);
        assert!(round_trip(&fixtures[11])["body"]["embedModel"].is_null());
        assert!(round_trip(&fixtures[12])["body"]["embedModel"]["postureHead"].is_null());
        assert_eq!(health["body"]["embed"]["state"], "ready");
        assert_eq!(health["body"]["embed"]["cropWriteErrors"], 0);
        assert!(round_trip(&fixtures[13])["body"]["embed"].is_null());
        assert_eq!(
            round_trip(&fixtures[14])["body"]["embed"]["state"],
            "no_model"
        );
        let embedding = round_trip(&fixtures[10]);
        assert!(embedding["seq"].is_u64());
        assert_eq!(embedding["body"]["type"], "track.embedding");
        assert_eq!(embedding["body"]["source"], "main");
        assert_eq!(embedding["body"]["lighting"], "day");
        assert_eq!(embedding["body"]["pxH"], 270);
        assert_eq!(embedding["body"]["posture"]["standing"], 0.75);
        assert_eq!(embedding["body"]["box"][1], 0.5);
        let settings = round_trip(&node_fixtures()[1]);
        assert_eq!(settings["settings"]["embed"]["intervalMs"], 2000);
        assert_eq!(settings["settings"]["embed"]["maxPerSecond"], 2.0);
        assert_eq!(
            serde_json::to_value(EmbedState::NoModel).unwrap(),
            "no_model"
        );
        assert_eq!(serde_json::to_value(Lighting::Ir).unwrap(), "ir");
        let frame = round_trip(&DaemonFrame(fixtures));
        assert!(frame.is_array());

        let config = round_trip(&node_fixtures()[1]);
        assert_eq!(config["settings"]["tileFps"], 1.0);
        assert_eq!(config["settings"]["cropFps"], 5.0);
        assert_eq!(config["cameras"][0]["detection"]["tileFps"], 0.0);
        assert_eq!(
            config["cameras"][0]["mainInputUrl"],
            "rtsp://127.0.0.1:8554/garden_main?video"
        );
        assert!(config["cameras"][1]["mainInputUrl"].is_null());
        assert_eq!(
            config["cameras"][0]["audioInputUrl"],
            "rtsp://127.0.0.1:8554/garden_sub?audio"
        );
        assert!(config["cameras"][1]["audioInputUrl"].is_null());
        assert_eq!(config["settings"]["audio"]["gateDbfs"], -50.0);
        assert_eq!(config["settings"]["audio"]["thresholds"]["bark"], 0.35f32);
        assert_eq!(config["settings"]["audio"]["kinds"][0], "bark");
        assert_eq!(config["cameras"][0]["detection"]["audio"]["enabled"], false);
        let cpu_ep = serde_json::to_value(MainState::CpuEp).unwrap();
        assert_eq!(cpu_ep, "cpu_ep");

        let ack: NodeMessage = serde_json::from_str(r#"{"type":"ack","upToSeq":9}"#).unwrap();
        assert_eq!(ack, NodeMessage::Ack(Ack { up_to_seq: 9 }));
        let pause = round_trip(&node_fixtures()[3]);
        assert_eq!(pause["type"], "pause");
        assert_eq!(pause["reason"], "talk");
        assert!(serde_json::from_str::<NodeMessage>(r#"{"type":"nope"}"#).is_err());
    }

    #[test]
    fn wire_shape_v5() {
        let fixtures = daemon_fixtures();
        let hello = round_trip(&fixtures[0]);
        assert_eq!(hello["body"]["poseModel"]["input"]["width"], 256);
        assert_eq!(hello["body"]["behaviourHead"]["windowSteps"], 6);
        assert_eq!(hello["body"]["behaviourHead"]["stepHz"], 2.0);
        assert_eq!(hello["body"]["behaviourHead"]["classes"][2], "toileting");
        let bare = round_trip(&fixtures[19]);
        assert!(bare["body"]["poseModel"].is_null());
        assert!(bare["body"]["behaviourHead"].is_null());

        let identity = round_trip(&fixtures[10]);
        assert_eq!(identity["body"]["purpose"], "identity");
        assert_eq!(identity["body"]["pose"]["model"], "rtmpose-m-ap10k");
        let kps = identity["body"]["pose"]["keypoints"].as_array().unwrap();
        assert_eq!(kps.len(), POSE_KEYPOINTS);
        assert_eq!(kps[0].as_array().unwrap().len(), 3);
        let behaviour = round_trip(&fixtures[16]);
        assert_eq!(behaviour["body"]["type"], "track.embedding");
        assert_eq!(behaviour["body"]["purpose"], "behaviour");
        assert!(behaviour["body"]["cropPath"].is_null());
        assert!(behaviour["body"]["pose"].is_null());
        assert!(behaviour["seq"].is_u64());

        let motion = round_trip(&fixtures[15]);
        assert_eq!(motion["body"]["type"], "motion");
        assert!(motion["seq"].is_u64());
        assert_eq!(motion["body"]["activeMs"], 4500);
        assert_eq!(motion["body"]["peak"], 0.125);

        let health = round_trip(&fixtures[5]);
        assert_eq!(health["body"]["embed"]["pose"]["state"], "ready");
        assert_eq!(health["body"]["embed"]["behaviourQueued"], 2);
        assert_eq!(health["body"]["embed"]["behaviourDropped"], 5);
        assert_eq!(
            round_trip(&fixtures[14])["body"]["embed"]["pose"]["state"],
            "wrong_model"
        );

        let result = round_trip(&fixtures[17]);
        assert!(result["seq"].is_null());
        assert_eq!(result["body"]["type"], "behaviour.result");
        assert_eq!(result["body"]["status"], "ok");
        assert_eq!(result["body"]["results"][0]["scores"][0], 0.625);
        assert!(result["body"]["results"][1]["scores"].is_null());
        assert_eq!(round_trip(&fixtures[18])["body"]["status"], "no_head");

        let config = round_trip(&node_fixtures()[1]);
        assert_eq!(config["settings"]["behaviour"]["sampleHz"], 2.0);
        assert_eq!(config["settings"]["behaviour"]["maxPerSecond"], 4.0);
        assert_eq!(config["settings"]["behaviour"]["maxSpeed"], 0.5);
        let score = round_trip(&node_fixtures()[5]);
        assert_eq!(score["type"], "behaviour.score");
        let steps = score["windows"][0]["steps"].as_array().unwrap();
        assert_eq!(steps.len(), 6);
        assert!(steps[3].is_null());
        assert!(steps[1]["keypoints"].is_null());
        assert_eq!(
            steps[0]["kinematics"].as_array().unwrap().len(),
            BEHAVIOUR_KINEMATICS
        );
        assert_eq!(
            serde_json::to_value(BehaviourStatus::NoHead).unwrap(),
            "no_head"
        );
        assert_eq!(
            serde_json::to_value(PoseState::WrongModel).unwrap(),
            "wrong_model"
        );
    }

    #[test]
    fn only_live_messages_skip_the_spool() {
        let spooled: Vec<bool> = daemon_fixtures()
            .iter()
            .map(|e| e.body.is_spooled())
            .collect();
        assert_eq!(
            spooled,
            [
                false, true, true, true, true, false, false, true, true, true, true, false, false,
                false, false, true, true, false, false, false, false, false
            ]
        );
    }

    #[test]
    #[allow(clippy::chunks_exact_to_as_chunks)]
    fn vector_round_trips_through_base64() {
        let original = vector();
        let encoded = encode_vector(&original);
        // ceil(dim * 4 / 3) rounded up to a multiple of 4, padded.
        let bytes = original.len() * 4;
        assert_eq!(encoded.len(), bytes.div_ceil(3) * 4);
        let raw = base64_decode(&encoded);
        assert_eq!(raw.len(), bytes);
        let back: Vec<f32> = raw
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        assert_eq!(back, original);
        let norm = back.iter().map(|v| v * v).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-5);
    }

    #[test]
    fn embed_settings_defaults_match_the_design() {
        let d = EmbedSettings::default();
        assert!(d.enabled);
        assert_eq!(
            (
                d.interval_ms,
                d.steady_interval_ms,
                d.stationary_interval_ms
            ),
            (2000, 10_000, 30_000)
        );
        assert_eq!((d.burst, d.max_per_track, d.min_crop_px), (5, 24, 64));
        assert!((d.max_per_second - 2.0).abs() < f32::EPSILON);
    }

    #[test]
    fn clamp_box_keeps_boxes_inside_the_frame() {
        assert_eq!(clamp_box([0.25, 0.5, 0.5, 0.25]), [0.25, 0.5, 0.5, 0.25]);
        assert_eq!(clamp_box([-0.5, 0.5, 2.0, 0.75]), [0.0, 0.5, 1.0, 0.5]);
        assert_eq!(clamp_box([1.5, 0.0, 0.25, -1.0]), [1.0, 0.0, 0.0, 0.0]);
    }

    /// Writes `fixtures.json` next to the ts-rs output; its name matches the `export_bindings`
    /// filter of `pnpm bindings`, so it is regenerated (and drift-checked) with the types.
    #[test]
    fn export_bindings_fixtures() {
        let dir = std::env::var_os("TS_RS_EXPORT_DIR").map_or_else(
            || {
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../packages/shared/src/daemon/generated")
            },
            PathBuf::from,
        );
        std::fs::create_dir_all(&dir).unwrap();
        let fixtures = serde_json::json!({
            "protocolVersion": PROTOCOL_VERSION,
            "daemon": daemon_fixtures(),
            "node": node_fixtures(),
        });
        let mut text = serde_json::to_string_pretty(&fixtures).unwrap();
        text.push('\n');
        std::fs::write(dir.join("fixtures.json"), text).unwrap();
    }
}

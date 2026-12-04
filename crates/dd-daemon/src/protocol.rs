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
//! - Spooled bodies (track and camera state messages) carry a persistent `seq` and are acked by
//!   Node with [`Ack`]. Live-only bodies (`hello`, `health`, `paused`) have `seq: null` and are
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
pub const PROTOCOL_VERSION: u32 = 3;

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EpStatus {
    pub active: ActiveEp,
    pub coreml: CoremlState,
    /// Last model or execution provider error (for example "model hash mismatch").
    pub error: Option<String>,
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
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
            }),
        }
    }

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
                error: Some("model hash mismatch".into()),
            },
            rss_bytes: 250_000_000,
            spool: SpoolHealth {
                bytes: 4096,
                oldest_ms: Some(T0),
                dropped_updates: 0,
            },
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
    fn only_live_messages_skip_the_spool() {
        let spooled: Vec<bool> = daemon_fixtures()
            .iter()
            .map(|e| e.body.is_spooled())
            .collect();
        assert_eq!(
            spooled,
            [
                false, true, true, true, true, false, false, true, true, true
            ]
        );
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

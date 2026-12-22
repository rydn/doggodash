//! The daemon's config file, `<data_dir>/run/dd-daemon.json`, written by Node (0600, atomic
//! rename, no secrets: the bearer token is only in the `DD_DAEMON_TOKEN` environment variable).
//!
//! The shape is `DaemonConfigFile` in `apps/server/src/analytics/daemon-config.ts`: camelCase,
//! nothing optional. `runtime` is the same [`ConfigUpdate`] Node sends as the `config` message,
//! so a daemon restart while Node is busy starts from the latest settings, zones, poses and
//! talk-back pauses. This module also converts the protocol's settings and zones into the
//! tracker's and the sampler's types.

use std::path::{Path, PathBuf};

use dd_ingest::{HwAccel, MAIN_CANVAS, SamplerConfig};
use dd_vision::classes::ObjectClass;
use dd_vision::detector::EpPreference;
use dd_vision::session::{CudaOptions, DEFAULT_CUDA_MEM_LIMIT_MB};
use dd_vision::track::{self, ClassFilter, FilterSettings, Point};
use serde::{Deserialize, Serialize};

use crate::protocol::{
    ConfigUpdate, DetectionSettings, PROTOCOL_VERSION, TrackClass, Zone, ZoneKind,
};

/// Format version of the config file this daemon reads (`DAEMON_CONFIG_VERSION` in Node).
pub const CONFIG_VERSION: u32 = 1;

/// ONNX Runtime intra-op threads when the file does not say (the CPU fallback needs more to
/// keep up with two cameras; see the P2 measurements).
pub const DEFAULT_INTRA_THREADS: usize = 2;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listen {
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfig {
    pub path: PathBuf,
    /// Lowercase hex sha256 the model file must have.
    pub sha256: String,
}

/// `logLevel`: the tracing filter of the daemon's stderr log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Off,
    Error,
    Warn,
    #[default]
    Info,
    Debug,
    Trace,
}

impl LogLevel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
            Self::Debug => "debug",
            Self::Trace => "trace",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonConfig {
    pub version: u32,
    pub protocol_version: u32,
    pub listen: Listen,
    pub model: ModelConfig,
    pub ep: EpPreference,
    pub hwaccel: HwAccel,
    /// The ffmpeg binary; a bare name is looked up in `PATH`.
    pub ffmpeg: PathBuf,
    pub log_level: LogLevel,
    /// Decoder of the main stream pass (the 2x2 tiles); defaults to `videotoolbox` on macOS and
    /// software decode elsewhere (Node always writes it; the default covers older files).
    #[serde(default = "default_main_hwaccel")]
    pub main_hwaccel: HwAccel,
    /// Runs the main stream pass on the CPU execution provider too (tests; production waits for
    /// `CoreML`, the CPU one cannot afford it).
    #[serde(default)]
    pub main_on_cpu: bool,
    pub coreml_cache_dir: PathBuf,
    pub spool_dir: PathBuf,
    /// ONNX Runtime intra-op threads (not written by Node yet; defaults to 2).
    #[serde(default)]
    pub intra_threads: Option<usize>,
    /// Bark detection's tagger; absent means no audio at all (`audio: null` in health, no
    /// `audio.state`, `Hello.audioModel` null).
    #[serde(default)]
    pub audio: Option<AudioDaemonConfig>,
    /// Identity embeddings; absent means none at all (`embed: null` in health,
    /// `Hello.embedModel` null).
    #[serde(default)]
    pub embedder: Option<EmbedderDaemonConfig>,
    /// The CUDA runtime (`cuda` feature builds; Node always writes it, other builds ignore
    /// it). A `cuda` build without it loads `libonnxruntime.so` from `ORT_DYLIB_PATH` or the
    /// loader path and the CUDA libraries from the loader path.
    #[serde(default)]
    pub cuda: Option<CudaDaemonConfig>,
    pub runtime: ConfigUpdate,
}

/// The `cuda` block: where the pinned CUDA 12 ONNX Runtime and the CUDA/cuDNN libraries are,
/// and how sessions use the GPU.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CudaDaemonConfig {
    /// Absolute; holds `libonnxruntime.so` and the libraries `tools/fetch-cuda` extracts
    /// (`<data_dir>/lib/cuda` by default).
    pub lib_dir: PathBuf,
    #[serde(default)]
    pub device_id: u32,
    /// Arena cap of each CUDA session in MiB (every session has its own arena).
    #[serde(default = "default_cuda_mem_limit_mb")]
    pub mem_limit_mb: u32,
}

const fn default_cuda_mem_limit_mb() -> u32 {
    DEFAULT_CUDA_MEM_LIMIT_MB
}

impl CudaDaemonConfig {
    pub fn validate(&self) -> Result<(), String> {
        if !self.lib_dir.is_absolute() {
            return Err("cuda.libDir must be absolute".to_owned());
        }
        if !(64..=65_536).contains(&self.mem_limit_mb) {
            return Err("cuda.memLimitMb must be 64..65536".to_owned());
        }
        if self.device_id > 15 {
            return Err("cuda.deviceId must be 0..15".to_owned());
        }
        Ok(())
    }

    /// `libonnxruntime.so` in [`Self::lib_dir`].
    pub fn runtime_library(&self) -> PathBuf {
        self.lib_dir.join("libonnxruntime.so")
    }

    pub const fn options(&self) -> CudaOptions {
        CudaOptions {
            device_id: self.device_id,
            mem_limit_mb: self.mem_limit_mb,
        }
    }
}

/// ONNX Runtime intra-op threads of the embedder when the file does not say.
pub const DEFAULT_EMBED_INTRA_THREADS: usize = 1;

/// The `embedder` block: the crop embedder, the optional posture head and where crops go.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedderDaemonConfig {
    pub embedder: EmbedderKind,
    #[serde(default)]
    pub posture_head: Option<ModelConfig>,
    /// Pose keypoints on every embedded crop (phase 6); absent or `null` means none
    /// (`health.embed.pose` null, `Hello.poseModel` null).
    #[serde(default)]
    pub pose: Option<PoseKind>,
    /// The behaviour head (`tools/behaviour-head` JSON) `behaviour.score` uses; absent or
    /// `null` means none (`Hello.behaviourHead` null, every request answered `no_head`).
    #[serde(default)]
    pub behaviour_head: Option<ModelConfig>,
    /// Absolute; crop JPEGs go to `<cropDir>/<camera>/<YYYY-MM-DD>/<embeddingId>.jpg`.
    pub crop_dir: PathBuf,
    /// `cpu` (default), `auto` (`CoreML` when it builds, else the CPU) or `cuda` (CUDA when it
    /// builds, else the CPU with the reason in health). The pose model follows it.
    #[serde(default)]
    pub ep: EmbedEp,
    /// ONNX Runtime intra-op threads of the embedder (defaults to 1).
    #[serde(default)]
    pub intra_threads: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum EmbedderKind {
    /// `DINOv2-S` (`models/dinov2-s.onnx`), refused unless its sha256 matches.
    Dinov2 { path: PathBuf, sha256: String },
    /// The deterministic model-free fake (tests, fake camera).
    Fake,
}

/// The pose estimator of the `embedder` block. It shares the embedder's `ep` and threads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum PoseKind {
    /// `RTMPose-m` AP-10K (`models/rtmpose-m-ap10k.onnx`): a missing file is `no_model`, another
    /// sha256 `wrong_model`; embeddings continue either way.
    Rtmpose { path: PathBuf, sha256: String },
    /// The deterministic model-free fake (tests, fake camera).
    Fake,
}

/// The execution provider of a model loaded once: the embedder and pose model, and the audio
/// tagger (which treats `auto` as `cpu`: `CoreML` gains nothing on `YAMNet`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbedEp {
    #[default]
    Cpu,
    Auto,
    Cuda,
}

impl EmbedderDaemonConfig {
    /// Checks the block. An invalid block does not refuse the whole config: the daemon runs
    /// without embeddings and reports `error` with this message.
    pub fn validate(&self) -> Result<(), String> {
        if let EmbedderKind::Dinov2 { sha256, .. } = &self.embedder
            && !is_sha256(sha256)
        {
            return Err("embedder.embedder.sha256 must be 64 lowercase hex characters".to_owned());
        }
        if self
            .posture_head
            .as_ref()
            .is_some_and(|h| !is_sha256(&h.sha256))
        {
            return Err(
                "embedder.postureHead.sha256 must be 64 lowercase hex characters".to_owned(),
            );
        }
        if self
            .behaviour_head
            .as_ref()
            .is_some_and(|h| !is_sha256(&h.sha256))
        {
            return Err(
                "embedder.behaviourHead.sha256 must be 64 lowercase hex characters".to_owned(),
            );
        }
        if let Some(PoseKind::Rtmpose { sha256, .. }) = &self.pose
            && !is_sha256(sha256)
        {
            return Err("embedder.pose.sha256 must be 64 lowercase hex characters".to_owned());
        }
        if !self.crop_dir.is_absolute() {
            return Err("embedder.cropDir must be absolute".to_owned());
        }
        if self.intra_threads.is_some_and(|n| n == 0 || n > 64) {
            return Err("embedder.intraThreads must be 1..64".to_owned());
        }
        Ok(())
    }

    pub fn intra_threads(&self) -> usize {
        self.intra_threads.unwrap_or(DEFAULT_EMBED_INTRA_THREADS)
    }
}

/// ONNX Runtime intra-op threads of the audio tagger when the file does not say.
pub const DEFAULT_AUDIO_INTRA_THREADS: usize = 1;

/// The `audio` block: which tagger scores the camera audio, and the optional bark head.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDaemonConfig {
    pub tagger: TaggerConfig,
    #[serde(default)]
    pub head: Option<ModelConfig>,
    /// ONNX Runtime intra-op threads of the tagger (defaults to 1).
    #[serde(default)]
    pub intra_threads: Option<usize>,
    /// `cpu` (default; `auto` too) or `cuda`.
    #[serde(default)]
    pub ep: EmbedEp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum TaggerConfig {
    /// `YAMNet` (`models/yamnet.onnx`), refused unless its sha256 matches.
    Yamnet { path: PathBuf, sha256: String },
    /// The deterministic test fake that scores a marker frequency (fake camera, tests).
    Tone { marker_hz: f32 },
}

impl AudioDaemonConfig {
    /// Checks the block. An invalid block does not refuse the whole config: the daemon runs
    /// without audio and reports `no_model` with this error.
    pub fn validate(&self) -> Result<(), String> {
        match &self.tagger {
            TaggerConfig::Yamnet { sha256, .. } if !is_sha256(sha256) => {
                return Err("audio.tagger.sha256 must be 64 lowercase hex characters".to_owned());
            }
            TaggerConfig::Tone { marker_hz } if !(100.0..=7000.0).contains(marker_hz) => {
                return Err("audio.tagger.markerHz must be 100..7000".to_owned());
            }
            _ => {}
        }
        if self.head.as_ref().is_some_and(|h| !is_sha256(&h.sha256)) {
            return Err("audio.head.sha256 must be 64 lowercase hex characters".to_owned());
        }
        if self.intra_threads.is_some_and(|n| n == 0 || n > 64) {
            return Err("audio.intraThreads must be 1..64".to_owned());
        }
        Ok(())
    }

    pub fn intra_threads(&self) -> usize {
        self.intra_threads.unwrap_or(DEFAULT_AUDIO_INTRA_THREADS)
    }
}

/// 64 lowercase hex characters.
pub fn is_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

const fn default_main_hwaccel() -> HwAccel {
    if cfg!(target_os = "macos") {
        HwAccel::VideoToolbox
    } else {
        HwAccel::None
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("reading {path}: {source}")]
    Read {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("parsing {path}: {source}")]
    Parse {
        path: PathBuf,
        source: serde_json::Error,
    },
    #[error("invalid config: {0}")]
    Invalid(String),
}

impl DaemonConfig {
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let text = std::fs::read_to_string(path).map_err(|source| ConfigError::Read {
            path: path.to_owned(),
            source,
        })?;
        let config: Self = serde_json::from_str(&text).map_err(|source| ConfigError::Parse {
            path: path.to_owned(),
            source,
        })?;
        config.validate()?;
        Ok(config)
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        let invalid = |m: String| Err(ConfigError::Invalid(m));
        if self.version != CONFIG_VERSION {
            return invalid(format!(
                "config version {} (this daemon reads {CONFIG_VERSION})",
                self.version
            ));
        }
        if self.protocol_version != PROTOCOL_VERSION {
            return invalid(format!(
                "protocol version {} (this daemon speaks {PROTOCOL_VERSION})",
                self.protocol_version
            ));
        }
        if self.listen.host != "127.0.0.1" {
            return invalid("listen.host must be 127.0.0.1".to_owned());
        }
        if !is_sha256(&self.model.sha256) {
            return invalid("model.sha256 must be 64 lowercase hex characters".to_owned());
        }
        if self.intra_threads.is_some_and(|n| n > 64) {
            return invalid("intraThreads must be at most 64".to_owned());
        }
        if let Some(Err(e)) = self.cuda.as_ref().map(CudaDaemonConfig::validate) {
            return invalid(e);
        }
        Ok(())
    }

    pub fn intra_threads(&self) -> usize {
        self.intra_threads.unwrap_or(DEFAULT_INTRA_THREADS)
    }

    /// Device and arena cap for every CUDA session (the defaults without a `cuda` block).
    pub fn cuda_options(&self) -> CudaOptions {
        self.cuda
            .as_ref()
            .map_or_else(CudaOptions::default, CudaDaemonConfig::options)
    }

    /// Model name for `hello` (the file stem, e.g. `rfdetr-n`).
    pub fn model_name(&self) -> String {
        self.model
            .path
            .file_stem()
            .map_or_else(|| "model".to_owned(), |s| s.to_string_lossy().into_owned())
    }
}

pub const fn object_class(class: TrackClass) -> ObjectClass {
    match class {
        TrackClass::Dog => ObjectClass::Dog,
        TrackClass::Cat => ObjectClass::Cat,
        TrackClass::Person => ObjectClass::Person,
        TrackClass::Bird => ObjectClass::Bird,
    }
}

pub const fn track_class(class: ObjectClass) -> TrackClass {
    match class {
        ObjectClass::Dog => TrackClass::Dog,
        ObjectClass::Cat => TrackClass::Cat,
        ObjectClass::Person => TrackClass::Person,
        ObjectClass::Bird => TrackClass::Bird,
    }
}

/// The tracker's filters for one camera's effective settings.
pub fn filter_settings(settings: &DetectionSettings) -> FilterSettings<ObjectClass> {
    FilterSettings::new(ClassFilter {
        min_area: f64::from(settings.min_area),
        max_area: f64::from(settings.max_area),
        min_score: f64::from(settings.min_score),
        threshold: f64::from(settings.threshold),
    })
}

/// Classes that may be tracked on a camera.
pub fn classes(settings: &DetectionSettings) -> Vec<ObjectClass> {
    settings.classes.iter().copied().map(object_class).collect()
}

/// The sampler's rates; invalid rates fall back to the defaults (5 idle, 10 active).
pub fn sampler_config(settings: &DetectionSettings) -> SamplerConfig {
    let config = SamplerConfig {
        idle_fps: f64::from(settings.idle_fps),
        active_fps: f64::from(settings.active_fps),
    };
    match config.validate() {
        Ok(()) => config,
        Err(e) => {
            tracing::warn!(error = %e, "invalid sampler rates, using the defaults");
            SamplerConfig::default()
        }
    }
}

/// The main stream sampler's rates (idle = `tileFps`, active = `cropFps`, at most the canvas's
/// decode rate), or why the main stream pass does not run: `tileFps` 0 turns it off, and invalid
/// rates keep it off rather than guessing.
pub fn main_sampler_config(settings: &DetectionSettings) -> Result<SamplerConfig, String> {
    if settings.tile_fps <= 0.0 {
        return Err("tileFps 0".to_owned());
    }
    let config = SamplerConfig {
        idle_fps: f64::from(settings.tile_fps),
        active_fps: f64::from(settings.crop_fps),
    };
    config
        .validate_for(MAIN_CANVAS.decode_fps)
        .map(|()| config)
        .map_err(|e| {
            tracing::warn!(error = %e, "invalid main stream rates, main stream pass off");
            format!("invalid main stream rates: {e}")
        })
}

/// The tracker's zones of one camera.
pub fn camera_zones(zones: &[Zone], camera_id: &str) -> Vec<track::Zone<ObjectClass>> {
    zones
        .iter()
        .filter(|z| z.camera_id == camera_id)
        .map(|z| track::Zone {
            id: z.zone_id,
            preset_id: z.preset_id,
            kind: match z.kind {
                ZoneKind::Include => track::ZoneKind::Include,
                ZoneKind::Exclude => track::ZoneKind::Exclude,
            },
            polygon: z
                .polygon
                .iter()
                .map(|[x, y]| Point::new(f64::from(*x), f64::from(*y)))
                .collect(),
            inertia: z.inertia,
            classes: z
                .classes
                .as_ref()
                .map(|c| c.iter().copied().map(object_class).collect()),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) const SAMPLE: &str = r#"{
      "version": 1,
      "protocolVersion": 6,
      "listen": { "host": "127.0.0.1", "port": 1986 },
      "model": { "path": "/data/models/rfdetr-n.onnx", "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
      "ep": "auto",
      "hwaccel": "none",
      "ffmpeg": "ffmpeg",
      "logLevel": "info",
      "coremlCacheDir": "/data/analytics/coreml-cache",
      "spoolDir": "/data/analytics/spool",
      "runtime": {
        "rev": 3,
        "settings": { "classes": ["dog", "cat", "person", "bird"], "minScore": 0.5, "threshold": 0.7,
          "minArea": 0.0004, "maxArea": 0.6, "idleFps": 5, "activeFps": 10, "tileFps": 1, "cropFps": 5,
          "audio": { "enabled": true, "thresholds": { "bark": 0.35, "howl": 0.3, "whine": 0.3, "growl": 0.3 },
            "kinds": ["bark", "howl", "whine", "growl"], "gateDbfs": -50, "openWindows": 3, "openOf": 5,
            "closeQuietMs": 4000, "mergeGapMs": 5000, "maxEpisodeMs": 1800000 },
          "embed": { "enabled": true, "intervalMs": 2000, "steadyIntervalMs": 10000, "stationaryIntervalMs": 30000,
            "burst": 5, "maxPerTrack": 24, "minCropPx": 64, "maxPerSecond": 2 },
          "behaviour": { "sampleHz": 2, "maxPerSecond": 4, "maxSpeed": 0.5 },
          "spoolMaxMb": 256, "spoolMaxAgeDays": 7 },
        "zones": [ { "zoneId": 4, "cameraId": "garden", "presetId": null, "kind": "include",
          "polygon": [[0, 0], [1, 0], [1, 1]], "inertia": 3, "classes": ["dog"] } ],
        "cameras": [ { "cameraId": "garden", "inputUrl": "rtsp://127.0.0.1:8554/garden_sub?video",
          "mainInputUrl": null, "audioInputUrl": null, "enabled": true, "paused": false, "pose": { "moving": false, "presetId": null, "poseEpoch": 0 },
          "detection": null } ]
      }
    }"#;

    #[test]
    fn parses_the_node_config_file() {
        let c: DaemonConfig = serde_json::from_str(SAMPLE).unwrap();
        c.validate().unwrap();
        assert_eq!(c.listen.port, 1986);
        assert_eq!(c.ep, EpPreference::Auto);
        assert_eq!(c.hwaccel, HwAccel::None);
        assert_eq!(c.intra_threads(), DEFAULT_INTRA_THREADS);
        assert_eq!(c.model_name(), "rfdetr-n");
        let main_default = if cfg!(target_os = "macos") {
            HwAccel::VideoToolbox
        } else {
            HwAccel::None
        };
        assert_eq!(c.main_hwaccel, main_default);
        assert!(!c.main_on_cpu);
        assert_eq!(c.cuda, None);
        assert_eq!(c.cuda_options(), CudaOptions::default());
        assert_eq!(c.runtime.cameras.len(), 1);
        let zones = camera_zones(&c.runtime.zones, "garden");
        assert_eq!(zones.len(), 1);
        assert_eq!(zones[0].classes, Some(vec![ObjectClass::Dog]));
        assert_eq!(camera_zones(&c.runtime.zones, "porch").len(), 0);
        let s = sampler_config(&c.runtime.settings);
        assert!((s.idle_fps - 5.0).abs() < f64::EPSILON);
    }

    #[test]
    fn rejects_wrong_versions_hosts_and_hashes() {
        let base: DaemonConfig = serde_json::from_str(SAMPLE).unwrap();
        let mut c = base.clone();
        c.version = 2;
        assert!(c.validate().is_err());
        let mut c = base.clone();
        c.protocol_version = 9;
        assert!(c.validate().is_err());
        let mut c = base.clone();
        c.listen.host = "0.0.0.0".into();
        assert!(c.validate().is_err());
        let mut c = base;
        c.model.sha256 = "ABC".into();
        assert!(c.validate().is_err());
    }

    #[test]
    fn invalid_rates_fall_back_to_defaults() {
        let c: DaemonConfig = serde_json::from_str(SAMPLE).unwrap();
        let mut s = c.runtime.settings;
        s.idle_fps = 20.0;
        assert_eq!(sampler_config(&s), SamplerConfig::default());
    }

    #[test]
    fn main_rates_come_from_tile_and_crop_fps() {
        let c: DaemonConfig = serde_json::from_str(SAMPLE).unwrap();
        let mut s = c.runtime.settings;
        let m = main_sampler_config(&s).unwrap();
        assert!((m.idle_fps - 1.0).abs() < f64::EPSILON);
        assert!((m.active_fps - 5.0).abs() < f64::EPSILON);
        s.tile_fps = 0.5;
        s.crop_fps = 2.5;
        assert!(main_sampler_config(&s).is_ok());
        s.tile_fps = 0.0;
        assert_eq!(main_sampler_config(&s), Err("tileFps 0".to_owned()));
        s.tile_fps = 1.0;
        s.crop_fps = 10.0;
        assert!(
            main_sampler_config(&s).is_err(),
            "crop fps above the canvas rate"
        );
    }

    #[test]
    fn main_decoder_and_cpu_override_are_read() {
        let text = SAMPLE.replace(
            r#""logLevel": "info","#,
            r#""logLevel": "info", "mainHwaccel": "none", "mainOnCpu": true,"#,
        );
        let c: DaemonConfig = serde_json::from_str(&text).unwrap();
        assert_eq!(c.main_hwaccel, HwAccel::None);
        assert!(c.main_on_cpu);
    }

    #[test]
    fn audio_block_is_optional_and_validated() {
        let c: DaemonConfig = serde_json::from_str(SAMPLE).unwrap();
        assert_eq!(c.audio, None);
        let text = SAMPLE.replace(
            r#""spoolDir": "/data/analytics/spool","#,
            r#""spoolDir": "/data/analytics/spool",
              "audio": { "tagger": { "kind": "yamnet", "path": "/data/models/yamnet.onnx",
                "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
                "head": null },"#,
        );
        let c: DaemonConfig = serde_json::from_str(&text).unwrap();
        c.validate().unwrap();
        let audio = c.audio.unwrap();
        audio.validate().unwrap();
        assert_eq!(audio.intra_threads(), DEFAULT_AUDIO_INTRA_THREADS);
        assert!(matches!(audio.tagger, TaggerConfig::Yamnet { .. }));
        assert_eq!(audio.ep, EmbedEp::Cpu);

        let tone: AudioDaemonConfig = serde_json::from_str(
            r#"{ "tagger": { "kind": "tone", "markerHz": 1000 }, "head": null, "intraThreads": 2, "ep": "cuda" }"#,
        )
        .unwrap();
        assert_eq!(tone.tagger, TaggerConfig::Tone { marker_hz: 1000.0 });
        assert_eq!(tone.intra_threads(), 2);
        assert_eq!(tone.ep, EmbedEp::Cuda);
        tone.validate().unwrap();

        let mut bad = tone.clone();
        bad.tagger = TaggerConfig::Tone { marker_hz: 20.0 };
        assert!(bad.validate().is_err());
        let mut bad = tone.clone();
        bad.tagger = TaggerConfig::Yamnet {
            path: "/m.onnx".into(),
            sha256: "ABC".into(),
        };
        assert!(bad.validate().is_err());
        let mut bad = tone.clone();
        bad.head = Some(ModelConfig {
            path: "/h.json".into(),
            sha256: "x".into(),
        });
        assert!(bad.validate().is_err());
        let mut bad = tone;
        bad.intra_threads = Some(0);
        assert!(bad.validate().is_err());
    }

    #[test]
    fn cuda_block_is_optional_and_validated() {
        let text = SAMPLE
            .replace(r#""ep": "auto","#, r#""ep": "cuda","#)
            .replace(
                r#""spoolDir": "/data/analytics/spool","#,
                r#""spoolDir": "/data/analytics/spool",
              "cuda": { "libDir": "/data/lib/cuda", "deviceId": 0, "memLimitMb": 2560 },"#,
            );
        let c: DaemonConfig = serde_json::from_str(&text).unwrap();
        c.validate().unwrap();
        assert_eq!(c.ep, EpPreference::Cuda);
        let cuda = c.cuda.clone().unwrap();
        assert_eq!(
            cuda.runtime_library(),
            PathBuf::from("/data/lib/cuda/libonnxruntime.so")
        );
        assert_eq!(
            c.cuda_options(),
            CudaOptions {
                device_id: 0,
                mem_limit_mb: 2560
            }
        );
        // deviceId and memLimitMb have defaults.
        let minimal: CudaDaemonConfig =
            serde_json::from_str(r#"{ "libDir": "/data/lib/cuda" }"#).unwrap();
        assert_eq!(minimal.options(), CudaOptions::default());
        for bad in [
            CudaDaemonConfig {
                lib_dir: "lib/cuda".into(),
                ..cuda.clone()
            },
            CudaDaemonConfig {
                mem_limit_mb: 0,
                ..cuda.clone()
            },
            CudaDaemonConfig {
                device_id: 99,
                ..cuda.clone()
            },
        ] {
            assert!(bad.validate().is_err(), "{bad:?}");
            let mut config = c.clone();
            config.cuda = Some(bad);
            assert!(config.validate().is_err());
        }
        // The embedder and audio take `cuda` too.
        assert_eq!(
            serde_json::from_str::<EmbedEp>(r#""cuda""#).unwrap(),
            EmbedEp::Cuda
        );
    }

    #[test]
    fn embedder_block_is_optional_and_validated() {
        let c: DaemonConfig = serde_json::from_str(SAMPLE).unwrap();
        assert_eq!(c.embedder, None);
        let text = SAMPLE.replace(
            r#""spoolDir": "/data/analytics/spool","#,
            r#""spoolDir": "/data/analytics/spool",
              "embedder": { "embedder": { "kind": "dinov2", "path": "/data/models/dinov2-s.onnx",
                "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
                "postureHead": null, "pose": { "kind": "rtmpose", "path": "/data/models/rtmpose-m-ap10k.onnx",
                "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
                "cropDir": "/data/analytics/crops", "ep": "auto", "intraThreads": 1 },"#,
        );
        let c: DaemonConfig = serde_json::from_str(&text).unwrap();
        c.validate().unwrap();
        let e = c.embedder.unwrap();
        e.validate().unwrap();
        assert_eq!(e.ep, EmbedEp::Auto);
        assert_eq!(e.intra_threads(), 1);
        assert!(matches!(e.embedder, EmbedderKind::Dinov2 { .. }));
        assert!(matches!(e.pose, Some(PoseKind::Rtmpose { .. })));

        let fake: EmbedderDaemonConfig =
            serde_json::from_str(r#"{ "embedder": { "kind": "fake" }, "cropDir": "/tmp/crops" }"#)
                .unwrap();
        assert_eq!(fake.embedder, EmbedderKind::Fake);
        assert_eq!(fake.ep, EmbedEp::Cpu);
        assert_eq!(fake.posture_head, None);
        assert_eq!(fake.pose, None);
        assert_eq!(fake.behaviour_head, None);
        assert_eq!(fake.intra_threads(), DEFAULT_EMBED_INTRA_THREADS);
        fake.validate().unwrap();

        let mut bad = fake.clone();
        bad.crop_dir = "crops".into();
        assert!(bad.validate().is_err());
        let mut bad = fake.clone();
        bad.embedder = EmbedderKind::Dinov2 {
            path: "/m.onnx".into(),
            sha256: "ABC".into(),
        };
        assert!(bad.validate().is_err());
        let mut bad = fake.clone();
        bad.posture_head = Some(ModelConfig {
            path: "/h.json".into(),
            sha256: "x".into(),
        });
        assert!(bad.validate().is_err());
        let mut bad = fake.clone();
        bad.pose = Some(PoseKind::Rtmpose {
            path: "/p.onnx".into(),
            sha256: "nope".into(),
        });
        assert!(bad.validate().is_err());
        let mut bad = fake.clone();
        bad.behaviour_head = Some(ModelConfig {
            path: "/b.json".into(),
            sha256: "x".into(),
        });
        assert!(bad.validate().is_err());
        let mut ok = fake.clone();
        ok.pose = Some(PoseKind::Fake);
        ok.behaviour_head = Some(ModelConfig {
            path: "/b.json".into(),
            sha256: "0".repeat(64),
        });
        ok.validate().unwrap();
        let mut bad = fake;
        bad.intra_threads = Some(0);
        assert!(bad.validate().is_err());
    }

    #[test]
    fn class_mapping_round_trips() {
        for c in ObjectClass::ALL {
            assert_eq!(object_class(track_class(c)), c);
        }
    }
}

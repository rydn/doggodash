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
    /// Decoder of the main stream pass (the 2x2 tiles); defaults to `videotoolbox`.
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
    pub runtime: ConfigUpdate,
}

const fn default_main_hwaccel() -> HwAccel {
    HwAccel::VideoToolbox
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
        let sha = &self.model.sha256;
        if sha.len() != 64
            || !sha
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return invalid("model.sha256 must be 64 lowercase hex characters".to_owned());
        }
        if self.intra_threads.is_some_and(|n| n > 64) {
            return invalid("intraThreads must be at most 64".to_owned());
        }
        Ok(())
    }

    pub fn intra_threads(&self) -> usize {
        self.intra_threads.unwrap_or(DEFAULT_INTRA_THREADS)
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
      "protocolVersion": 2,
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
          "minArea": 0.0004, "maxArea": 0.6, "idleFps": 5, "activeFps": 10, "tileFps": 1, "cropFps": 5, "spoolMaxMb": 256, "spoolMaxAgeDays": 7 },
        "zones": [ { "zoneId": 4, "cameraId": "garden", "presetId": null, "kind": "include",
          "polygon": [[0, 0], [1, 0], [1, 1]], "inertia": 3, "classes": ["dog"] } ],
        "cameras": [ { "cameraId": "garden", "inputUrl": "rtsp://127.0.0.1:8554/garden_sub?video",
          "mainInputUrl": null, "enabled": true, "paused": false, "pose": { "moving": false, "presetId": null, "poseEpoch": 0 },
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
        assert_eq!(c.main_hwaccel, HwAccel::VideoToolbox);
        assert!(!c.main_on_cpu);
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
    fn class_mapping_round_trips() {
        for c in ObjectClass::ALL {
            assert_eq!(object_class(track_class(c)), c);
        }
    }
}

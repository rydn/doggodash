//! Health: per-camera counters published by the pipeline, the execution provider status, and the
//! `health` report (every 10 s over the WebSocket, and on `GET /v1/health`).
//!
//! The pipeline publishes cumulative counters ([`CameraSnapshot`]); a report turns them into rates
//! over the time since the previous report.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use serde::Serialize;
use uuid::Uuid;

use crate::embed::EmbedMonitor;
use crate::protocol::{
    ActiveEp, AudioHealth, CameraHealth, CameraState, CameraStatus, CoremlState, CudaState,
    EpStatus, Health, MainHealth, MainState, ModelEp, SpoolHealth,
};

/// Inference times kept per camera for the percentiles.
pub const INFER_WINDOW: usize = 256;

/// Cumulative counters of one camera, as the pipeline last published them.
#[derive(Debug, Clone, PartialEq)]
pub struct CameraSnapshot {
    pub camera_id: String,
    pub state: CameraState,
    pub frames_decoded: u64,
    pub frames_inferred: u64,
    pub frames_dropped: u64,
    pub decode_restarts: u64,
    pub last_frame_ms: Option<u64>,
    /// Recent inference times, ms (at most [`INFER_WINDOW`]).
    pub infer_ms: Vec<f64>,
    /// The main stream pass, `None` when there is nothing to report (camera disabled).
    pub main: Option<MainSnapshot>,
}

/// Cumulative counters of one camera's main stream pass.
#[derive(Debug, Clone, PartialEq)]
pub struct MainSnapshot {
    pub state: MainState,
    pub reason: Option<String>,
    pub frames_decoded: u64,
    pub tile_passes: u64,
    pub crops: u64,
    /// Every main stream inference (tiles and crops).
    pub inferred: u64,
    pub tile_passes_skipped: u64,
    pub stale_frames: u64,
    pub static_masked: u32,
}

impl MainSnapshot {
    pub const fn new(state: MainState, reason: Option<String>) -> Self {
        Self {
            state,
            reason,
            frames_decoded: 0,
            tile_passes: 0,
            crops: 0,
            inferred: 0,
            tile_passes_skipped: 0,
            stale_frames: 0,
            static_masked: 0,
        }
    }

    const fn counters(&self) -> [u64; 4] {
        [
            self.frames_decoded,
            self.tile_passes,
            self.crops,
            self.inferred,
        ]
    }
}

impl CameraSnapshot {
    pub fn new(camera_id: &str, state: CameraState) -> Self {
        Self {
            camera_id: camera_id.to_owned(),
            state,
            frames_decoded: 0,
            frames_inferred: 0,
            frames_dropped: 0,
            decode_restarts: 0,
            last_frame_ms: None,
            infer_ms: Vec::new(),
            main: None,
        }
    }
}

#[derive(Debug)]
struct Inner {
    ep: EpStatus,
    cameras: Vec<CameraSnapshot>,
    /// (decoded, inferred) at the previous report, per camera.
    previous: HashMap<String, (u64, u64)>,
    /// Main stream (decoded, tile passes, crops, inferred) at the previous report, per camera.
    previous_main: HashMap<String, [u64; 4]>,
    previous_ms: Option<u64>,
    last: Option<Health>,
    /// Audio health per camera, as the `dd-audio` thread last published it. Empty when the
    /// daemon has no audio config, so every camera reports `audio: null`.
    audio: HashMap<String, AudioHealth>,
    /// The embedder's counters; `None` without an embedder config (`embed: null`).
    embed: Option<Arc<EmbedMonitor>>,
}

/// Shared between the pipeline (writer), the hub (reports) and the HTTP health route.
#[derive(Debug, Clone)]
pub struct HealthState {
    inner: Arc<Mutex<Inner>>,
    boot_id: Uuid,
    started_ms: u64,
}

/// `GET /v1/health` body.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHealth {
    pub status: &'static str,
    pub boot_id: Uuid,
    pub protocol_version: u32,
    pub daemon_version: &'static str,
    pub uptime_ms: u64,
    pub ep: EpStatus,
    pub cameras: Vec<CameraStatus>,
    /// The latest periodic report, `null` before the first.
    pub health: Option<Health>,
}

impl HealthState {
    pub fn new(ep: EpStatus, boot_id: Uuid, started_ms: u64) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                ep,
                cameras: Vec::new(),
                previous: HashMap::new(),
                previous_main: HashMap::new(),
                previous_ms: None,
                last: None,
                audio: HashMap::new(),
                embed: None,
            })),
            boot_id,
            started_ms,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub const fn boot_id(&self) -> Uuid {
        self.boot_id
    }

    pub fn ep(&self) -> EpStatus {
        self.lock().ep.clone()
    }

    pub fn set_ep(&self, ep: EpStatus) {
        self.lock().ep = ep;
    }

    /// Replaces the camera list (config order).
    pub fn set_cameras(&self, cameras: Vec<CameraSnapshot>) {
        self.lock().cameras = cameras;
    }

    /// Replaces the audio health of every camera (from the `dd-audio` thread).
    pub fn set_audio(&self, audio: HashMap<String, AudioHealth>) {
        self.lock().audio = audio;
    }

    /// Reports the embedder's state and counters as `health.embed`.
    pub fn set_embed(&self, monitor: Arc<EmbedMonitor>) {
        self.lock().embed = Some(monitor);
    }

    /// One camera's audio health, `None` without audio config (or before the first publish).
    pub fn audio(&self, camera_id: &str) -> Option<AudioHealth> {
        self.lock().audio.get(camera_id).cloned()
    }

    pub fn camera_states(&self) -> Vec<CameraStatus> {
        self.lock()
            .cameras
            .iter()
            .map(|c| CameraStatus {
                camera_id: c.camera_id.clone(),
                state: c.state,
            })
            .collect()
    }

    /// Builds the periodic report: rates since the previous report.
    pub fn report(&self, spool: SpoolHealth, now_ms: u64) -> Health {
        let mut inner = self.lock();
        let elapsed_s = inner
            .previous_ms
            .map_or(0.0, |p| now_ms.saturating_sub(p) as f64 / 1000.0);
        let mut previous = HashMap::new();
        let mut previous_main = HashMap::new();
        let cameras = inner
            .cameras
            .iter()
            .map(|c| {
                let (dec0, inf0) = inner
                    .previous
                    .get(&c.camera_id)
                    .copied()
                    .unwrap_or((c.frames_decoded, c.frames_inferred));
                previous.insert(c.camera_id.clone(), (c.frames_decoded, c.frames_inferred));
                let rate = |now: u64, before: u64| {
                    if elapsed_s > 0.0 {
                        now.saturating_sub(before) as f64 / elapsed_s
                    } else {
                        0.0
                    }
                };
                let mut sorted = c.infer_ms.clone();
                sorted.sort_by(f64::total_cmp);
                let main = c.main.as_ref().map(|m| {
                    let now = m.counters();
                    let before = inner
                        .previous_main
                        .get(&c.camera_id)
                        .copied()
                        .unwrap_or(now);
                    previous_main.insert(c.camera_id.clone(), now);
                    MainHealth {
                        state: m.state,
                        reason: m.reason.clone(),
                        fps_in: round2(rate(now[0], before[0])),
                        tile_passes_per_s: round2(rate(now[1], before[1])),
                        crops_per_s: round2(rate(now[2], before[2])),
                        infer_per_s: round2(rate(now[3], before[3])),
                        tile_passes_skipped: m.tile_passes_skipped,
                        stale_frames: m.stale_frames,
                        static_masked: m.static_masked,
                    }
                });
                CameraHealth {
                    camera_id: c.camera_id.clone(),
                    state: c.state,
                    fps_in: round2(rate(c.frames_decoded, dec0)),
                    fps_inferred: round2(rate(c.frames_inferred, inf0)),
                    frames_dropped: c.frames_dropped,
                    decode_restarts: c.decode_restarts,
                    infer_ms_p50: percentile(&sorted, 0.5),
                    infer_ms_p95: percentile(&sorted, 0.95),
                    last_frame_ms: c.last_frame_ms,
                    main,
                    audio: inner.audio.get(&c.camera_id).cloned(),
                }
            })
            .collect();
        let health = Health {
            cameras,
            ep: inner.ep.clone(),
            rss_bytes: rss_bytes(),
            spool,
            embed: inner.embed.as_ref().map(|m| m.health()),
        };
        inner.previous = previous;
        inner.previous_main = previous_main;
        inner.previous_ms = Some(now_ms);
        inner.last = Some(health.clone());
        health
    }

    pub fn http(&self, now_ms: u64) -> HttpHealth {
        let inner = self.lock();
        HttpHealth {
            status: "ok",
            boot_id: self.boot_id,
            protocol_version: crate::protocol::PROTOCOL_VERSION,
            daemon_version: env!("CARGO_PKG_VERSION"),
            uptime_ms: now_ms.saturating_sub(self.started_ms),
            ep: inner.ep.clone(),
            cameras: inner
                .cameras
                .iter()
                .map(|c| CameraStatus {
                    camera_id: c.camera_id.clone(),
                    state: c.state,
                })
                .collect(),
            health: inner.last.clone(),
        }
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// Nearest-rank percentile of sorted values.
pub fn percentile(sorted: &[f64], p: f64) -> Option<f64> {
    if sorted.is_empty() {
        return None;
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let rank = ((p * sorted.len() as f64).ceil() as usize).clamp(1, sorted.len());
    Some(round2(sorted[rank - 1]))
}

/// The protocol's name of an execution provider.
pub const fn active_ep(active: dd_vision::detector::EpActive) -> ActiveEp {
    use dd_vision::detector::EpActive as A;
    match active {
        A::Coreml => ActiveEp::Coreml,
        A::Cuda => ActiveEp::Cuda,
        A::Cpu => ActiveEp::Cpu,
        A::None => ActiveEp::None,
    }
}

/// [`ModelEp`] of a model loaded once (embedder, pose model, audio tagger).
pub const fn model_ep(active: dd_vision::detector::EpActive, error: Option<String>) -> ModelEp {
    ModelEp {
        active: active_ep(active),
        error,
    }
}

/// Converts the detector's execution provider status to the protocol's.
pub fn ep_status(ep: &dd_vision::detector::EpStatus) -> EpStatus {
    use dd_vision::detector::{CoremlState as C, CudaState as G};
    EpStatus {
        active: active_ep(ep.active),
        coreml: match ep.coreml {
            C::Compiling => CoremlState::Compiling,
            C::Ready => CoremlState::Ready,
            C::Failed => CoremlState::Failed,
            C::Off => CoremlState::Off,
        },
        cuda: match ep.cuda {
            G::Building => CudaState::Building,
            G::Ready => CudaState::Ready,
            G::Failed => CudaState::Failed,
            G::Off => CudaState::Off,
        },
        error: ep.error.clone(),
    }
}

/// CURRENT resident set size of the daemon, bytes (mach `task_info` on macOS, `/proc/self/statm`
/// on Linux; both behind `memory-stats`, which keeps this crate free of `unsafe`). Not the peak:
/// the footprint shrinks after the `CoreML` compile, so a peak would overstate steady state.
pub fn rss_bytes() -> u64 {
    memory_stats::memory_stats().map_or(0, |m| m.physical_mem as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ep() -> EpStatus {
        EpStatus {
            active: ActiveEp::Cpu,
            coreml: CoremlState::Off,
            cuda: CudaState::Off,
            error: None,
        }
    }

    #[test]
    fn rss_tracks_resident_memory() {
        let before = rss_bytes();
        assert!(before > 0);
        let mut buf = vec![0_u8; 256 * 1024 * 1024];
        for i in (0..buf.len()).step_by(4096) {
            buf[i] = 1;
        }
        let during = rss_bytes();
        assert!(during >= before + 128 * 1024 * 1024, "{before} -> {during}");
        // Freed pages are returned lazily by the allocator, so no fall-back is asserted here;
        // the figure tracks the live footprint (the old `ru_maxrss` could never be below it).
        drop(std::hint::black_box(buf));
    }

    #[test]
    fn percentiles_use_nearest_rank() {
        let v: Vec<f64> = (1..=100).map(f64::from).collect();
        assert_eq!(percentile(&v, 0.5), Some(50.0));
        assert_eq!(percentile(&v, 0.95), Some(95.0));
        assert_eq!(percentile(&[7.0], 0.95), Some(7.0));
        assert_eq!(percentile(&[], 0.5), None);
    }

    #[test]
    fn report_turns_counters_into_rates() {
        let h = HealthState::new(ep(), Uuid::now_v7(), 0);
        let mut cam = CameraSnapshot::new("garden", CameraState::Analysing);
        h.set_cameras(vec![cam.clone()]);
        let spool = SpoolHealth {
            bytes: 0,
            oldest_ms: None,
            dropped_updates: 0,
        };
        let first = h.report(spool, 10_000);
        assert!(first.cameras[0].fps_in.abs() < f64::EPSILON);
        cam.frames_decoded = 100;
        cam.frames_inferred = 50;
        cam.infer_ms = vec![10.0, 20.0, 30.0];
        h.set_cameras(vec![cam]);
        let second = h.report(spool, 20_000);
        let c = &second.cameras[0];
        assert!((c.fps_in - 10.0).abs() < 1e-9);
        assert!((c.fps_inferred - 5.0).abs() < 1e-9);
        assert_eq!(c.infer_ms_p50, Some(20.0));
        assert_eq!(c.infer_ms_p95, Some(30.0));
        assert!(second.rss_bytes > 0);
        let http = h.http(25_000);
        assert_eq!(http.uptime_ms, 25_000);
        assert_eq!(http.health.as_ref().map(|x| x.cameras.len()), Some(1));
        assert_eq!(h.camera_states()[0].state, CameraState::Analysing);
        assert_eq!(c.main, None);
        assert_eq!(c.audio, None, "no audio config: audio null");
    }

    #[test]
    fn report_includes_the_published_audio_health() {
        use crate::protocol::AudioState;
        let h = HealthState::new(ep(), Uuid::now_v7(), 0);
        h.set_cameras(vec![
            CameraSnapshot::new("garden", CameraState::Analysing),
            CameraSnapshot::new("porch", CameraState::Analysing),
        ]);
        let audio = AudioHealth {
            state: AudioState::Listening,
            chunks_in: 10,
            chunks_dropped: 0,
            restarts: 0,
            windows: 2,
            windows_gated: 1,
            infer_ms_p50: Some(1.0),
            infer_ms_p95: Some(2.0),
            level_dbfs_p50: Some(-40.0),
            floor_dbfs: Some(-60.0),
            last_chunk_ms: Some(5),
            open_episode: None,
        };
        h.set_audio(HashMap::from([("garden".to_owned(), audio.clone())]));
        let spool = SpoolHealth {
            bytes: 0,
            oldest_ms: None,
            dropped_updates: 0,
        };
        let r = h.report(spool, 1_000);
        assert_eq!(r.cameras[0].audio.as_ref(), Some(&audio));
        assert_eq!(r.cameras[1].audio, None);
        assert_eq!(h.audio("garden"), Some(audio));
    }

    #[test]
    fn report_turns_main_counters_into_rates() {
        let h = HealthState::new(ep(), Uuid::now_v7(), 0);
        let mut cam = CameraSnapshot::new("garden", CameraState::Analysing);
        cam.main = Some(MainSnapshot::new(MainState::Analysing, None));
        h.set_cameras(vec![cam.clone()]);
        let spool = SpoolHealth {
            bytes: 0,
            oldest_ms: None,
            dropped_updates: 0,
        };
        let first = h.report(spool, 10_000);
        let m = first.cameras[0].main.as_ref().unwrap();
        assert_eq!(m.state, MainState::Analysing);
        assert!(m.fps_in.abs() < f64::EPSILON);
        let main = cam.main.as_mut().unwrap();
        main.frames_decoded = 50;
        main.tile_passes = 10;
        main.crops = 20;
        main.inferred = 60;
        main.tile_passes_skipped = 3;
        main.stale_frames = 1;
        main.static_masked = 2;
        h.set_cameras(vec![cam.clone()]);
        let second = h.report(spool, 20_000);
        let m = second.cameras[0].main.as_ref().unwrap();
        assert!((m.fps_in - 5.0).abs() < 1e-9);
        assert!((m.tile_passes_per_s - 1.0).abs() < 1e-9);
        assert!((m.crops_per_s - 2.0).abs() < 1e-9);
        assert!((m.infer_per_s - 6.0).abs() < 1e-9);
        assert_eq!(
            (m.tile_passes_skipped, m.stale_frames, m.static_masked),
            (3, 1, 2)
        );
        // A gated main reports its state with zero rates.
        cam.main = Some(MainSnapshot::new(MainState::Gated, None));
        h.set_cameras(vec![cam]);
        let third = h.report(spool, 30_000);
        let m = third.cameras[0].main.as_ref().unwrap();
        assert_eq!(m.state, MainState::Gated);
        assert!(m.fps_in.abs() < f64::EPSILON);
    }
}

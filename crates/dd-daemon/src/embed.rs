//! Identity embeddings (phase 4): which track crops are embedded, and the `dd-embed` thread that
//! embeds them.
//!
//! Every camera has an [`EmbedScheduler`]. After each tracker update (a sub frame, a main frame's
//! tile pass and each of its follow crops) the pipeline offers it the frame and the camera's dog
//! tracks. A confirmed track detected on that very frame, with the head still, is embedded when
//! it is due (every `intervalMs` for the first `burst`, then `steadyIntervalMs`, or
//! `stationaryIntervalMs` while it rests; at most `maxPerTrack`), its box is tall enough, not cut
//! by the frame edge and not overlapping another dog. Main frames are preferred: a sub frame is
//! used only while the main stream is off, or when the main stream has not detected the track
//! for [`MAIN_FRESH_MS`]. A token bucket shared by every camera caps the daemon at `maxPerSecond`.
//!
//! An accepted crop is letterboxed to 224 x 224 on the pipeline thread (cheap, at most a few per
//! second) and queued for the `dd-embed` thread, which owns its own ort session (built through
//! `dd_vision::session`, CPU unless `ep: auto`) and never feeds the vision governor. A full queue
//! drops the job (counted). Per job the thread embeds, applies the optional posture head, writes
//! the crop JPEG under the crop directory (`<camera>/<YYYY-MM-DD>/<embeddingId>.jpg`, dirs 0700,
//! file 0600, tmp + rename) and spools a `track.embedding`.
//!
//! A missing or broken model never stops vision or audio: there is no thread, the scheduler is
//! off and `health.embed` says why (`no_model` or `error`).

use std::collections::{HashMap, VecDeque};
use std::io::Write as _;
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use dd_vision::classes::ObjectClass;
use dd_vision::detector::Rgb24Frame;
use dd_vision::embed::crop::{DEFAULT_MARGIN, EDGE_FRACTION};
use dd_vision::embed::{
    Dinov2Config, Dinov2Embedder, EMBED_INPUT_LEN, Embedder, FakeEmbedder, JPEG_QUALITY,
    PostureConfig, PostureHead, encode_jpeg, encode_vector, letterbox,
};
use dd_vision::session::{Ep, LoadError, SessionOptions, coreml_cache_dir};
use dd_vision::tiling::Resampler;
use dd_vision::track::{self, Observation, TrackState, TrackView};
use uuid::Uuid;

use crate::config::{EmbedEp, EmbedderDaemonConfig, EmbedderKind};
use crate::health::INFER_WINDOW;
use crate::pipeline::Outbox;
use crate::protocol::{
    DaemonMessage, EmbedHealth, EmbedModelInfo, EmbedSettings, EmbedSource, EmbedState, HeadInfo,
    Lighting, Posture, TrackEmbedding, clamp_box,
};
use crate::smalldog::to_detector_box;

/// Jobs waiting for the embed thread; more are dropped (counted).
pub const QUEUE: usize = 8;
/// A sub frame may be embedded once the main stream has not detected the track for this long.
pub const MAIN_FRESH_MS: i64 = 3_000;
/// A crop overlapping another dog by more than this `IoU` mixes two dogs and is skipped.
pub const MAX_OVERLAP_IOU: f64 = 0.05;
/// Burst of the daemon-wide token bucket.
pub const BUCKET_BURST: f64 = 2.0;

/// One crop for the embed thread.
#[derive(Debug, Clone)]
pub struct EmbedJob {
    pub camera_id: String,
    pub track_id: Uuid,
    pub embedding_id: Uuid,
    pub ts_ms: u64,
    pub bbox: [f32; 4],
    pub source: EmbedSource,
    pub lighting: Lighting,
    pub px_h: u32,
    pub score: f32,
    pub stationary: bool,
    /// The letterboxed crop, [`EMBED_INPUT_LEN`] rgb24 bytes.
    pub rgb: Vec<u8>,
}

/// The embedder's counters and state, shared by the scheduler (queue, drops), the embed thread
/// and the health report.
#[derive(Debug)]
pub struct EmbedMonitor {
    /// Ready, or why there is no embedder (`no_model`, `error`).
    state: (EmbedState, Option<String>),
    /// The global `embed.enabled`; `false` reports `off` while ready.
    enabled: AtomicBool,
    queued: AtomicU64,
    embedded: AtomicU64,
    dropped: AtomicU64,
    crop_write_errors: AtomicU64,
    infer_ms: Mutex<VecDeque<f64>>,
}

impl EmbedMonitor {
    pub fn new(state: EmbedState, reason: Option<String>) -> Arc<Self> {
        Arc::new(Self {
            state: (state, reason),
            enabled: AtomicBool::new(true),
            queued: AtomicU64::new(0),
            embedded: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            crop_write_errors: AtomicU64::new(0),
            infer_ms: Mutex::new(VecDeque::with_capacity(INFER_WINDOW)),
        })
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Relaxed);
    }

    pub fn embedded(&self) -> u64 {
        self.embedded.load(Ordering::Relaxed)
    }

    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    fn record_infer(&self, ms: f64) {
        let mut ring = self.infer_ms.lock().unwrap_or_else(PoisonError::into_inner);
        if ring.len() >= INFER_WINDOW {
            ring.pop_front();
        }
        ring.push_back(ms);
    }

    /// `health.embed`.
    pub fn health(&self) -> EmbedHealth {
        let (state, reason) = match &self.state {
            (EmbedState::Ready, _) if !self.enabled.load(Ordering::Relaxed) => {
                (EmbedState::Off, Some("disabled in the settings".to_owned()))
            }
            (s, r) => (*s, r.clone()),
        };
        EmbedHealth {
            state,
            reason,
            queued: u32::try_from(self.queued.load(Ordering::Relaxed)).unwrap_or(u32::MAX),
            embedded: self.embedded.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
            crop_write_errors: self.crop_write_errors.load(Ordering::Relaxed),
            infer_ms: self
                .infer_ms
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .iter()
                .copied()
                .collect(),
        }
    }
}

/// The pipeline's end of the embed queue.
#[derive(Debug, Clone)]
pub struct EmbedLink {
    tx: SyncSender<EmbedJob>,
    monitor: Arc<EmbedMonitor>,
}

impl EmbedLink {
    /// Queues a job without waiting; a full queue drops it (counted). False when not queued.
    pub fn send(&self, job: EmbedJob) -> bool {
        // Counted first so the embed thread never sees the counter below zero.
        self.monitor.queued.fetch_add(1, Ordering::Relaxed);
        match self.tx.try_send(job) {
            Ok(()) => true,
            Err(e) => {
                self.monitor.queued.fetch_sub(1, Ordering::Relaxed);
                if matches!(e, TrySendError::Full(_)) {
                    self.monitor.dropped.fetch_add(1, Ordering::Relaxed);
                }
                false
            }
        }
    }

    pub fn monitor(&self) -> &Arc<EmbedMonitor> {
        &self.monitor
    }
}

/// The daemon-wide cap on embeddings per second (burst [`BUCKET_BURST`]).
#[derive(Debug, Clone, Default)]
pub struct TokenBucket {
    tokens: f64,
    last: Option<Instant>,
}

impl TokenBucket {
    /// Takes one token at `rate` per second; false when none is left (or the rate is 0).
    pub fn take(&mut self, rate: f32, now: Instant) -> bool {
        let rate = f64::from(rate);
        if !(rate.is_finite() && rate > 0.0) {
            return false;
        }
        let burst = BUCKET_BURST.max(1.0);
        self.tokens = match self.last {
            None => burst,
            Some(last) => {
                (self.tokens + now.saturating_duration_since(last).as_secs_f64() * rate).min(burst)
            }
        };
        self.last = Some(now);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

/// The pipeline's embedding state: the queue and the shared bucket.
#[derive(Debug)]
pub struct EmbedOut {
    pub link: EmbedLink,
    pub bucket: TokenBucket,
    /// The global `maxPerSecond`.
    pub max_per_second: f32,
}

#[derive(Debug, Clone, Copy, Default)]
struct TrackSched {
    count: u32,
    last_ms: Option<i64>,
    last_main_ms: Option<i64>,
}

/// One frame offered to a camera's scheduler.
pub struct Offer<'a> {
    pub camera_id: &'a str,
    pub frame: &'a Rgb24Frame<'a>,
    pub ts_ms: i64,
    pub source: EmbedSource,
    /// The camera's main stream ingest runs (sub frames then wait for it).
    pub main_running: bool,
    /// The PTZ head is moving.
    pub moving: bool,
    pub settings: &'a EmbedSettings,
    /// The camera's dog-group tracks after this frame's update.
    pub tracks: &'a [TrackView<ObjectClass>],
    /// This frame's observations (for the score of a track's detection).
    pub observations: &'a [Observation<ObjectClass>],
}

/// Per camera: which tracks are due. See the module docs.
#[derive(Default)]
pub struct EmbedScheduler {
    tracks: HashMap<Uuid, TrackSched>,
    resampler: Resampler,
    /// The lighting of the frame last asked (ts, source), computed at most once per frame.
    lighting: Option<(i64, EmbedSource, Lighting)>,
}

impl std::fmt::Debug for EmbedScheduler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmbedScheduler")
            .field("tracks", &self.tracks.len())
            .finish_non_exhaustive()
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // clamped to the frame
fn px_h(bbox: track::BBox, frame_h: u32) -> u32 {
    let top = (bbox.y.max(0.0) * f64::from(frame_h)).round();
    let bottom = ((bbox.y + bbox.h).min(1.0) * f64::from(frame_h)).round();
    (bottom - top).max(0.0) as u32
}

fn touches_edge(b: track::BBox) -> bool {
    let e = f64::from(EDGE_FRACTION);
    b.x <= e || b.y <= e || b.x + b.w >= 1.0 - e || b.y + b.h >= 1.0 - e
}

/// The interval before the next embedding of a track.
fn interval_ms(s: &EmbedSettings, count: u32, stationary: bool) -> i64 {
    let ms = if count < s.burst {
        s.interval_ms
    } else if stationary {
        s.stationary_interval_ms
    } else {
        s.steady_interval_ms
    };
    i64::from(ms)
}

#[allow(clippy::cast_possible_truncation)] // a score in 0..=1
fn score_of(bbox: track::BBox, observations: &[Observation<ObjectClass>]) -> f32 {
    observations
        .iter()
        .map(|o| (o.bbox.iou(bbox), o.score))
        .filter(|(iou, _)| *iou > 0.5)
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .map_or(0.0, |(_, s)| s as f32)
}

const fn lighting_of(l: dd_vision::embed::Lighting) -> Lighting {
    match l {
        dd_vision::embed::Lighting::Day => Lighting::Day,
        dd_vision::embed::Lighting::Ir => Lighting::Ir,
    }
}

impl EmbedScheduler {
    /// Forgets an ended track.
    pub fn forget(&mut self, track_id: Uuid) {
        self.tracks.remove(&track_id);
    }

    /// Tracks with state (tests and debugging).
    pub fn len(&self) -> usize {
        self.tracks.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tracks.is_empty()
    }

    /// Queues the due crops of `offer`'s frame. See the module docs.
    pub fn offer(&mut self, offer: &Offer<'_>, out: &mut EmbedOut) {
        let s = offer.settings;
        if !s.enabled {
            return;
        }
        let ts = offer.ts_ms;
        let (_, frame_h) = offer.frame.size();
        for t in offer.tracks {
            if t.state != TrackState::Confirmed || t.last_seen_ms != ts {
                continue;
            }
            let st = self.tracks.entry(t.id).or_default();
            if offer.source == EmbedSource::Main {
                st.last_main_ms = Some(ts);
            }
            if offer.moving || st.count >= s.max_per_track {
                continue;
            }
            if offer.source == EmbedSource::Sub && offer.main_running {
                let since = st.last_main_ms.unwrap_or(t.start_ms);
                if ts - since <= MAIN_FRESH_MS {
                    continue;
                }
            }
            if st
                .last_ms
                .is_some_and(|last| ts - last < interval_ms(s, st.count, t.stationary))
            {
                continue;
            }
            let h = px_h(t.bbox, frame_h);
            if h < s.min_crop_px || touches_edge(t.bbox) {
                continue;
            }
            let overlaps = offer
                .tracks
                .iter()
                .any(|o| o.id != t.id && o.bbox.iou(t.bbox) > MAX_OVERLAP_IOU);
            if overlaps {
                continue;
            }
            if !out.bucket.take(out.max_per_second, Instant::now()) {
                // No token for anyone this frame.
                return;
            }
            st.last_ms = Some(ts);
            let mut rgb = vec![0; EMBED_INPUT_LEN];
            if let Err(e) = letterbox(
                offer.frame,
                to_detector_box(t.bbox),
                DEFAULT_MARGIN,
                &mut rgb,
                &mut self.resampler,
            ) {
                tracing::debug!(camera = %offer.camera_id, error = %e, "crop not cut");
                continue;
            }
            let lighting = match self.lighting {
                Some((lts, src, l)) if lts == ts && src == offer.source => l,
                _ => {
                    let l = lighting_of(dd_vision::embed::lighting(offer.frame));
                    self.lighting = Some((ts, offer.source, l));
                    l
                }
            };
            #[allow(clippy::cast_possible_truncation)]
            let job = EmbedJob {
                camera_id: offer.camera_id.to_owned(),
                track_id: t.id,
                embedding_id: Uuid::now_v7(),
                ts_ms: u64::try_from(ts).unwrap_or(0),
                bbox: clamp_box(t.bbox.to_array().map(|v| v as f32)),
                source: offer.source,
                lighting,
                px_h: h,
                score: score_of(t.bbox, offer.observations),
                stationary: t.stationary,
                rgb,
            };
            if out.link.send(job) {
                st.count += 1;
            }
        }
    }
}

/// A loaded embedder and its optional posture head.
pub struct Loaded {
    pub embedder: Box<dyn Embedder>,
    pub head: Option<PostureHead>,
    /// Why the posture head is missing although configured (health reason).
    pub head_error: Option<String>,
}

impl std::fmt::Debug for Loaded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Loaded")
            .field("embedder", &self.embedder.info())
            .field("head", &self.head.as_ref().map(PostureHead::info))
            .finish_non_exhaustive()
    }
}

impl Loaded {
    pub fn new(embedder: Box<dyn Embedder>) -> Self {
        Self {
            embedder,
            head: None,
            head_error: None,
        }
    }

    /// `hello.embedModel`. The protocol's sha256 is 64 hex digits: the fake embedder, whose
    /// info says "fake" (what a posture head trained on it names), is sent as all zeros, or Node
    /// would refuse the whole hello.
    pub fn model_info(&self) -> EmbedModelInfo {
        let info = self.embedder.info();
        let hex = info.sha256.len() == 64 && info.sha256.bytes().all(|b| b.is_ascii_hexdigit());
        EmbedModelInfo {
            name: info.name,
            sha256: if hex { info.sha256 } else { "0".repeat(64) },
            dim: u32::try_from(info.dim).unwrap_or(u32::MAX),
            posture_head: self.head.as_ref().map(|h| HeadInfo {
                version: h.info().version,
                sha256: h.info().sha256.clone(),
            }),
        }
    }
}

/// The embedder, or the health state and reason why there is none.
pub type EmbedSlot = Result<Loaded, (EmbedState, String)>;

/// Loads the configured embedder (`no_model` when the model file is missing, `error` for an
/// invalid block, a hash mismatch or a broken model). A posture head that fails to load is
/// logged and left out; the embedder still runs. `coreml_root` is the daemon's `CoreML` cache
/// root; the embedder's cache lives in its own `embed/` subdirectory so the detector's cache
/// pruning never touches it.
pub fn load_embedder(config: &EmbedderDaemonConfig, coreml_root: &Path) -> EmbedSlot {
    if let Err(e) = config.validate() {
        tracing::error!(error = %e, "invalid embedder config, embeddings off");
        return Err((EmbedState::Error, e));
    }
    let embedder: Box<dyn Embedder> = match &config.embedder {
        EmbedderKind::Fake => Box::new(FakeEmbedder::new()),
        EmbedderKind::Dinov2 { path, sha256 } => {
            let mut c = Dinov2Config::new(path, sha256);
            c.session = SessionOptions {
                intra_threads: config.intra_threads(),
            };
            if config.ep == EmbedEp::Auto {
                c.ep = Ep::Coreml {
                    cache_dir: Some(coreml_cache_dir(&coreml_root.join("embed"), sha256)),
                };
            }
            match Dinov2Embedder::load(&c) {
                Ok(e) => Box::new(e),
                Err(e) => {
                    let state = if matches!(e, LoadError::ModelMissing(_)) {
                        EmbedState::NoModel
                    } else {
                        EmbedState::Error
                    };
                    tracing::error!(error = %e, ?state, "embedder unavailable, embeddings off");
                    return Err((state, e.to_string()));
                }
            }
        }
    };
    let mut loaded = Loaded::new(embedder);
    if let Some(h) = &config.posture_head {
        let info = loaded.embedder.info();
        match PostureHead::load(
            &PostureConfig {
                path: h.path.clone(),
                sha256: h.sha256.clone(),
            },
            &info,
        ) {
            Ok(head) => loaded.head = Some(head),
            Err(e) => {
                tracing::warn!(error = %e, "posture head unavailable, embeddings without posture");
                loaded.head_error = Some(format!("posture head: {e}"));
            }
        }
    }
    let info = loaded.embedder.info();
    tracing::info!(model = %info.name, ep = ?info.ep, head = loaded.head.is_some(), "embedder loaded");
    Ok(loaded)
}

/// The `dd-embed` thread.
pub struct EmbedPipeline {
    thread: Option<JoinHandle<()>>,
}

impl EmbedPipeline {
    /// Starts the thread; the returned link goes to the camera pipeline. The thread exits once
    /// every link is dropped and the queue is drained.
    pub fn start(
        loaded: Loaded,
        crop_dir: PathBuf,
        outbox: Outbox,
        monitor: Arc<EmbedMonitor>,
    ) -> std::io::Result<(Self, EmbedLink)> {
        let (tx, rx) = mpsc::sync_channel(QUEUE);
        let link = EmbedLink {
            tx,
            monitor: Arc::clone(&monitor),
        };
        let thread = thread::Builder::new()
            .name("dd-embed".into())
            .spawn(move || run(loaded, &crop_dir, &outbox, &monitor, &rx))?;
        Ok((
            Self {
                thread: Some(thread),
            },
            link,
        ))
    }

    /// Waits for the thread (after the pipeline dropped its link).
    pub fn join(mut self) {
        if let Some(t) = self.thread.take()
            && t.join().is_err()
        {
            tracing::error!("embed thread panicked");
        }
    }
}

fn run(
    mut loaded: Loaded,
    crop_dir: &Path,
    outbox: &Outbox,
    monitor: &EmbedMonitor,
    rx: &Receiver<EmbedJob>,
) {
    let model = loaded.embedder.info().name;
    let mut errors = 0u64;
    for job in rx {
        monitor.queued.fetch_sub(1, Ordering::Relaxed);
        let started = Instant::now();
        let vector = match loaded.embedder.embed(&job.rgb) {
            Ok(v) => v,
            Err(e) => {
                errors += 1;
                if errors.is_power_of_two() {
                    tracing::warn!(error = %e, count = errors, "embedding failed");
                }
                continue;
            }
        };
        monitor.record_infer(started.elapsed().as_secs_f64() * 1000.0);
        let posture = loaded.head.as_ref().map(|h| {
            let [lying, sitting, standing, other] = h.predict(&vector);
            Posture {
                lying,
                sitting,
                standing,
                other,
            }
        });
        let crop_path = match write_crop(crop_dir, &job) {
            Ok(p) => Some(p),
            Err(e) => {
                let n = monitor.crop_write_errors.fetch_add(1, Ordering::Relaxed) + 1;
                if n.is_power_of_two() {
                    tracing::warn!(error = %e, count = n, "writing a crop failed");
                }
                None
            }
        };
        outbox.emit(DaemonMessage::TrackEmbedding(TrackEmbedding {
            track_id: job.track_id,
            embedding_id: job.embedding_id,
            ts_ms: job.ts_ms,
            bbox: job.bbox,
            source: job.source,
            lighting: job.lighting,
            px_h: job.px_h,
            score: job.score,
            stationary: job.stationary,
            model: model.clone(),
            vector: encode_vector(&vector),
            posture,
            crop_path,
        }));
        monitor.embedded.fetch_add(1, Ordering::Relaxed);
    }
    tracing::info!(embedded = monitor.embedded(), "embed thread stopped");
}

/// A camera id as one safe path segment.
fn segment(id: &str) -> String {
    let s: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if s.is_empty() { "_".to_owned() } else { s }
}

/// `YYYY-MM-DD` (UTC) of a time in ms (days-to-civil, proleptic Gregorian).
pub fn utc_date(ts_ms: u64) -> String {
    let days = i64::try_from(ts_ms / 86_400_000).unwrap_or(0);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Writes the crop JPEG; returns its path relative to `crop_dir`.
fn write_crop(crop_dir: &Path, job: &EmbedJob) -> std::io::Result<String> {
    let jpeg = encode_jpeg(&job.rgb, JPEG_QUALITY).map_err(std::io::Error::other)?;
    let cam = segment(&job.camera_id);
    let date = utc_date(job.ts_ms);
    let dir = crop_dir.join(&cam).join(&date);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    let name = format!("{}.jpg", job.embedding_id);
    let tmp = dir.join(format!(".{name}.tmp"));
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    f.write_all(&jpeg)?;
    drop(f);
    std::fs::rename(&tmp, dir.join(&name))?;
    Ok(format!("{cam}/{date}/{name}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_dates() {
        assert_eq!(utc_date(0), "1970-01-01");
        // 2026-12-04T12:00:00Z
        assert_eq!(utc_date(1_796_385_600_000), "2026-12-04");
        // 2024-02-29T23:59:59.999Z
        assert_eq!(utc_date(1_709_251_199_999), "2024-02-29");
        assert_eq!(utc_date(1_709_251_200_000), "2024-03-01");
    }

    #[test]
    fn camera_ids_become_safe_segments() {
        assert_eq!(segment("garden-1_a"), "garden-1_a");
        assert_eq!(segment("../x"), "___x");
        assert_eq!(segment(""), "_");
    }

    #[test]
    fn the_bucket_caps_the_rate_with_a_burst_of_two() {
        let mut b = TokenBucket::default();
        let t0 = Instant::now();
        assert!(b.take(2.0, t0));
        assert!(b.take(2.0, t0));
        assert!(!b.take(2.0, t0));
        assert!(!b.take(2.0, t0 + std::time::Duration::from_millis(400)));
        assert!(b.take(2.0, t0 + std::time::Duration::from_millis(600)));
        assert!(!b.take(0.0, t0 + std::time::Duration::from_secs(60)));
    }

    #[test]
    fn intervals_follow_the_burst_then_steady_or_stationary() {
        let s = EmbedSettings::default();
        assert_eq!(interval_ms(&s, 0, false), 2000);
        assert_eq!(interval_ms(&s, 4, true), 2000);
        assert_eq!(interval_ms(&s, 5, false), 10_000);
        assert_eq!(interval_ms(&s, 5, true), 30_000);
    }

    #[test]
    fn the_monitor_reports_off_when_disabled() {
        let m = EmbedMonitor::new(EmbedState::Ready, None);
        assert_eq!(m.health().state, EmbedState::Ready);
        m.set_enabled(false);
        assert_eq!(m.health().state, EmbedState::Off);
        let m = EmbedMonitor::new(EmbedState::NoModel, Some("missing".into()));
        m.set_enabled(false);
        assert_eq!(m.health().state, EmbedState::NoModel);
        for i in 0..(INFER_WINDOW + 3) {
            m.record_infer(f64::from(u32::try_from(i).unwrap()));
        }
        let h = m.health();
        assert_eq!(h.infer_ms.len(), INFER_WINDOW);
        assert!((h.infer_ms[0] - 3.0).abs() < f64::EPSILON, "oldest first");
    }
}

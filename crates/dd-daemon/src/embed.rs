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
//!
//! Pose (phase 6): with a pose estimator loaded (`embedder.pose`), every job also carries a
//! top-down 256 x 256 crop of the box (cut on the pipeline thread), and the thread runs the
//! estimator right after the embedder; the keypoints, normalised to the frame, go out in
//! `track.embedding.pose`. A missing model (`no_model`) or another sha256 (`wrong_model`) only
//! leaves the poses out (`health.embed.pose` says why); a failed inference sends `pose: null`
//! for that crop and counts an error. Embeddings continue in every case.
//!
//! Behaviour sampling (phase 6): besides the identity schedule, a confirmed dog track whose
//! smoothed speed (settled for [`SPEED_TAU_MS`]) is below `behaviour.maxSpeed` body lengths per
//! second is sampled every
//! `1 / behaviour.sampleHz` seconds (`sampleHz` 0 turns it off), on any stream, with the same
//! quality rules (min height, not at the edge, no overlap, head still). A second daemon-wide
//! token bucket caps them at `behaviour.maxPerSecond`, and at most [`BEHAVIOUR_QUEUE`] wait for
//! the thread so they never crowd out identity crops; both drops are counted
//! (`behaviourDropped`). A behaviour sample is embedded and posed like an identity crop but has
//! `purpose: behaviour` and no crop JPEG. When a track is due for both on one frame, the
//! identity crop wins.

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
    Dinov2Config, Dinov2Embedder, EMBED_INPUT_LEN, Embedder, EmbedderInfo, FakeEmbedder, FakePose,
    JPEG_QUALITY, POSE_INPUT_LEN, POSE_SIZE, PoseCrop, PoseEstimator, PostureConfig, PostureHead,
    RtmPose, RtmPoseConfig, encode_jpeg, encode_vector, letterbox, pose_crop,
};
use dd_vision::session::{
    CudaOptions, Ep, LoadError, SessionOptions, coreml_cache_dir, coreml_supported,
};
use dd_vision::tiling::Resampler;
use dd_vision::track::{self, Observation, TrackState, TrackView};
use uuid::Uuid;

use crate::config::{EmbedEp, EmbedderDaemonConfig, EmbedderKind, PoseKind};
use crate::health::{INFER_WINDOW, model_ep};
use crate::pipeline::Outbox;
use crate::protocol::{
    BehaviourSettings, BodyPose, DaemonMessage, EmbedHealth, EmbedModelInfo, EmbedPurpose,
    EmbedSettings, EmbedSource, EmbedState, HeadInfo, Lighting, ModelEp, ModelInfo, ModelInput,
    PoseHealth, PoseState, Posture, TrackEmbedding, clamp_box,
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
/// Behaviour samples that may wait for the embed thread; more are dropped (counted), so the
/// queue always has room for identity crops.
pub const BEHAVIOUR_QUEUE: u64 = (QUEUE / 2) as u64;
/// Time constant of a track's smoothed speed (an exponential moving average), ms.
pub const SPEED_TAU_MS: f64 = 1_000.0;
/// A gap between two detections longer than this restarts the smoothed speed.
pub const SPEED_GAP_MS: i64 = 5_000;

/// A pose crop ([`POSE_INPUT_LEN`] rgb24 bytes) and where it lies in its frame.
pub type PoseInput = (PoseCrop, Vec<u8>);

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
    /// Identity (crop JPEG written) or a behaviour sample (none).
    pub purpose: EmbedPurpose,
    /// The letterboxed crop, [`EMBED_INPUT_LEN`] rgb24 bytes.
    pub rgb: Vec<u8>,
    /// The pose crop ([`POSE_INPUT_LEN`] rgb24 bytes) and where it lies in the frame, when a pose
    /// estimator is loaded.
    pub pose: Option<PoseInput>,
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
    /// Where the embedder runs (CPU until a model is loaded).
    ep: Mutex<ModelEp>,
    /// The pose estimator's state and why; `None` when none is configured.
    pose: Mutex<Option<(PoseState, Option<String>)>>,
    /// Where the pose model runs.
    pose_ep: Mutex<ModelEp>,
    pose_errors: AtomicU64,
    pose_infer_ms: Mutex<VecDeque<f64>>,
    behaviour_queued: AtomicU64,
    behaviour_dropped: AtomicU64,
}

fn push_ring(ring: &Mutex<VecDeque<f64>>, ms: f64) {
    let mut ring = ring.lock().unwrap_or_else(PoisonError::into_inner);
    if ring.len() >= INFER_WINDOW {
        ring.pop_front();
    }
    ring.push_back(ms);
}

fn ring_values(ring: &Mutex<VecDeque<f64>>) -> Vec<f64> {
    ring.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .copied()
        .collect()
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
            ep: Mutex::new(ModelEp::cpu()),
            pose: Mutex::new(None),
            pose_ep: Mutex::new(ModelEp::cpu()),
            pose_errors: AtomicU64::new(0),
            pose_infer_ms: Mutex::new(VecDeque::new()),
            behaviour_queued: AtomicU64::new(0),
            behaviour_dropped: AtomicU64::new(0),
        })
    }

    /// The pose estimator's state (`None`: none configured, `health.embed.pose` null).
    pub fn set_pose(&self, pose: Option<(PoseState, Option<String>)>) {
        *self.pose.lock().unwrap_or_else(PoisonError::into_inner) = pose;
    }

    /// Where the embedder and the pose model run.
    pub fn set_eps(&self, embed: ModelEp, pose: ModelEp) {
        *self.ep.lock().unwrap_or_else(PoisonError::into_inner) = embed;
        *self.pose_ep.lock().unwrap_or_else(PoisonError::into_inner) = pose;
    }

    /// Crops whose pose inference failed.
    pub fn pose_errors(&self) -> u64 {
        self.pose_errors.load(Ordering::Relaxed)
    }

    /// Behaviour samples dropped (queue full or over the behaviour rate cap).
    pub fn behaviour_dropped(&self) -> u64 {
        self.behaviour_dropped.load(Ordering::Relaxed)
    }

    fn drop_behaviour(&self) {
        self.behaviour_dropped.fetch_add(1, Ordering::Relaxed);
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
        push_ring(&self.infer_ms, ms);
    }

    fn record_pose_infer(&self, ms: f64) {
        push_ring(&self.pose_infer_ms, ms);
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
            ep: self
                .ep
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone(),
            queued: u32::try_from(self.queued.load(Ordering::Relaxed)).unwrap_or(u32::MAX),
            embedded: self.embedded.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
            crop_write_errors: self.crop_write_errors.load(Ordering::Relaxed),
            infer_ms: ring_values(&self.infer_ms),
            pose: self
                .pose
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone()
                .map(|(state, reason)| PoseHealth {
                    state,
                    reason,
                    ep: self
                        .pose_ep
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .clone(),
                    infer_ms: ring_values(&self.pose_infer_ms),
                    errors: self.pose_errors.load(Ordering::Relaxed),
                }),
            behaviour_queued: u32::try_from(self.behaviour_queued.load(Ordering::Relaxed))
                .unwrap_or(u32::MAX),
            behaviour_dropped: self.behaviour_dropped.load(Ordering::Relaxed),
        }
    }
}

/// The pipeline's end of the embed queue.
#[derive(Debug, Clone)]
pub struct EmbedLink {
    tx: SyncSender<EmbedJob>,
    monitor: Arc<EmbedMonitor>,
    /// A pose estimator is loaded: jobs carry a pose crop.
    pose: bool,
}

impl EmbedLink {
    /// Queues a job without waiting; a full queue (or, for a behaviour sample, more than
    /// [`BEHAVIOUR_QUEUE`] behaviour samples waiting) drops it (counted). False when not queued.
    pub fn send(&self, job: EmbedJob) -> bool {
        let (queued, dropped) = match job.purpose {
            EmbedPurpose::Identity => (&self.monitor.queued, &self.monitor.dropped),
            EmbedPurpose::Behaviour => (
                &self.monitor.behaviour_queued,
                &self.monitor.behaviour_dropped,
            ),
        };
        // Counted first so the embed thread never sees the counter below zero.
        let before = queued.fetch_add(1, Ordering::Relaxed);
        if job.purpose == EmbedPurpose::Behaviour && before >= BEHAVIOUR_QUEUE {
            queued.fetch_sub(1, Ordering::Relaxed);
            dropped.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        match self.tx.try_send(job) {
            Ok(()) => true,
            Err(e) => {
                queued.fetch_sub(1, Ordering::Relaxed);
                if matches!(e, TrySendError::Full(_)) {
                    dropped.fetch_add(1, Ordering::Relaxed);
                }
                false
            }
        }
    }

    /// Whether jobs should carry a pose crop.
    pub const fn wants_pose(&self) -> bool {
        self.pose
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

/// The pipeline's embedding state: the queue and the shared buckets.
#[derive(Debug)]
pub struct EmbedOut {
    pub link: EmbedLink,
    pub bucket: TokenBucket,
    /// The global `embed.maxPerSecond`.
    pub max_per_second: f32,
    /// Behaviour samples' own bucket, at the global `behaviour.maxPerSecond`.
    pub behaviour_bucket: TokenBucket,
    pub behaviour_max_per_second: f32,
}

impl EmbedOut {
    /// With the default rates (the first config replaces them).
    pub fn new(link: EmbedLink) -> Self {
        Self {
            link,
            bucket: TokenBucket::default(),
            max_per_second: EmbedSettings::default().max_per_second,
            behaviour_bucket: TokenBucket::default(),
            behaviour_max_per_second: BehaviourSettings::default().max_per_second,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct TrackSched {
    count: u32,
    last_ms: Option<i64>,
    last_main_ms: Option<i64>,
    /// The last detection (ts, centre x, centre y) and the smoothed speed in body lengths per
    /// second (`None` until the second detection).
    seen: Option<(i64, f64, f64)>,
    speed: Option<f64>,
    /// When the smoothed speed (re)started; it is trusted once [`SPEED_TAU_MS`] old.
    speed_since: Option<i64>,
    behaviour_last_ms: Option<i64>,
}

impl TrackSched {
    /// Updates the smoothed speed with a detection of `bbox` at `ts`.
    fn observe(&mut self, ts: i64, bbox: track::BBox) {
        let (cx, cy) = (bbox.x + bbox.w / 2.0, bbox.y + bbox.h / 2.0);
        let body = bbox.w.max(bbox.h);
        match self.seen {
            Some((last, _, _)) if ts <= last => return,
            Some((last, px, py)) if body > 0.0 => {
                let dt = ts - last;
                #[allow(clippy::cast_precision_loss)] // ms gaps are small
                let dt_ms = dt as f64;
                let v = (cx - px).hypot(cy - py) / body / (dt_ms / 1000.0);
                self.speed = match self.speed {
                    Some(s) if dt <= SPEED_GAP_MS => {
                        let alpha = 1.0 - (-dt_ms / SPEED_TAU_MS).exp();
                        Some(s + alpha * (v - s))
                    }
                    _ => {
                        self.speed_since = Some(ts);
                        Some(v)
                    }
                };
            }
            _ => {}
        }
        self.seen = Some((ts, cx, cy));
    }

    /// Due for an identity crop on `offer`'s frame (the schedule and the main stream
    /// preference; not the quality rules).
    fn identity_due(&self, offer: &Offer<'_>, t: &TrackView<ObjectClass>) -> bool {
        let s = offer.settings;
        let ts = offer.ts_ms;
        if self.count >= s.max_per_track {
            return false;
        }
        if offer.source == EmbedSource::Sub
            && offer.main_running
            && ts - self.last_main_ms.unwrap_or(t.start_ms) <= MAIN_FRESH_MS
        {
            return false;
        }
        self.last_ms
            .is_none_or(|last| ts - last >= interval_ms(s, self.count, t.stationary))
    }

    /// Due for a behaviour sample at `ts`: slow enough and its interval passed.
    fn behaviour_due(&self, ts: i64, b: &BehaviourSettings) -> bool {
        #[allow(clippy::cast_possible_truncation)] // a whole number of ms
        let settled = self
            .speed_since
            .is_some_and(|since| ts - since >= SPEED_TAU_MS as i64);
        settled
            && self.speed.is_some_and(|v| v < f64::from(b.max_speed))
            && self
                .behaviour_last_ms
                .is_none_or(|last| ts - last >= behaviour_interval_ms(b.sample_hz))
    }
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
    /// The camera's behaviour sampling settings.
    pub behaviour: &'a BehaviourSettings,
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
        let b = offer.behaviour;
        let behaviour_on = b.sample_hz.is_finite() && b.sample_hz > 0.0;
        let ts = offer.ts_ms;
        let (_, frame_h) = offer.frame.size();
        // False once the identity bucket ran dry: no identity token for anyone this frame.
        let mut identity_tokens = true;
        for t in offer.tracks {
            if t.state != TrackState::Confirmed || t.last_seen_ms != ts {
                continue;
            }
            let st = self.tracks.entry(t.id).or_default();
            st.observe(ts, t.bbox);
            if offer.source == EmbedSource::Main {
                st.last_main_ms = Some(ts);
            }
            if offer.moving {
                continue;
            }
            let identity_due = identity_tokens && st.identity_due(offer, t);
            let behaviour_due = behaviour_on && st.behaviour_due(ts, b);
            if !(identity_due || behaviour_due) {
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
            let now = Instant::now();
            let mut purpose = None;
            if identity_due {
                if out.bucket.take(out.max_per_second, now) {
                    purpose = Some(EmbedPurpose::Identity);
                    st.last_ms = Some(ts);
                } else {
                    identity_tokens = false;
                }
            }
            if purpose.is_none() && behaviour_due {
                // Due either way: a sample over the cap is dropped, not postponed.
                st.behaviour_last_ms = Some(ts);
                if out.behaviour_bucket.take(out.behaviour_max_per_second, now) {
                    purpose = Some(EmbedPurpose::Behaviour);
                } else {
                    out.link.monitor.drop_behaviour();
                }
            }
            let Some(purpose) = purpose else {
                continue;
            };
            let Some((rgb, pose)) = cut(offer, t, out.link.wants_pose(), &mut self.resampler)
            else {
                continue;
            };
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
                purpose,
                rgb,
                pose,
            };
            if out.link.send(job) && purpose == EmbedPurpose::Identity {
                st.count += 1;
            }
        }
    }
}

/// The letterboxed crop of `t` and, with `pose`, its pose crop (left out when it cannot be cut);
/// `None` when the crop cannot be cut.
fn cut(
    offer: &Offer<'_>,
    t: &TrackView<ObjectClass>,
    pose: bool,
    rs: &mut Resampler,
) -> Option<(Vec<u8>, Option<PoseInput>)> {
    let mut rgb = vec![0; EMBED_INPUT_LEN];
    let bbox = to_detector_box(t.bbox);
    if let Err(e) = letterbox(offer.frame, bbox, DEFAULT_MARGIN, &mut rgb, rs) {
        tracing::debug!(camera = %offer.camera_id, error = %e, "crop not cut");
        return None;
    }
    if !pose {
        return Some((rgb, None));
    }
    let mut pose_rgb = vec![0; POSE_INPUT_LEN];
    match pose_crop(offer.frame, bbox, &mut pose_rgb, rs) {
        Ok(crop) => Some((rgb, Some((crop, pose_rgb)))),
        Err(e) => {
            tracing::debug!(camera = %offer.camera_id, error = %e, "pose crop not cut");
            Some((rgb, None))
        }
    }
}

/// The interval between two behaviour samples of a track at `sample_hz` (> 0).
#[allow(clippy::cast_possible_truncation)] // at least 250 ms
fn behaviour_interval_ms(sample_hz: f32) -> i64 {
    (1000.0 / f64::from(sample_hz)).round() as i64
}

/// A loaded embedder, its optional posture head and its optional pose estimator.
pub struct Loaded {
    pub embedder: Box<dyn Embedder>,
    pub head: Option<PostureHead>,
    /// Why the posture head is missing although configured (health reason).
    pub head_error: Option<String>,
    pub pose: Option<Box<dyn PoseEstimator>>,
    /// The pose estimator's state and why (`health.embed.pose`); `None` when none is
    /// configured.
    pub pose_status: Option<(PoseState, Option<String>)>,
}

impl std::fmt::Debug for Loaded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Loaded")
            .field("embedder", &self.embedder.info())
            .field("head", &self.head.as_ref().map(PostureHead::info))
            .field("pose", &self.pose.as_ref().map(|p| p.info()))
            .field("pose_status", &self.pose_status)
            .finish_non_exhaustive()
    }
}

impl Loaded {
    pub fn new(embedder: Box<dyn Embedder>) -> Self {
        Self {
            embedder,
            head: None,
            head_error: None,
            pose: None,
            pose_status: None,
        }
    }

    /// With a loaded pose estimator (state `ready`).
    #[must_use]
    pub fn with_pose(mut self, pose: Box<dyn PoseEstimator>) -> Self {
        self.pose = Some(pose);
        self.pose_status = Some((PoseState::Ready, None));
        self
    }

    /// Where the embedder runs, and why not on the configured accelerated provider.
    pub fn embed_ep(&self) -> ModelEp {
        let info = self.embedder.info();
        model_ep(info.ep, info.ep_error)
    }

    /// Where the pose model runs (CPU without one).
    pub fn pose_ep(&self) -> ModelEp {
        self.pose.as_ref().map_or_else(ModelEp::cpu, |p| {
            let info = p.info();
            model_ep(info.ep, info.ep_error)
        })
    }

    /// What a behaviour head is checked against: the embedder's info and the pose model's name
    /// and raw sha256 (`fake` for the fakes, as a head trained on them names them).
    pub fn head_inputs(&self) -> (EmbedderInfo, Option<ModelInfo>) {
        let pose = self.pose.as_ref().map(|p| {
            let info = p.info();
            ModelInfo {
                name: info.name,
                sha256: info.sha256,
                input: ModelInput {
                    width: POSE_SIZE,
                    height: POSE_SIZE,
                },
            }
        });
        (self.embedder.info(), pose)
    }

    /// `hello.poseModel`: `None` without a loaded pose estimator. The fake's sha256 is sent as
    /// all zeros, like the fake embedder's.
    pub fn pose_model_info(&self) -> Option<ModelInfo> {
        let info = self.pose.as_ref()?.info();
        Some(ModelInfo {
            name: info.name,
            sha256: hex_or_zeros(info.sha256),
            input: ModelInput {
                width: POSE_SIZE,
                height: POSE_SIZE,
            },
        })
    }

    /// `hello.embedModel`. The protocol's sha256 is 64 hex digits: the fake embedder, whose
    /// info says "fake" (what a posture head trained on it names), is sent as all zeros, or Node
    /// would refuse the whole hello.
    pub fn model_info(&self) -> EmbedModelInfo {
        let info = self.embedder.info();
        EmbedModelInfo {
            name: info.name,
            sha256: hex_or_zeros(info.sha256),
            dim: u32::try_from(info.dim).unwrap_or(u32::MAX),
            posture_head: self.head.as_ref().map(|h| HeadInfo {
                version: h.info().version,
                sha256: h.info().sha256.clone(),
            }),
        }
    }
}

/// A 64 hex digit sha256 as is; anything else (a fake's "fake") as 64 zeros.
fn hex_or_zeros(sha256: String) -> String {
    if sha256.len() == 64 && sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        sha256
    } else {
        "0".repeat(64)
    }
}

/// Loads the configured pose estimator. `Err` carries the health state (`no_model` for a
/// missing file, `wrong_model` for another sha256, `error` otherwise) and the reason.
fn load_pose(
    kind: &PoseKind,
    config: &EmbedderDaemonConfig,
    coreml_root: &Path,
    cuda: CudaOptions,
) -> Result<Box<dyn PoseEstimator>, (PoseState, String)> {
    match kind {
        PoseKind::Fake => Ok(Box::new(FakePose::new())),
        PoseKind::Rtmpose { path, sha256 } => {
            let mut c = RtmPoseConfig::new(path, sha256);
            c.session = SessionOptions {
                intra_threads: config.intra_threads(),
            };
            c.ep = model_ep_for(config.ep, &coreml_root.join("pose"), sha256, cuda);
            RtmPose::load(&c)
                .map(|p| Box::new(p) as Box<dyn PoseEstimator>)
                .map_err(|e| {
                    let state = match e {
                        LoadError::ModelMissing(_) => PoseState::NoModel,
                        LoadError::HashMismatch { .. } => PoseState::WrongModel,
                        _ => PoseState::Error,
                    };
                    (state, e.to_string())
                })
        }
    }
}

/// The session EP for `ep`: `CoreML` (cached under `coreml_dir`) for `auto` on macOS, CUDA for
/// `cuda` (a build without CUDA then fails and falls back to the CPU with the reason), else the
/// CPU.
fn model_ep_for(ep: EmbedEp, coreml_dir: &Path, sha256: &str, cuda: CudaOptions) -> Ep {
    match ep {
        EmbedEp::Auto if coreml_supported() => Ep::Coreml {
            cache_dir: Some(coreml_cache_dir(coreml_dir, sha256)),
        },
        EmbedEp::Cuda => Ep::Cuda(cuda),
        EmbedEp::Auto | EmbedEp::Cpu => Ep::Cpu,
    }
}

/// The embedder, or the health state and reason why there is none.
pub type EmbedSlot = Result<Loaded, (EmbedState, String)>;

/// Loads the configured embedder (`no_model` when the model file is missing, `error` for an
/// invalid block, a hash mismatch or a broken model). A posture head that fails to load is
/// logged and left out; the embedder still runs. So is a pose estimator that fails to load
/// (`pose_status` says why). `coreml_root` is the daemon's `CoreML` cache root; the embedder's
/// cache lives in its own `embed/` subdirectory (the pose model's in `pose/`) so the detector's
/// cache pruning never touches it. `cuda` is used with `ep: cuda`.
pub fn load_embedder(
    config: &EmbedderDaemonConfig,
    coreml_root: &Path,
    cuda: CudaOptions,
) -> EmbedSlot {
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
            c.ep = model_ep_for(config.ep, &coreml_root.join("embed"), sha256, cuda);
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
    if let Some(kind) = &config.pose {
        match load_pose(kind, config, coreml_root, cuda) {
            Ok(pose) => loaded = loaded.with_pose(pose),
            Err((state, reason)) => {
                tracing::warn!(error = %reason, ?state, "pose model unavailable, embeddings without poses");
                loaded.pose_status = Some((state, Some(reason)));
            }
        }
    }
    let info = loaded.embedder.info();
    tracing::info!(
        model = %info.name,
        ep = ?info.ep,
        ep_error = ?info.ep_error,
        pose_ep = ?loaded.pose_ep().active,
        head = loaded.head.is_some(),
        pose = loaded.pose.is_some(),
        "embedder loaded"
    );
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
        monitor.set_pose(loaded.pose_status.clone());
        monitor.set_eps(loaded.embed_ep(), loaded.pose_ep());
        let link = EmbedLink {
            tx,
            monitor: Arc::clone(&monitor),
            pose: loaded.pose.is_some(),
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
    let pose_model = loaded.pose.as_ref().map(|p| p.info().name);
    let mut errors = 0u64;
    for job in rx {
        match job.purpose {
            EmbedPurpose::Identity => monitor.queued.fetch_sub(1, Ordering::Relaxed),
            EmbedPurpose::Behaviour => monitor.behaviour_queued.fetch_sub(1, Ordering::Relaxed),
        };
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
        let pose = match (loaded.pose.as_mut(), &job.pose, &pose_model) {
            (Some(estimator), Some((crop, rgb)), Some(name)) => {
                let started = Instant::now();
                match estimator.estimate(rgb) {
                    Ok(kps) => {
                        monitor.record_pose_infer(started.elapsed().as_secs_f64() * 1000.0);
                        Some(BodyPose {
                            model: name.clone(),
                            keypoints: crop.keypoints_to_frame(&kps).to_vec(),
                        })
                    }
                    Err(e) => {
                        let n = monitor.pose_errors.fetch_add(1, Ordering::Relaxed) + 1;
                        if n.is_power_of_two() {
                            tracing::warn!(error = %e, count = n, "pose inference failed");
                        }
                        None
                    }
                }
            }
            _ => None,
        };
        // A behaviour sample keeps no JPEG (labelling uses the recording).
        let crop_path = match job.purpose {
            EmbedPurpose::Behaviour => None,
            EmbedPurpose::Identity => match write_crop(crop_dir, &job) {
                Ok(p) => Some(p),
                Err(e) => {
                    let n = monitor.crop_write_errors.fetch_add(1, Ordering::Relaxed) + 1;
                    if n.is_power_of_two() {
                        tracing::warn!(error = %e, count = n, "writing a crop failed");
                    }
                    None
                }
            },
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
            purpose: job.purpose,
            pose,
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

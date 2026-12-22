//! The camera pipeline: one ingest per analysed camera, one inference thread for all of them.
//!
//! The inference thread owns the detector (one ort session shared by every camera) and one
//! `CameraTracker` per camera. It round-robins the cameras' latest-frame mailboxes, skips frames
//! while PTZ gating says so, runs the detector, feeds every detection of the camera's classes to
//! the tracker and turns the tracker's events into protocol messages ([`Outbox`]). Between
//! frames it applies Node's commands (config, pose, pause, resume) and the ingests' state
//! changes, and publishes health counters.
//!
//! Camera state is derived, never set directly: disabled > error (no detector) > paused >
//! `ptz_moving` > the ingest's state (starting, analysing, `stream_error`). Every change is sent
//! as a spooled `camera.state`.
//!
//! Phase 2b: each camera can have a second ingest, the main stream decoded to the
//! [`dd_ingest::MAIN_CANVAS`], with its own mailbox, sampler control, generation and feed. It
//! runs only while the sub ingest runs, Node has given a `mainInputUrl`, `tileFps` > 0 and the
//! active execution provider is accelerated, `CoreML` or CUDA (or [`PipelineOptions::main_on_cpu`]). Its state shows
//! only in `health.main`; a main stream error never changes the camera's state. Its frames run
//! tile passes and follow crops (see [`crate::smalldog`]) after the sub frames, all feeding the
//! camera's one tracker; a busy-ratio governor sheds them before the sub stream suffers.
//!
//! Phase 6: every sub frame the tracker accepts (so none while a PTZ camera moves) also feeds the
//! camera's [`MotionDetector`]; buckets with motion go out as spooled `motion` messages. A view
//! change (PTZ move, stream error, stop) flushes the open bucket and resets the background.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use dd_ingest::clock::now_ms;
use dd_ingest::{
    CameraIngest, CommandSpec, EventSink, Frame, HwAccel, IngestConfig, IngestEvent, IngestState,
    Input, Mailbox, SamplerConfig, SamplerControl, StatsSnapshot, SupervisorTiming, Wakeup,
    ffmpeg_command, main_canvas_command,
};
use dd_vision::classes::ObjectClass;
use dd_vision::detector::{Detection, Detector, Rgb24Frame};
use dd_vision::motion::{MotionBuckets, MotionDetector, MotionSpan};
use dd_vision::track::{
    self, CameraTracker, Observation, SUB_MIN_VISIBLE_H, Source, TrackEvent, TrackState,
    TrackerConfig, View,
};
use tokio::sync::mpsc::error::TrySendError;
use uuid::Uuid;

use crate::config::{
    camera_zones, classes, filter_settings, main_sampler_config, sampler_config, track_class,
};
use crate::embed::{EmbedLink, EmbedOut, EmbedScheduler, Offer};
use crate::health::{CameraSnapshot, HealthState, INFER_WINDOW, MainSnapshot, ep_status};
use crate::protocol::{
    BestSample, CameraConfig, CameraState, CameraStateChange, ConfigUpdate, DaemonMessage,
    DetectionSettings, EmbedSource, EndReason, MOTION_BUCKET_MS, MainState, Motion, Pause, Paused,
    Pose, Resume, Sample, TrackClass, TrackEnd, TrackHits, TrackStart, TrackStats, TrackUpdate,
    ZoneEvent, ZoneEventKind, clamp_box,
};
use crate::server::HubIn;
use crate::smalldog::{Governor, PassError, Passes, SmallDog, to_detector_box, to_track_box};

/// Minimum time between two `track.update` messages of one track.
pub const UPDATE_INTERVAL_MS: i64 = 1_000;
/// How often counters are published for health.
const PUBLISH_EVERY: Duration = Duration::from_secs(1);
/// Longest sleep of the inference thread without frames or commands.
const IDLE_WAIT: Duration = Duration::from_millis(250);

/// Builds the ffmpeg command of a camera.
pub type InputFactory = Arc<dyn Fn(&CameraConfig) -> Result<CommandSpec, String> + Send + Sync>;

/// The production input: the camera's loopback RTSP URL, read by `ffmpeg`.
pub fn rtsp_input(ffmpeg: std::path::PathBuf, hwaccel: HwAccel) -> InputFactory {
    Arc::new(move |cam: &CameraConfig| {
        let input = Input::rtsp(cam.input_url.clone()).map_err(|e| e.to_string())?;
        Ok(ffmpeg_command(ffmpeg.clone(), &input, hwaccel))
    })
}

/// The production main stream input: the camera's `mainInputUrl` (go2rtc loopback, riding on the
/// recorder's producer), decoded to the main canvas.
pub fn rtsp_main_input(ffmpeg: std::path::PathBuf, hwaccel: HwAccel) -> InputFactory {
    Arc::new(move |cam: &CameraConfig| {
        let url = cam
            .main_input_url
            .clone()
            .ok_or_else(|| "no mainInputUrl".to_owned())?;
        let input = Input::rtsp(url).map_err(|e| e.to_string())?;
        Ok(main_canvas_command(ffmpeg.clone(), &input, hwaccel))
    })
}

#[derive(Clone)]
pub struct PipelineOptions {
    pub input: InputFactory,
    /// The main stream input; `None` keeps the main stream pass off.
    pub main_input: Option<InputFactory>,
    /// Runs the main stream pass on the CPU execution provider too (tests).
    pub main_on_cpu: bool,
    pub timing: SupervisorTiming,
    pub tracker: TrackerConfig,
    /// The embed thread's queue; `None` keeps identity embeddings off.
    pub embed: Option<EmbedLink>,
}

impl PipelineOptions {
    pub fn new(input: InputFactory) -> Self {
        Self {
            input,
            main_input: None,
            main_on_cpu: false,
            timing: SupervisorTiming::default(),
            tracker: TrackerConfig::default(),
            embed: None,
        }
    }

    /// Offers the cameras' dog crops to the embed thread.
    #[must_use]
    pub fn with_embed(mut self, link: EmbedLink) -> Self {
        self.embed = Some(link);
        self
    }

    /// Adds the main stream input.
    #[must_use]
    pub fn with_main(mut self, main_input: InputFactory, main_on_cpu: bool) -> Self {
        self.main_input = Some(main_input);
        self.main_on_cpu = main_on_cpu;
        self
    }
}

/// Where the pipeline's messages go: the hub, through a bounded channel. Track starts, ends and
/// camera states wait for room; a `track.update` is dropped (and counted) when the channel is
/// full.
#[derive(Debug, Clone)]
pub struct Outbox {
    tx: tokio::sync::mpsc::Sender<HubIn>,
    dropped_updates: Arc<AtomicU64>,
}

impl Outbox {
    pub fn new(tx: tokio::sync::mpsc::Sender<HubIn>) -> Self {
        Self {
            tx,
            dropped_updates: Arc::new(AtomicU64::new(0)),
        }
    }

    /// `track.update`s dropped because the hub was behind.
    pub fn dropped_updates(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.dropped_updates)
    }

    /// Sends from the pipeline thread (never from inside the tokio runtime).
    pub fn emit(&self, body: DaemonMessage) {
        if matches!(body, DaemonMessage::TrackUpdate(_)) {
            match self.tx.try_send(HubIn::Event(body)) {
                Ok(()) | Err(TrySendError::Closed(_)) => {}
                Err(TrySendError::Full(_)) => {
                    self.dropped_updates.fetch_add(1, Ordering::Relaxed);
                }
            }
        } else if self.tx.blocking_send(HubIn::Event(body)).is_err() {
            tracing::debug!("hub gone, message not sent");
        }
    }
}

/// Which of a camera's two ingests something belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stream {
    Sub,
    Main,
}

/// What the pipeline thread is asked to do.
#[derive(Debug)]
pub enum Command {
    Config(ConfigUpdate),
    Pose(Pose),
    Pause(Pause),
    Resume(Resume),
    /// From an ingest's supervisor thread; `generation` filters out a stopped ingest's events.
    Ingest {
        stream: Stream,
        generation: u64,
        event: IngestEvent,
    },
    /// End every track (`shutdown`), stop every ingest, exit.
    Shutdown,
}

/// Sends commands to the pipeline thread and wakes it.
#[derive(Debug, Clone)]
pub struct PipelineHandle {
    tx: Sender<Command>,
    wakeup: Arc<Wakeup>,
}

impl PipelineHandle {
    pub fn send(&self, command: Command) {
        if self.tx.send(command).is_err() {
            tracing::debug!("pipeline gone, command dropped");
        }
        self.wakeup.notify();
    }
}

/// The detector, or why there is none (model missing, hash mismatch, ...).
pub type DetectorSlot = Result<Box<dyn Detector>, String>;

pub struct Pipeline {
    handle: PipelineHandle,
    thread: Option<JoinHandle<()>>,
}

impl Pipeline {
    pub fn start(
        detector: DetectorSlot,
        runtime: ConfigUpdate,
        options: PipelineOptions,
        outbox: Outbox,
        health: HealthState,
    ) -> std::io::Result<Self> {
        let (tx, rx) = mpsc::channel();
        let wakeup = Wakeup::new();
        let handle = PipelineHandle {
            tx,
            wakeup: Arc::clone(&wakeup),
        };
        let worker_handle = handle.clone();
        let thread = thread::Builder::new()
            .name("dd-pipeline".into())
            .spawn(move || {
                let mut worker = Worker::new(detector, options, outbox, health, worker_handle);
                worker.run(runtime, &rx, &wakeup);
            })?;
        Ok(Self {
            handle,
            thread: Some(thread),
        })
    }

    pub fn handle(&self) -> PipelineHandle {
        self.handle.clone()
    }

    /// Ends every track with `shutdown`, stops every ffmpeg and joins the thread.
    pub fn shutdown(mut self) {
        self.stop();
    }

    fn stop(&mut self) {
        if let Some(t) = self.thread.take() {
            self.handle.send(Command::Shutdown);
            if t.join().is_err() {
                tracing::error!("pipeline thread panicked");
            }
        }
    }
}

impl Drop for Pipeline {
    fn drop(&mut self) {
        self.stop();
    }
}

/// The ingest-derived part of a camera's state.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Feed {
    Starting,
    Analysing,
    Error(String),
}

#[derive(Debug, Default)]
struct PendingUpdate {
    samples: Vec<Sample>,
    zones: Vec<ZoneEvent>,
    /// The track's class changed to this (a dog/cat vote) since the last update.
    class: Option<TrackClass>,
    last_flush_ms: Option<i64>,
}

impl PendingUpdate {
    fn is_empty(&self) -> bool {
        self.samples.is_empty() && self.zones.is_empty() && self.class.is_none()
    }
}

/// The main stream ingest of a camera and its counters.
struct MainIngest {
    /// The main sampler's rates, or why the pass is off (`tileFps` 0, invalid rates).
    sampler: Result<SamplerConfig, String>,
    mailbox: Arc<Mailbox>,
    control: Arc<SamplerControl>,
    ingest: Option<CameraIngest>,
    generation: u64,
    feed: Feed,
    /// Why the ingest is not wanted now (`None` while it is).
    blocked: Option<(MainState, Option<String>)>,
    /// Counters of stopped main ingests.
    base: StatsSnapshot,
    tile_passes: u64,
    crops: u64,
    inferred: u64,
    tile_passes_skipped: u64,
    /// When tile passes are due and which small dog tracks are cropped.
    small: SmallDog,
}

impl MainIngest {
    fn new(settings: &DetectionSettings, wakeup: &Arc<Wakeup>) -> Self {
        Self {
            sampler: main_sampler_config(settings),
            mailbox: Arc::new(Mailbox::with_wakeup(Arc::clone(wakeup))),
            control: Arc::new(SamplerControl::default()),
            ingest: None,
            generation: 0,
            feed: Feed::Starting,
            blocked: None,
            base: StatsSnapshot::default(),
            tile_passes: 0,
            crops: 0,
            inferred: 0,
            tile_passes_skipped: 0,
            small: SmallDog::default(),
        }
    }

    fn snapshot(&self) -> MainSnapshot {
        let (state, reason) = self.blocked.clone().unwrap_or_else(|| match &self.feed {
            Feed::Starting => (MainState::Starting, None),
            Feed::Analysing => (MainState::Analysing, None),
            Feed::Error(e) => (MainState::StreamError, Some(e.clone())),
        });
        let cur = self
            .ingest
            .as_ref()
            .map(CameraIngest::stats)
            .unwrap_or_default();
        MainSnapshot {
            state,
            reason,
            frames_decoded: self.base.frames_decoded + cur.frames_decoded,
            tile_passes: self.tile_passes,
            crops: self.crops,
            inferred: self.inferred,
            tile_passes_skipped: self.tile_passes_skipped,
            // The tracker's counters, filled in by the camera.
            stale_frames: 0,
            static_masked: 0,
        }
    }
}

struct Cam {
    config: CameraConfig,
    settings: DetectionSettings,
    classes: Vec<ObjectClass>,
    sampler: SamplerConfig,
    main: MainIngest,
    mailbox: Arc<Mailbox>,
    control: Arc<SamplerControl>,
    ingest: Option<CameraIngest>,
    generation: u64,
    feed: Feed,
    tracker: CameraTracker<ObjectClass>,
    reported: Option<(CameraState, Option<String>)>,
    pending: Vec<(Uuid, PendingUpdate)>,
    /// Counters of stopped ingests (each ingest counts from zero).
    base: StatsSnapshot,
    inferred: u64,
    infer_ms: Vec<f64>,
    infer_next: usize,
    /// Which of the camera's dog tracks are due for an identity embedding.
    embed: EmbedScheduler,
    /// Motion in the sub stream frames, and its open bucket.
    motion: MotionDetector,
    motion_buckets: MotionBuckets,
}

fn pose_of(config: &CameraConfig) -> track::Pose {
    track::Pose {
        moving: config.pose.moving,
        preset_id: config.pose.preset_id,
        epoch: config.pose.pose_epoch,
    }
}

fn ts(ms: i64) -> u64 {
    u64::try_from(ms).unwrap_or(0)
}

/// P2's detection as P3's observation.
pub fn observation(d: &Detection) -> Observation<ObjectClass> {
    Observation {
        class: d.class,
        score: f64::from(d.score),
        bbox: track::BBox::new(
            d.bbox.x.into(),
            d.bbox.y.into(),
            d.bbox.w.into(),
            d.bbox.h.into(),
        ),
    }
}

#[allow(clippy::cast_possible_truncation)]
fn proto_box(bbox: track::BBox) -> [f32; 4] {
    clamp_box(bbox.to_array().map(|v| v as f32))
}

#[allow(clippy::cast_possible_truncation)]
fn proto_sample(s: &track::Sample) -> Sample {
    Sample {
        ts_ms: ts(s.ts_ms),
        bbox: proto_box(s.bbox),
        score: s.score as f32,
        stationary: s.stationary,
        speed: proto_speed(s.speed),
    }
}

/// A tracker speed (body lengths per second) on the wire: finite, `0..=50`.
#[allow(clippy::cast_possible_truncation)]
fn proto_speed(v: f64) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 50.0) as f32
    } else {
        0.0
    }
}

const fn end_reason(r: track::EndReason) -> EndReason {
    match r {
        track::EndReason::Lost => EndReason::Lost,
        track::EndReason::PtzMove => EndReason::PtzMove,
        track::EndReason::Paused => EndReason::Paused,
        track::EndReason::StreamLost => EndReason::StreamLost,
        track::EndReason::MaxDuration => EndReason::MaxDuration,
        track::EndReason::Shutdown => EndReason::Shutdown,
        track::EndReason::Disabled => EndReason::Disabled,
    }
}

impl Cam {
    fn new(
        config: CameraConfig,
        global: &DetectionSettings,
        options: &PipelineOptions,
        wakeup: &Arc<Wakeup>,
    ) -> Self {
        let settings = config.detection.clone().unwrap_or_else(|| global.clone());
        let tracker = CameraTracker::new(
            options.tracker,
            filter_settings(&settings),
            pose_of(&config),
        )
        .with_association_group(&ObjectClass::SMALL_ANIMALS);
        Self {
            classes: classes(&settings),
            sampler: sampler_config(&settings),
            main: MainIngest::new(&settings, wakeup),
            settings,
            mailbox: Arc::new(Mailbox::with_wakeup(Arc::clone(wakeup))),
            control: Arc::new(SamplerControl::default()),
            ingest: None,
            generation: 0,
            feed: Feed::Starting,
            tracker,
            reported: None,
            pending: Vec::new(),
            base: StatsSnapshot::default(),
            inferred: 0,
            infer_ms: Vec::with_capacity(INFER_WINDOW),
            infer_next: 0,
            embed: EmbedScheduler::default(),
            motion: MotionDetector::default(),
            motion_buckets: MotionBuckets::new(MOTION_BUCKET_MS),
            config,
        }
    }

    /// Feeds one accepted sub frame to the motion detector; sends the bucket it closed, if any.
    fn motion_frame(&mut self, frame: &Frame, outbox: &Outbox) {
        let Ok(rgb) = Rgb24Frame::new(frame.width, frame.height, &frame.data) else {
            return;
        };
        let result = self.motion.update(&rgb);
        if let Some(span) = self.motion_buckets.push(ts(frame.ts_ms), &result) {
            self.emit_motion(span, outbox);
        }
    }

    /// Sends the open motion bucket (when it had motion) and forgets the background: the view
    /// changed or frames stop.
    fn end_motion(&mut self, outbox: &Outbox) {
        if let Some(span) = self.motion_buckets.flush() {
            self.emit_motion(span, outbox);
        }
        self.motion.reset();
    }

    /// Sends the open motion bucket once it is over and no frame closed it.
    fn flush_stale_motion(&mut self, now_ms: i64, outbox: &Outbox) {
        if let Some(span) = self.motion_buckets.flush_stale(ts(now_ms)) {
            self.emit_motion(span, outbox);
        }
    }

    fn emit_motion(&self, span: MotionSpan, outbox: &Outbox) {
        outbox.emit(DaemonMessage::Motion(Motion {
            camera_id: self.config.camera_id.clone(),
            start_ms: span.start_ms,
            end_ms: span.end_ms,
            active_ms: span.active_ms,
            peak: span.peak,
        }));
    }

    fn id(&self) -> &str {
        &self.config.camera_id
    }

    fn stats(&self) -> StatsSnapshot {
        let cur = self
            .ingest
            .as_ref()
            .map(CameraIngest::stats)
            .unwrap_or_default();
        StatsSnapshot {
            frames_decoded: self.base.frames_decoded + cur.frames_decoded,
            frames_forwarded: self.base.frames_forwarded + cur.frames_forwarded,
            // The mailbox outlives ingests, so its drop count is already cumulative.
            frames_dropped: self.mailbox.dropped(),
            decode_restarts: self.base.decode_restarts + cur.decode_restarts,
            last_frame_ms: cur.last_frame_ms.max(self.base.last_frame_ms),
        }
    }

    fn snapshot(&self) -> CameraSnapshot {
        let s = self.stats();
        CameraSnapshot {
            camera_id: self.config.camera_id.clone(),
            state: self
                .reported
                .as_ref()
                .map_or(CameraState::Starting, |r| r.0),
            frames_decoded: s.frames_decoded,
            frames_inferred: self.inferred,
            frames_dropped: s.frames_dropped,
            decode_restarts: s.decode_restarts,
            last_frame_ms: s.last_frame_ms.map(ts),
            infer_ms: self.infer_ms.clone(),
            main: self.config.enabled.then(|| MainSnapshot {
                stale_frames: self.tracker.stale_frames(),
                static_masked: u32::try_from(self.tracker.static_masked()).unwrap_or(u32::MAX),
                ..self.main.snapshot()
            }),
        }
    }

    fn record_infer(&mut self, ms: f64) {
        self.inferred += 1;
        if self.infer_ms.len() < INFER_WINDOW {
            self.infer_ms.push(ms);
        } else {
            self.infer_ms[self.infer_next] = ms;
        }
        self.infer_next = (self.infer_next + 1) % INFER_WINDOW;
    }

    /// The detections of the camera's classes as tracker observations.
    fn observations(&self, detections: &[Detection]) -> Vec<Observation<ObjectClass>> {
        detections
            .iter()
            .filter(|d| self.classes.contains(&d.class))
            .map(observation)
            .collect()
    }

    /// Whether `class` counts as a dog for the active cues and follow crops: with Dog enabled,
    /// any small animal (the dog/cat vote calls small distant dogs 'cat').
    fn is_dog(&self, class: ObjectClass) -> bool {
        self.classes.contains(&ObjectClass::Dog) && ObjectClass::SMALL_ANIMALS.contains(&class)
    }

    /// The sub sampler's active cue: a confirmed dog track the sub stream can see (any size
    /// while the main stream is not searched).
    fn sub_dog_active(&self) -> bool {
        let main = self.main.ingest.is_some();
        self.tracker.tracks().any(|t| {
            self.is_dog(t.class)
                && t.state != TrackState::Tentative
                && (!main || t.bbox.h >= SUB_MIN_VISIBLE_H)
        })
    }

    /// Tracker events -> `track.start`, batched `track.update` (at most one per track per
    /// second, flushed before the end) and `track.end`.
    fn emit_events(&mut self, events: Vec<TrackEvent<ObjectClass>>, now_ts: i64, outbox: &Outbox) {
        for event in events {
            match event {
                TrackEvent::Started {
                    track_id,
                    class,
                    start_ms,
                    preset_id,
                    pose_epoch,
                    first,
                } => {
                    outbox.emit(DaemonMessage::TrackStart(TrackStart {
                        track_id,
                        camera_id: self.config.camera_id.clone(),
                        class: track_class(class),
                        start_ms: ts(start_ms),
                        preset_id,
                        pose_epoch,
                        first: proto_sample(&first),
                    }));
                    self.pending.push((track_id, PendingUpdate::default()));
                }
                TrackEvent::Sample { track_id, sample } => {
                    self.pending_for(track_id)
                        .samples
                        .push(proto_sample(&sample));
                }
                TrackEvent::ZoneEnter {
                    track_id,
                    zone_id,
                    ts_ms,
                } => {
                    self.pending_for(track_id).zones.push(ZoneEvent {
                        zone_id,
                        kind: ZoneEventKind::Enter,
                        ts_ms: ts(ts_ms),
                    });
                }
                TrackEvent::ZoneExit {
                    track_id,
                    zone_id,
                    ts_ms,
                } => {
                    self.pending_for(track_id).zones.push(ZoneEvent {
                        zone_id,
                        kind: ZoneEventKind::Exit,
                        ts_ms: ts(ts_ms),
                    });
                }
                TrackEvent::ClassChanged { track_id, class } => {
                    self.pending_for(track_id).class = Some(track_class(class));
                }
                TrackEvent::Ended {
                    track_id,
                    class,
                    end_ms,
                    reason,
                    stats,
                    best,
                } => {
                    self.embed.forget(track_id);
                    if let Some(i) = self.pending.iter().position(|(id, _)| *id == track_id) {
                        let (_, p) = self.pending.swap_remove(i);
                        if !p.is_empty() {
                            outbox.emit(update(track_id, p));
                        }
                    }
                    outbox.emit(DaemonMessage::TrackEnd(track_end(
                        track_id, class, end_ms, reason, &stats, &best,
                    )));
                }
            }
        }
        for (track_id, p) in &mut self.pending {
            let due = p
                .last_flush_ms
                .is_none_or(|last| now_ts - last >= UPDATE_INTERVAL_MS);
            if due && !p.is_empty() {
                let batch = PendingUpdate {
                    samples: std::mem::take(&mut p.samples),
                    zones: std::mem::take(&mut p.zones),
                    class: p.class.take(),
                    last_flush_ms: None,
                };
                p.last_flush_ms = Some(now_ts);
                outbox.emit(update(*track_id, batch));
            }
        }
    }

    /// Offers the frame's fresh dog tracks to the embed scheduler (after a tracker update).
    fn offer_embed(
        &mut self,
        frame: &Rgb24Frame<'_>,
        ts: i64,
        source: EmbedSource,
        observations: &[Observation<ObjectClass>],
        embed: Option<&mut EmbedOut>,
    ) {
        let Some(out) = embed else {
            return;
        };
        if !self.settings.embed.enabled {
            return;
        }
        let tracks: Vec<_> = self
            .tracker
            .tracks()
            .filter(|t| self.is_dog(t.class))
            .collect();
        if tracks.is_empty() {
            return;
        }
        let offer = Offer {
            camera_id: &self.config.camera_id,
            frame,
            ts_ms: ts,
            source,
            main_running: self.main.ingest.is_some(),
            moving: self.config.pose.moving,
            settings: &self.settings.embed,
            behaviour: &self.settings.behaviour,
            tracks: &tracks,
            observations,
        };
        self.embed.offer(&offer, out);
    }

    fn pending_for(&mut self, track_id: Uuid) -> &mut PendingUpdate {
        let i = if let Some(i) = self.pending.iter().position(|(id, _)| *id == track_id) {
            i
        } else {
            self.pending.push((track_id, PendingUpdate::default()));
            self.pending.len() - 1
        };
        &mut self.pending[i].1
    }
}

fn update(track_id: Uuid, p: PendingUpdate) -> DaemonMessage {
    DaemonMessage::TrackUpdate(TrackUpdate {
        track_id,
        samples: p.samples,
        zones: p.zones,
        class: p.class,
    })
}

#[allow(clippy::cast_possible_truncation)]
fn track_end(
    track_id: Uuid,
    class: ObjectClass,
    end_ms: i64,
    reason: track::EndReason,
    stats: &track::TrackStats,
    best: &track::Sample,
) -> TrackEnd {
    TrackEnd {
        track_id,
        class: track_class(class),
        end_ms: ts(end_ms),
        reason: end_reason(reason),
        stats: TrackStats {
            max_score: stats.max_score as f32,
            median_score: stats.median_score as f32,
            samples: stats.samples,
            stationary_ms: ts(stats.stationary_ms),
            moving_ms: ts(stats.moving_ms),
            hits: TrackHits {
                sub: stats.hits_by_source.sub,
                tile: stats.hits_by_source.tile,
                crop: stats.hits_by_source.crop,
            },
            max_speed: proto_speed(stats.max_speed),
        },
        best: BestSample {
            ts_ms: ts(best.ts_ms),
            bbox: proto_box(best.bbox),
            score: best.score as f32,
        },
    }
}

/// The tile period of `tile_fps` (> 0 while the main ingest runs).
#[allow(clippy::cast_possible_truncation)] // at most 10 s
fn tile_period_ms(tile_fps: f32) -> i64 {
    (1000.0 / f64::from(tile_fps).max(0.1)).round() as i64
}

/// Runs a main frame's due tile pass and its follow crops, as the governor allows, and feeds
/// the camera's tracker (tile view, then one crop view per crop).
fn main_passes(
    cam: &mut Cam,
    detector: &mut dyn Detector,
    passes: &mut Passes,
    governor: &Governor,
    outbox: &Outbox,
    embed: &mut Option<EmbedOut>,
    frame: &Frame,
) -> Result<(), PassError> {
    let canvas = Rgb24Frame::new(frame.width, frame.height, &frame.data)?;
    let ts = frame.ts_ms;
    let dogs = cam.classes.contains(&ObjectClass::Dog);
    let is_dog = |c| dogs && ObjectClass::SMALL_ANIMALS.contains(&c);
    let plan = cam.main.small.plan(
        ts,
        cam.tracker.tracks(),
        is_dog,
        tile_period_ms(cam.settings.tile_fps),
    );
    if plan.tile {
        if governor.allows_tiles() {
            let detections = passes.tile_pass(detector, &canvas, &cam.classes)?;
            cam.main.tile_passes += 1;
            cam.main.inferred += passes.grid.tiles().len() as u64;
            let observations = cam.observations(&detections);
            let events = cam.tracker.update_view(ts, &observations, View::tile());
            cam.emit_events(events, ts, outbox);
            cam.offer_embed(
                &canvas,
                ts,
                EmbedSource::Main,
                &observations,
                embed.as_mut(),
            );
            // A small dog found by this pass is cropped from the next frame on.
            cam.main.small.refresh(ts, cam.tracker.tracks(), is_dog);
        } else {
            cam.main.tile_passes_skipped += 1;
        }
    }
    if plan.crops.is_empty() || !governor.allows_crops() {
        return Ok(());
    }
    let targets: Vec<_> = plan
        .crops
        .iter()
        .map(|&(_, b)| to_detector_box(b))
        .collect();
    for crop in passes.planner.plan(&targets) {
        let detections = passes.detect_rect(detector, &canvas, crop.rect)?;
        cam.main.crops += 1;
        cam.main.inferred += 1;
        let mapped = passes.planner.map_detections(crop.rect, &detections);
        let observations = cam.observations(&mapped);
        let ids: Vec<Uuid> = crop.targets.iter().map(|&t| plan.crops[t].0).collect();
        cam.main.small.crop_result(&ids, !observations.is_empty());
        let region = to_track_box(crop.rect.to_bbox(passes.canvas()));
        let events = cam
            .tracker
            .update_view(ts, &observations, View::crop(region));
        cam.emit_events(events, ts, outbox);
        cam.offer_embed(
            &canvas,
            ts,
            EmbedSource::Main,
            &observations,
            embed.as_mut(),
        );
    }
    cam.main.small.refresh(ts, cam.tracker.tracks(), is_dog);
    Ok(())
}

struct Worker {
    cams: Vec<Cam>,
    detector: Option<Box<dyn Detector>>,
    detector_error: Option<String>,
    settings: Option<DetectionSettings>,
    options: PipelineOptions,
    outbox: Outbox,
    health: HealthState,
    handle: PipelineHandle,
    next: usize,
    /// The next camera whose main frame is analysed (round-robin like `next`).
    next_main: usize,
    /// Whether main frames go first in the next [`Self::infer_one`].
    main_turn: bool,
    detect_errors: u64,
    /// Whether the detector's active execution provider is accelerated, `CoreML` or CUDA (gates
    /// the main pass).
    accelerated: bool,
    /// The thread's busy ratio: sheds tile passes, then crops.
    governor: Governor,
    passes: Passes,
    /// The embed queue and the daemon-wide rate cap; `None` without an embedder.
    embed: Option<EmbedOut>,
}

#[derive(PartialEq, Eq)]
enum Flow {
    Continue,
    Stop,
}

impl Worker {
    fn new(
        detector: DetectorSlot,
        options: PipelineOptions,
        outbox: Outbox,
        health: HealthState,
        handle: PipelineHandle,
    ) -> Self {
        let (detector, detector_error) = match detector {
            Ok(d) => (Some(d), None),
            Err(e) => (None, Some(e)),
        };
        let embed = options.embed.clone().map(EmbedOut::new);
        Self {
            cams: Vec::new(),
            detector,
            detector_error,
            settings: None,
            options,
            outbox,
            health,
            handle,
            next: 0,
            next_main: 0,
            main_turn: false,
            detect_errors: 0,
            accelerated: false,
            governor: Governor::new(),
            passes: Passes::new(),
            embed,
        }
    }

    fn run(&mut self, runtime: ConfigUpdate, rx: &Receiver<Command>, wakeup: &Arc<Wakeup>) {
        if let Some(d) = &self.detector {
            let info = d.info();
            self.accelerated = info.ep.active.is_accelerated();
            self.health.set_ep(ep_status(&info.ep));
        }
        self.apply_config(runtime);
        self.publish();
        let mut next_publish = Instant::now() + PUBLISH_EVERY;
        loop {
            let generation = wakeup.generation();
            loop {
                match rx.try_recv() {
                    Ok(command) => {
                        if self.handle_command(command) == Flow::Stop {
                            self.shutdown();
                            return;
                        }
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        self.shutdown();
                        return;
                    }
                }
            }
            let started = Instant::now();
            let worked = self.infer_one();
            if worked {
                self.governor.add_busy(started.elapsed());
            }
            self.governor.update(Instant::now());
            if let Some(d) = self.detector.as_mut()
                && d.poll_ep()
            {
                let ep = ep_status(&d.info().ep);
                tracing::info!(active = ?ep.active, coreml = ?ep.coreml, cuda = ?ep.cuda, error = ?ep.error, "execution provider changed");
                self.health.set_ep(ep);
            }
            self.check_accelerated();
            if Instant::now() >= next_publish {
                let now = now_ms();
                for cam in &mut self.cams {
                    cam.flush_stale_motion(now, &self.outbox);
                }
                self.publish();
                next_publish = Instant::now() + PUBLISH_EVERY;
            }
            if !worked {
                wakeup.wait(generation, IDLE_WAIT);
            }
        }
    }

    /// Re-gates every main ingest when the active execution provider changed (`CoreML` and CUDA
    /// are built in the background and can also fall back to the CPU).
    fn check_accelerated(&mut self) {
        let accelerated = self
            .detector
            .as_ref()
            .is_some_and(|d| d.info().ep.active.is_accelerated());
        if accelerated != self.accelerated {
            self.accelerated = accelerated;
            for i in 0..self.cams.len() {
                self.sync_main(i);
            }
            self.publish();
        }
    }

    fn publish(&self) {
        self.health
            .set_cameras(self.cams.iter().map(Cam::snapshot).collect());
    }

    fn cam_index(&self, camera_id: &str) -> Option<usize> {
        self.cams.iter().position(|c| c.id() == camera_id)
    }

    fn handle_command(&mut self, command: Command) -> Flow {
        match command {
            Command::Shutdown => return Flow::Stop,
            Command::Config(update) => self.apply_config(update),
            Command::Pose(pose) => self.apply_pose(&pose),
            Command::Pause(pause) => {
                if let Some(i) = self.cam_index(&pause.camera_id) {
                    self.set_paused(i, true);
                } else {
                    tracing::warn!(camera = %pause.camera_id, "pause for an unknown camera");
                }
                // Both ingests have exited; health says so before Node hears `paused`.
                self.publish();
                self.outbox.emit(DaemonMessage::Paused(Paused {
                    request_id: pause.request_id,
                    camera_id: pause.camera_id,
                }));
            }
            Command::Resume(resume) => {
                if let Some(i) = self.cam_index(&resume.camera_id) {
                    self.set_paused(i, false);
                }
            }
            Command::Ingest {
                stream: Stream::Sub,
                generation,
                event,
            } => self.ingest_event(generation, event),
            Command::Ingest {
                stream: Stream::Main,
                generation,
                event,
            } => self.main_event(generation, event),
        }
        self.publish();
        Flow::Continue
    }

    fn ingest_event(&mut self, generation: u64, event: IngestEvent) {
        let Some(i) = self.cam_index(&event.camera_id) else {
            return;
        };
        let cam = &mut self.cams[i];
        if cam.generation != generation || cam.ingest.is_none() {
            return;
        }
        match event.state {
            IngestState::Starting => cam.feed = Feed::Starting,
            IngestState::Analysing => cam.feed = Feed::Analysing,
            IngestState::StreamError => {
                let reason = event.reason.unwrap_or_else(|| "stream error".to_owned());
                tracing::warn!(camera = %event.camera_id, run = event.run, %reason, "camera stream error");
                let events = cam.tracker.end_all(track::EndReason::StreamLost);
                cam.emit_events(events, now_ms(), &self.outbox);
                cam.end_motion(&self.outbox);
                cam.mailbox.clear();
                cam.feed = Feed::Error(reason);
            }
            IngestState::Stopped => {}
        }
        self.refresh(i);
    }

    /// A main ingest's state change: shown only in `health.main`, never in the camera's state.
    fn main_event(&mut self, generation: u64, event: IngestEvent) {
        let Some(i) = self.cam_index(&event.camera_id) else {
            return;
        };
        let main = &mut self.cams[i].main;
        if main.generation != generation || main.ingest.is_none() {
            return;
        }
        match event.state {
            IngestState::Starting => main.feed = Feed::Starting,
            IngestState::Analysing => main.feed = Feed::Analysing,
            IngestState::StreamError => {
                let reason = event.reason.unwrap_or_else(|| "stream error".to_owned());
                tracing::warn!(camera = %event.camera_id, run = event.run, %reason, "main stream error");
                main.mailbox.clear();
                main.feed = Feed::Error(reason);
            }
            IngestState::Stopped => {}
        }
    }

    fn apply_pose(&mut self, pose: &Pose) {
        let Some(i) = self.cam_index(&pose.camera_id) else {
            tracing::debug!(camera = %pose.camera_id, "pose for an unknown camera");
            return;
        };
        let cam = &mut self.cams[i];
        cam.config.pose.moving = pose.moving;
        cam.config.pose.preset_id = pose.preset_id;
        cam.config.pose.pose_epoch = pose.pose_epoch;
        let now = now_ms();
        // report_pose: a stationary preset change is Node learning the startup preset, not a
        // move (task #109). `reconfigure` keeps set_pose: a pose that changed while
        // Node was disconnected may hide a move.
        let events = cam.tracker.report_pose(pose_of(&cam.config), now);
        cam.emit_events(events, now, &self.outbox);
        if pose.moving {
            // The main ffmpeg keeps running; the tracker gate drops frames until the head settles.
            cam.end_motion(&self.outbox);
            cam.mailbox.clear();
            cam.main.mailbox.clear();
        }
        self.refresh(i);
    }

    fn set_paused(&mut self, i: usize, paused: bool) {
        let cam = &mut self.cams[i];
        if cam.config.paused == paused {
            return;
        }
        cam.config.paused = paused;
        if paused {
            let events = cam.tracker.end_all(track::EndReason::Paused);
            cam.emit_events(events, now_ms(), &self.outbox);
        }
        self.sync_ingest(i);
        self.refresh(i);
    }

    fn apply_config(&mut self, update: ConfigUpdate) {
        tracing::info!(
            rev = update.rev,
            cameras = update.cameras.len(),
            zones = update.zones.len(),
            "config applied"
        );
        let global = update.settings;
        // Cameras no longer configured: end their tracks, stop, report disabled, forget.
        let keep: Vec<&str> = update
            .cameras
            .iter()
            .map(|c| c.camera_id.as_str())
            .collect();
        let mut i = 0;
        while i < self.cams.len() {
            if keep.contains(&self.cams[i].id()) {
                i += 1;
                continue;
            }
            self.cams[i].config.enabled = false;
            let events = self.cams[i].tracker.end_all(track::EndReason::Disabled);
            self.cams[i].emit_events(events, now_ms(), &self.outbox);
            self.sync_ingest(i);
            self.refresh(i);
            self.cams.remove(i);
        }
        let mut order = Vec::with_capacity(update.cameras.len());
        for config in update.cameras {
            let id = config.camera_id.clone();
            if let Some(i) = self.cam_index(&id) {
                self.reconfigure(i, config, &global, &update.zones);
            } else {
                let mut cam = Cam::new(config, &global, &self.options, &self.handle.wakeup);
                let events = cam.tracker.set_zones(camera_zones(&update.zones, &id));
                cam.emit_events(events, now_ms(), &self.outbox);
                self.cams.push(cam);
                let i = self.cams.len() - 1;
                self.sync_ingest(i);
                self.refresh(i);
            }
            order.push(id);
        }
        self.cams.sort_by_key(|c| {
            order
                .iter()
                .position(|id| id == c.id())
                .unwrap_or(usize::MAX)
        });
        if let Some(embed) = &mut self.embed {
            embed.max_per_second = global.embed.max_per_second;
            embed.behaviour_max_per_second = global.behaviour.max_per_second;
            embed.link.monitor().set_enabled(global.embed.enabled);
        }
        self.settings = Some(global);
        self.next = 0;
    }

    fn reconfigure(
        &mut self,
        i: usize,
        config: CameraConfig,
        global: &DetectionSettings,
        zones: &[crate::protocol::Zone],
    ) {
        let now = now_ms();
        let outbox = self.outbox.clone();
        let cam = &mut self.cams[i];
        let settings = config.detection.clone().unwrap_or_else(|| global.clone());
        let sampler = sampler_config(&settings);
        let restart = cam.ingest.is_some()
            && (cam.config.input_url != config.input_url || cam.sampler != sampler);
        let main_sampler = main_sampler_config(&settings);
        let restart_main = cam.main.ingest.is_some()
            && (cam.config.main_input_url != config.main_input_url
                || cam.main.sampler != main_sampler);
        cam.main.sampler = main_sampler;
        if cam.settings != settings {
            cam.tracker.set_filters(filter_settings(&settings));
            cam.classes = classes(&settings);
            cam.settings = settings;
        }
        cam.sampler = sampler;
        let events = cam
            .tracker
            .set_zones(camera_zones(zones, &config.camera_id));
        cam.emit_events(events, now, &outbox);
        if cam.config.pose != config.pose {
            let events = cam.tracker.set_pose(pose_of(&config), now);
            cam.emit_events(events, now, &outbox);
            if config.pose.moving {
                cam.end_motion(&outbox);
                cam.mailbox.clear();
                cam.main.mailbox.clear();
            }
        }
        if cam.config.enabled && !config.enabled {
            let events = cam.tracker.end_all(track::EndReason::Disabled);
            cam.emit_events(events, now, &outbox);
        }
        if !cam.config.paused && config.paused {
            let events = cam.tracker.end_all(track::EndReason::Paused);
            cam.emit_events(events, now, &outbox);
        }
        cam.config = config;
        if restart {
            self.stop_ingest(i);
        }
        if restart_main {
            self.stop_main(i);
        }
        self.sync_ingest(i);
        self.refresh(i);
    }

    /// Starts or stops the camera's ffmpegs to match enabled, paused and detector presence (and
    /// the main stream's gates).
    fn sync_ingest(&mut self, i: usize) {
        let want = self.sub_wanted(i);
        let running = self.cams[i].ingest.is_some();
        if want && !running {
            self.start_ingest(i);
        } else if !want && running {
            self.stop_ingest(i);
        }
        self.sync_main(i);
    }

    fn sub_wanted(&self, i: usize) -> bool {
        let cam = &self.cams[i];
        cam.config.enabled && !cam.config.paused && self.detector.is_some()
    }

    /// Why the camera's main ingest must not run now, or `None` when it should.
    fn main_blocked(&self, i: usize) -> Option<(MainState, Option<String>)> {
        let cam = &self.cams[i];
        if !self.sub_wanted(i) {
            let reason = if !cam.config.enabled {
                "disabled"
            } else if cam.config.paused {
                "paused"
            } else {
                "no detector"
            };
            return Some((MainState::Off, Some(reason.to_owned())));
        }
        if let Err(e) = &cam.main.sampler {
            return Some((MainState::Off, Some(e.clone())));
        }
        if cam.config.main_input_url.is_none() {
            return Some((MainState::Gated, None));
        }
        if self.options.main_input.is_none() {
            return Some((MainState::Off, Some("no main input".to_owned())));
        }
        if !self.accelerated && !self.options.main_on_cpu {
            return Some((MainState::CpuEp, None));
        }
        None
    }

    /// Starts or stops the camera's main ffmpeg to match its gates.
    fn sync_main(&mut self, i: usize) {
        let blocked = self.main_blocked(i);
        let running = self.cams[i].main.ingest.is_some();
        if blocked.is_none() && !running {
            self.start_main(i);
        } else if blocked.is_some() && running {
            self.stop_main(i);
        }
        self.cams[i].main.blocked = blocked;
    }

    fn start_main(&mut self, i: usize) {
        let Some(factory) = self.options.main_input.clone() else {
            return;
        };
        let Ok(sampler) = self.cams[i].main.sampler.clone() else {
            return;
        };
        let cam = &mut self.cams[i];
        cam.main.generation += 1;
        let command = match factory(&cam.config) {
            Ok(c) => c,
            Err(e) => {
                tracing::error!(camera = %cam.config.camera_id, error = %e, "main stream input refused");
                cam.main.feed = Feed::Error(e);
                return;
            }
        };
        let generation = cam.main.generation;
        let handle = self.handle.clone();
        let sink: EventSink = Arc::new(move |event: IngestEvent| {
            handle.send(Command::Ingest {
                stream: Stream::Main,
                generation,
                event,
            });
        });
        let config = IngestConfig {
            camera_id: cam.config.camera_id.clone(),
            command,
            sampler,
            timing: self.options.timing,
        };
        cam.main.feed = Feed::Starting;
        match CameraIngest::start(
            config,
            Arc::clone(&cam.main.mailbox),
            Arc::clone(&cam.main.control),
            sink,
        ) {
            Ok(ingest) => cam.main.ingest = Some(ingest),
            Err(e) => {
                tracing::error!(camera = %cam.config.camera_id, error = %e, "starting the main stream ingest failed");
                cam.main.feed = Feed::Error(format!("ingest start failed: {e}"));
            }
        }
    }

    /// Stops the camera's main ffmpeg; returns once it has exited (the pause contract).
    fn stop_main(&mut self, i: usize) {
        let main = &mut self.cams[i].main;
        main.generation += 1;
        if let Some(ingest) = main.ingest.take() {
            let s = ingest.stats();
            ingest.stop();
            main.base.frames_decoded += s.frames_decoded;
            main.base.frames_forwarded += s.frames_forwarded;
            main.base.decode_restarts += s.decode_restarts;
            main.base.last_frame_ms = main.base.last_frame_ms.max(s.last_frame_ms);
        }
        main.mailbox.clear();
        main.control.set_dog_active(false, now_ms());
        main.small.reset();
        main.feed = Feed::Starting;
    }

    fn start_ingest(&mut self, i: usize) {
        let cam = &mut self.cams[i];
        cam.generation += 1;
        let command = match (self.options.input)(&cam.config) {
            Ok(c) => c,
            Err(e) => {
                tracing::error!(camera = %cam.config.camera_id, error = %e, "camera input refused");
                cam.feed = Feed::Error(e);
                return;
            }
        };
        let generation = cam.generation;
        let handle = self.handle.clone();
        let sink: EventSink = Arc::new(move |event: IngestEvent| {
            // Non-blocking: std mpsc is unbounded, and notify only takes a short lock.
            handle.send(Command::Ingest {
                stream: Stream::Sub,
                generation,
                event,
            });
        });
        let config = IngestConfig {
            camera_id: cam.config.camera_id.clone(),
            command,
            sampler: cam.sampler,
            timing: self.options.timing,
        };
        cam.feed = Feed::Starting;
        match CameraIngest::start(
            config,
            Arc::clone(&cam.mailbox),
            Arc::clone(&cam.control),
            sink,
        ) {
            Ok(ingest) => cam.ingest = Some(ingest),
            Err(e) => {
                tracing::error!(camera = %cam.config.camera_id, error = %e, "starting the camera ingest failed");
                cam.feed = Feed::Error(format!("ingest start failed: {e}"));
            }
        }
    }

    /// Stops the camera's ffmpeg; returns once it has exited (the pause contract).
    fn stop_ingest(&mut self, i: usize) {
        let outbox = self.outbox.clone();
        let cam = &mut self.cams[i];
        cam.generation += 1;
        cam.end_motion(&outbox);
        if let Some(ingest) = cam.ingest.take() {
            let s = ingest.stats();
            ingest.stop();
            cam.base.frames_decoded += s.frames_decoded;
            cam.base.frames_forwarded += s.frames_forwarded;
            cam.base.decode_restarts += s.decode_restarts;
            cam.base.last_frame_ms = cam.base.last_frame_ms.max(s.last_frame_ms);
        }
        cam.mailbox.clear();
        cam.control.set_dog_active(false, now_ms());
        cam.feed = Feed::Starting;
    }

    /// Recomputes the camera's state and sends `camera.state` when it changed.
    fn refresh(&mut self, i: usize) {
        let cam = &mut self.cams[i];
        let next = if !cam.config.enabled {
            (CameraState::Disabled, None)
        } else if let Some(e) = &self.detector_error {
            (CameraState::Error, Some(e.clone()))
        } else if cam.config.paused {
            (CameraState::Paused, Some("talk".to_owned()))
        } else if cam.config.pose.moving {
            (CameraState::PtzMoving, None)
        } else {
            match &cam.feed {
                Feed::Starting => (CameraState::Starting, None),
                Feed::Analysing => (CameraState::Analysing, None),
                Feed::Error(e) => (CameraState::StreamError, Some(e.clone())),
            }
        };
        if cam.reported.as_ref() == Some(&next) {
            return;
        }
        tracing::info!(camera = %cam.config.camera_id, state = ?next.0, reason = ?next.1, "camera state");
        self.outbox
            .emit(DaemonMessage::CameraState(CameraStateChange {
                camera_id: cam.config.camera_id.clone(),
                state: next.0,
                reason: next.1.clone(),
                since_ms: ts(now_ms()),
            }));
        cam.reported = Some(next);
    }

    /// Analyses one waiting frame, sub and main in turn so a saturated sub stream cannot starve
    /// the main frames' bookkeeping; the governor sheds their expensive passes instead. False
    /// when none waited.
    fn infer_one(&mut self) -> bool {
        self.main_turn = !self.main_turn;
        if self.main_turn {
            return self.infer_main() || self.infer_sub();
        }
        self.infer_sub() || self.infer_main()
    }

    /// Takes one sub frame (round-robin over cameras) and analyses it. False when none waited.
    fn infer_sub(&mut self) -> bool {
        let n = self.cams.len();
        for k in 0..n {
            let i = (self.next + k) % n;
            let Some(frame) = self.cams[i].mailbox.take() else {
                continue;
            };
            self.next = (i + 1) % n;
            let cam = &mut self.cams[i];
            if cam.ingest.is_none() {
                return true;
            }
            let now = now_ms();
            if cam.tracker.accepts_frames(frame.ts_ms)
                && !cam.tracker.drop_stale(frame.ts_ms)
                && let Some(detector) = self.detector.as_mut()
            {
                cam.motion_frame(&frame, &self.outbox);
                let started = Instant::now();
                let result = Rgb24Frame::new(frame.width, frame.height, &frame.data)
                    .and_then(|rgb| detector.detect(&rgb).map(|d| (rgb, d)));
                match result {
                    Ok((rgb, detections)) => {
                        cam.record_infer(started.elapsed().as_secs_f64() * 1000.0);
                        let observations = cam.observations(&detections);
                        // With the main stream searched, small tracks are not missed by the sub.
                        let view = if cam.main.ingest.is_some() {
                            View::sub()
                        } else {
                            View::full(Source::Sub)
                        };
                        let events = cam.tracker.update_view(frame.ts_ms, &observations, view);
                        cam.emit_events(events, frame.ts_ms, &self.outbox);
                        cam.offer_embed(
                            &rgb,
                            frame.ts_ms,
                            EmbedSource::Sub,
                            &observations,
                            self.embed.as_mut(),
                        );
                    }
                    Err(e) => {
                        self.detect_errors += 1;
                        if self.detect_errors.is_power_of_two() {
                            tracing::warn!(camera = %cam.config.camera_id, error = %e, count = self.detect_errors, "detection failed");
                        }
                    }
                }
            }
            cam.control.set_dog_active(cam.sub_dog_active(), now);
            return true;
        }
        false
    }

    /// Takes one main frame (round-robin over cameras) and runs its tile pass and crops. False
    /// when none waited.
    fn infer_main(&mut self) -> bool {
        let n = self.cams.len();
        for k in 0..n {
            let i = (self.next_main + k) % n;
            let Some(frame) = self.cams[i].main.mailbox.take() else {
                continue;
            };
            self.next_main = (i + 1) % n;
            let cam = &mut self.cams[i];
            if cam.main.ingest.is_none()
                || !cam.tracker.accepts_frames(frame.ts_ms)
                || cam.tracker.drop_stale(frame.ts_ms)
            {
                return true;
            }
            let Some(detector) = self.detector.as_deref_mut() else {
                return true;
            };
            if let Err(e) = main_passes(
                cam,
                detector,
                &mut self.passes,
                &self.governor,
                &self.outbox,
                &mut self.embed,
                &frame,
            ) {
                self.detect_errors += 1;
                if self.detect_errors.is_power_of_two() {
                    tracing::warn!(camera = %cam.config.camera_id, error = %e, count = self.detect_errors, "main stream detection failed");
                }
            }
            cam.main
                .control
                .set_dog_active(cam.main.small.wants_crop_rate(), now_ms());
            return true;
        }
        false
    }

    fn shutdown(&mut self) {
        let now = now_ms();
        for i in 0..self.cams.len() {
            let events = self.cams[i].tracker.end_all(track::EndReason::Shutdown);
            self.cams[i].emit_events(events, now, &self.outbox);
            self.stop_main(i);
            self.stop_ingest(i);
        }
        // The embed thread drains its queue and exits once this was the last link.
        self.embed = None;
        self.options.embed = None;
        self.publish();
        tracing::info!("pipeline stopped");
    }
}

#[cfg(test)]
mod tests {
    use super::proto_speed;

    #[test]
    fn speeds_are_clamped_to_the_wire_range() {
        assert!((proto_speed(1.5) - 1.5).abs() < f32::EPSILON);
        assert!(proto_speed(-1.0).abs() < f32::EPSILON);
        assert!((proto_speed(120.0) - 50.0).abs() < f32::EPSILON);
        assert!(proto_speed(f64::NAN).abs() < f32::EPSILON);
    }
}
